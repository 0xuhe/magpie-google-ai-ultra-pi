/**
 * 回环 HTTP 服务：pi 进程里的桥接扩展经它取配置、送工具调用、等工具结果。
 * 只监听 127.0.0.1，每个会话一个随机令牌。工具调用的响应会一直挂到调用方 agent 把结果送回来。
 */
import http from "node:http";

const MAX_BODY = 256 * 1024 * 1024;

export class RelayServer {
	#server;
	#listening;
	#log;
	#routes = new Map();
	url = null;

	constructor({ log = () => {} } = {}) {
		this.#log = log;
		this.#server = http.createServer((req, res) => {
			this.#handle(req, res).catch((error) => {
				this.#log(`relay error: ${error?.stack ?? error}`);
				if (!res.headersSent) res.writeHead(500).end();
				else res.end();
			});
		});
		this.#server.requestTimeout = 0;
		this.#server.headersTimeout = 60_000;
	}

	async listen() {
		if (this.url) return this.url;
		this.#listening ??= new Promise((resolve, reject) => {
			this.#server.once("error", reject);
			this.#server.listen(0, "127.0.0.1", () => {
				this.#server.off("error", reject);
				this.url = `http://127.0.0.1:${this.#server.address().port}`;
				resolve(this.url);
			});
		}).finally(() => { this.#listening = undefined; });
		return this.#listening;
	}

	/** 为一个会话登记处理函数：getConfig()、getParams()、onCall(toolCallId, body, signal)。 */
	mount(sessionId, token, handlers) {
		this.#routes.set(sessionId, { token, handlers });
	}

	unmount(sessionId) {
		this.#routes.delete(sessionId);
	}

	async close() {
		if (this.#listening) await this.#listening.catch(() => {});
		this.#routes.clear();
		this.url = null;
		if (!this.#server.listening) return;
		await new Promise((resolve) => {
			this.#server.closeAllConnections?.();
			this.#server.close(() => resolve());
		});
	}

	async #handle(req, res) {
		const url = new URL(req.url ?? "/", "http://relay");
		const match = /^\/session\/([^/]+)(?:\/(config|params|ping|call\/[^/]+))?$/.exec(url.pathname);
		const route = match ? this.#routes.get(decodeURIComponent(match[1])) : null;
		if (!route) {
			res.writeHead(404).end();
			return;
		}
		if (req.headers.authorization !== `Bearer ${route.token}`) {
			res.writeHead(403).end();
			return;
		}
		const { handlers } = route;
		const rest = match[2] ?? "";
		const json = (status, value) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		// 会话还挂着就应答：pi 里的扩展靠它发现桥接服务（宿主）已经没了，自行退出。
		if (req.method === "GET" && rest === "ping") return json(200, { ok: true });
		if (req.method === "GET" && rest === "config") return json(200, await handlers.getConfig());
		if (req.method === "GET" && rest === "params") return json(200, (await handlers.getParams()) ?? {});
		if (req.method === "POST" && rest.startsWith("call/")) {
			const toolCallId = decodeURIComponent(rest.slice(5));
			const body = await readJson(req);
			if (body === undefined) return json(400, { error: "body is not JSON" });
			const controller = new AbortController();
			req.on("close", () => {
				if (!res.writableEnded) controller.abort(new Error("pi closed the tool call"));
			});
			try {
				const result = await handlers.onCall(toolCallId, body, controller.signal);
				if (!res.writableEnded) json(200, result);
			}
			catch (error) {
				if (res.writableEnded) return;
				const status = error?.status ?? (controller.signal.aborted ? 499 : 504);
				json(status, { error: error?.message ?? "tool call did not finish" });
			}
			return;
		}
		res.writeHead(404).end();
	}
}

function readJson(req) {
	return new Promise((resolve) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				resolve(undefined);
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			}
			catch {
				resolve(undefined);
			}
		});
		req.on("error", () => resolve(undefined));
	});
}
