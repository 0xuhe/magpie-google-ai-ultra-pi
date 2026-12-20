/**
 * 桥接主体：一个会话 = 一个真实的 pi RPC 进程。调用方（经 magpie）发来 Chat Completions 请求，
 * 这里把它喂给 pi，pi 的回复流回调用方；pi 要调工具时，经回环转发交给调用方执行，结果回来后 pi 原生续写。
 */
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ChatWriter, buildBootstrapPrompt, fedBase, fingerprint, historyDifference, matchedPrefix, normalizeRequest, toChatUsage } from "./chat.mjs";
import { errorResponse, mapPiError, mapProcessError } from "./errors.mjs";
import { LIMITS, MODELS, PROVIDER, effortToThinking } from "./models.mjs";
import { PiRpc } from "./pi-rpc.mjs";
import { bridgeArgs, bridgeEnv, spawnPi, stopPi } from "./pi-process.mjs";

const SHORT_OUTPUT = 4096;
const DEFAULT_LIMITS = {
	maxSessions: 8,
	hardMaxSessions: 16,
	idleMs: 15 * 60_000,
	startTimeoutMs: 45_000,
	stallMs: 10 * 60_000,
	relayTimeoutMs: 30 * 60_000,
	settleWaitMs: 20_000,
	reapIntervalMs: 30_000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lastLine = (text) => String(text ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1);
const NOT_SIGNED_IN = /No API key found|auth login|not (?:signed|logged) in|no credentials|login required|Use \/login to log into/i;

class BridgeFailure extends Error {
	constructor(status, message, headers = {}, type = "api_error") {
		super(message);
		this.bridged = { status, headers, type };
	}
}

/** 几条 user 消息合并成一条给 pi 的消息（文字用空行连接，图片合并）。 */
function userPayload(messages) {
	return {
		message: messages.map((item) => item.text).join("\n\n"),
		images: messages.flatMap((item) => item.images ?? []).map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })),
	};
}

function toolResultContent(message) {
	const content = message.text ? [{ type: "text", text: message.text }] : [];
	for (const image of message.images ?? []) content.push({ type: "image", data: image.data, mimeType: image.mimeType });
	if (content.length === 0) content.push({ type: "text", text: "" });
	return { content };
}

/** 同一轮重试也要遵守调用方设置的生成上限。 */
function generationParams(req) {
	const out = {};
	if (Number.isFinite(req.maxTokens) && req.maxTokens > 0) out.max_output_tokens = Math.floor(req.maxTokens);
	if (Number.isFinite(req.temperature)) out.temperature = req.temperature;
	if (Number.isFinite(req.topP)) out.top_p = req.topP;
	return out;
}

class Session {
	constructor(id, modelId, tools, scope) {
		this.id = id;
		this.token = randomBytes(24).toString("hex");
		this.modelId = modelId;
		this.scope = scope;
		this.tools = tools;
		this.definitions = new Map(tools.map((tool) => [tool.name, tool]));
		this.toolNames = new Set(tools.map((tool) => tool.name));
		/** 已喂给 pi 或已交回调用方的消息（调用方视角）。 */
		this.fed = [];
		/** 等调用方送回结果的 pi 工具调用 id。 */
		this.awaiting = new Set();
		/** pi 工具调用 id → 转发槽（结果可能先于 pi 的转发请求到达）。 */
		this.slots = new Map();
		this.idToPi = new Map();
		this.idToMine = new Map();
		this.callCounter = 0;
		/** 本次请求的系统提示词、工具范围与生成参数，由 pi 里的扩展在开跑前取走。 */
		this.nextSystem = "";
		this.nextActive = null;
		this.nextParams = {};
		this.levels = [];
		this.thinking = undefined;
		this.limits = DEFAULT_LIMITS;
		/** busy：正在回复一个请求，或被打断后 pi 还没收尾。 */
		this.busy = true;
		this.runActive = false;
		this.holdUntilSettled = false;
		this.onSettled = null;
		this.lastActive = Date.now();
		this.dead = false;
		this.failure = null;
		/** 事件序号：respond 只处理喂完之后（seq 大于 mark）的事件，之前的是上一轮的过程事件。 */
		this.seq = 0;
		this.mark = 0;
		this.queue = [];
		this.waiters = [];
		this.rpc = null;
		this.stop = async () => {};
	}

	get stderrTail() {
		return this.rpc?.stderrTail ?? "";
	}

	relayHandlers(log) {
		return {
			getConfig: () => ({ systemPrompt: this.nextSystem, tools: this.tools, activeTools: this.nextActive ?? [...this.toolNames] }),
			getParams: () => this.nextParams,
			onCall: (toolCallId, body, signal) => this.relay(toolCallId, body, signal, log),
		};
	}

	slot(toolCallId) {
		let slot = this.slots.get(toolCallId);
		if (!slot) {
			let resolve;
			const promise = new Promise((done) => {
				resolve = done;
			});
			slot = { promise, resolve, result: undefined };
			this.slots.set(toolCallId, slot);
		}
		return slot;
	}

	/** 调用方送回了某个工具调用的结果。 */
	deliverResult(toolCallId, result) {
		const slot = this.slot(toolCallId);
		slot.result = result;
		slot.resolve(result);
	}

	/** pi 要执行工具：挂起，直到调用方把结果送回（或会话结束、pi 放弃、超时）。 */
	async relay(toolCallId, body, signal, log) {
		if (this.dead) throw Object.assign(new Error("the bridge session is closed"), { status: 499 });
		// pi 的工具执行与桥接处理 message_end 是两条路（stdout 与回环 HTTP）：转发请求可能先到，等桥接登记这次调用。
		const deadline = Date.now() + 3000;
		let slot = this.slots.get(toolCallId);
		while (!slot && !this.dead && Date.now() < deadline) {
			await sleep(10);
			slot = this.slots.get(toolCallId);
		}
		if (this.dead) throw Object.assign(new Error("the bridge session is closed"), { status: 499 });
		if (!slot) {
			throw Object.assign(new Error(`pi asked for tool "${body?.name}" with a call id the caller was never given`), { status: 409 });
		}
		if (slot.result) return slot.result;
		log?.(`relay: pi waits for the caller to run ${body?.name} (${toolCallId})`);
		const limit = this.limits.relayTimeoutMs;
		return await new Promise((resolve, reject) => {
			const finish = (fn, value) => {
				clearTimeout(timer);
				signal?.removeEventListener?.("abort", onAbort);
				fn(value);
			};
			const onAbort = () => finish(reject, Object.assign(new Error("pi gave up waiting for the tool result"), { status: 499 }));
			const timer = setTimeout(() => finish(reject, Object.assign(new Error(`the caller did not return a tool result within ${Math.round(limit / 60000)} minutes`), { status: 504 })), limit);
			signal?.addEventListener?.("abort", onAbort, { once: true });
			slot.promise.then((result) => finish(resolve, result), (error) => finish(reject, error));
		});
	}

	push(event) {
		this.seq += 1;
		const entry = { event, seq: this.seq };
		const waiter = this.waiters.shift();
		if (waiter) {
			if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
			waiter.resolve(entry);
		}
		else this.queue.push(entry);
	}

	onEvent(event, log) {
		if (this.dead) return;
		if (event.type === "agent_start") this.runActive = true;
		else if (event.type === "agent_settled") {
			this.runActive = false;
			if (this.holdUntilSettled) {
				this.holdUntilSettled = false;
				this.busy = false;
			}
			if (this.onSettled) {
				const settled = this.onSettled;
				this.onSettled = null;
				settled();
			}
		}
		else if (event.type === "extension_error") log?.(`pi extension error: ${event.error}`);
		this.push(event);
	}

	/** 下一个事件；会话死掉或调用方放弃时以 failure / aborted 结束。 */
	next(signal) {
		if (this.queue.length > 0) return Promise.resolve(this.queue.shift());
		if (this.dead) return Promise.resolve({ failure: this.failure });
		return new Promise((resolve) => {
			const waiter = { resolve, signal, onAbort: null };
			waiter.onAbort = () => {
				const index = this.waiters.indexOf(waiter);
				if (index !== -1) this.waiters.splice(index, 1);
				resolve({ aborted: true });
			};
			if (signal) {
				if (signal.aborted) return resolve({ aborted: true });
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			this.waiters.push(waiter);
		});
	}

	die(failure) {
		if (this.dead) return;
		this.dead = true;
		this.failure = failure;
		this.runActive = false;
		this.busy = false;
		const wake = (waiter) => {
			if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
			waiter.resolve({ failure });
		};
		for (const waiter of this.waiters.splice(0)) wake(waiter);
		for (const slot of this.slots.values()) slot.resolve({ isError: true, content: [{ type: "text", text: "the bridge session is closed" }] });
		this.slots.clear();
		if (this.onSettled) {
			const settled = this.onSettled;
			this.onSettled = null;
			settled();
		}
	}
}

export class Bridge {
	#relay;
	#spawn;
	#launch;
	#authStatus;
	#getModels;
	#log;
	#limits;
	#emitReasoning;
	#hydrogen1024Override;
	#metrics;
	#reaper;
	sessions = new Set();
	stats = { requests: 0, input: 0, output: 0, started: 0, reused: 0, exhausted: 0 };
	closed = false;

	/**
	 * @param relay RelayServer
	 * @param launch () => { node, cliPath, installRoot, extensionPath, cwd, proxy? }  真实 pi 的启动要素
	 * @param spawn 可替换的会话启动函数（测试用），默认启动真实 pi
	 * @param authStatus () => Promise<{ status }>  pi auth check 的结果
	 * @param getModels () => Record<string, object>  当前可用的模型表（默认静态表）
	 */
	constructor({ relay, launch, spawn, authStatus = async () => ({ status: "unknown" }), getModels = () => MODELS, log = () => {}, metrics = () => {}, limits = {}, emitReasoning = true, hydrogen1024Override }) {
		this.#relay = relay;
		this.#launch = launch;
		this.#spawn = spawn ?? ((session) => this.#spawnReal(session));
		this.#authStatus = authStatus;
		this.#getModels = getModels;
		this.#log = log;
		this.#metrics = metrics;
		this.#limits = { ...DEFAULT_LIMITS, ...limits };
		this.#emitReasoning = emitReasoning;
		if (Number.isSafeInteger(hydrogen1024Override) && hydrogen1024Override > 1024 && hydrogen1024Override <= LIMITS.output) {
			this.#hydrogen1024Override = hydrogen1024Override;
		}
		this.#reaper = setInterval(() => this.#reap(), this.#limits.reapIntervalMs);
		this.#reaper.unref?.();
	}

	/** 网关的 fetch：请求体是 Chat Completions，响应是流式 SSE 或 JSON。 */
	async handle(body, { signal } = {}) {
		if (this.closed) return errorResponse(503, "the Google AI Ultra (via Pi) bridge is closed", { type: "server_error" });
		const parsed = typeof body === "string" ? safeParse(body) : body;
		if (parsed === undefined) return errorResponse(400, "request body is not JSON", { type: "invalid_request_error" });
		const req = normalizeRequest(parsed);
		if (!Object.hasOwn(this.#getModels(), req.modelId)) {
			return errorResponse(404, `${req.model || "(no model)"} is not a model of the Google AI Ultra plan (via Pi). Choose another model.`, { type: "invalid_request_error", code: "model_not_found" });
		}
		if (req.maxTokens != null && (!Number.isSafeInteger(req.maxTokens) || req.maxTokens < 1)) {
			return errorResponse(400, "max_tokens must be a positive integer", { type: "invalid_request_error" });
		}
		if (req.messages.length === 0) return errorResponse(400, "messages is empty", { type: "invalid_request_error" });
		if (signal?.aborted) return new Response(null, { status: 499 });
		this.stats.requests++;
		// 首个可见增量即可交给网关，后台继续持有会话直到结束或取消。
		const ready = req.stream ? Promise.withResolvers() : null;
		const done = this.#run(req, signal, ready?.resolve);
		return ready ? Promise.race([ready.promise, done]) : done;
	}

	async #run(req, signal, onOpen) {
		const start = performance.now();
		const elapsed = () => Math.round(performance.now() - start);
		const trace = {
			model: req.modelId, stream: req.stream, outcome: "error",
			maxTokens: req.maxTokens ?? null, maxTokensField: req.maxTokensField ?? null,
			historyMessages: req.messages.length, toolCount: req.tools.length,
			incomingToolResults: req.messages.filter((message) => message.role === "tool").length,
			incomingToolCalls: req.messages.reduce((count, message) => count + (message.toolCalls?.length ?? 0), 0),
			lastRole: req.messages.at(-1).role,
			effortSpecified: !!req.effort,
		};
		if (this.#hydrogen1024Override && req.modelId === "gemini-4-hydrogen" && req.maxTokens === 1024 &&
			req.messages.length === 1 && req.messages[0].role === "user") {
			req.maxTokens = this.#hydrogen1024Override;
		}
		trace.effectiveMaxTokens = req.maxTokens ?? null;
		let session = null;
		try {
			const acquired = await this.#acquire(req);
			session = acquired.session;
			trace.mode = acquired.kind;
			if (acquired.diagnostics) Object.assign(trace, acquired.diagnostics);
			trace.toolResults = acquired.plan?.toolMessages.length ?? 0;
			trace.acquireMs = elapsed();
			if (signal?.aborted) {
				trace.outcome = "cancelled";
				if (acquired.kind === "bootstrap") await this.#kill(session, "cancelled during startup");
				return new Response(null, { status: 499 });
			}
			await this.#feed(session, acquired, req);
			trace.feedMs = elapsed() - trace.acquireMs;
			trace.thinking = session.thinking;
			return await this.#respond(session, req, signal, onOpen, trace, elapsed);
		}
		catch (error) {
			if (session) await this.#kill(session, "request failed");
			if (error?.bridged) return errorResponse(error.bridged.status, error.message, { headers: error.bridged.headers, type: error.bridged.type });
			// pi 在发 prompt 时才发现没登录：「No API key found for google-ai-ultra」。
			if (NOT_SIGNED_IN.test(String(error?.message ?? ""))) return errorResponse(401, `${String(error.message).split(/\r?\n/)[0]} Run \`pi auth login ${PROVIDER}\` in a terminal, or sign in again in magpie.`, { headers: { "X-Magpie-Sign-In": "expired" }, type: "authentication_error" });
			this.#log(`request failed: ${error?.stack ?? error}`);
			return errorResponse(500, error?.message ?? "the request failed", { type: "api_error" });
		}
		finally {
			if (session && !session.dead) {
				session.lastActive = Date.now();
				if (!session.holdUntilSettled) session.busy = false;
			}
			try {
				this.#metrics({ ...trace, totalMs: elapsed() });
			}
			catch {}
		}
	}

	async close() {
		this.closed = true;
		clearInterval(this.#reaper);
		for (const session of [...this.sessions]) await this.#kill(session, "bridge closed");
	}

	#reap() {
		const now = Date.now();
		for (const session of this.sessions) {
			if (!session.busy && now - session.lastActive > this.#limits.idleMs) this.#kill(session, "idle");
		}
	}

	async #kill(session, why) {
		if (session.dead) return;
		this.#log(`session ${session.id} closed (${why})`);
		session.die(new Error(`the bridge session was closed (${why})`));
		this.sessions.delete(session);
		try {
			await session.stop();
		}
		catch {}
	}

	#makeRoom() {
		if (this.sessions.size >= Math.min(this.#limits.maxSessions, this.#limits.hardMaxSessions)) {
			const idle = [...this.sessions].filter((s) => !s.busy && !s.awaiting.size && !s.runActive);
			for (const session of idle.sort((a, b) => a.lastActive - b.lastActive)) {
				// #kill 在首次 await 前已移出集合，进程自行收尾。
				void this.#kill(session, "room for a new conversation");
				if (this.sessions.size < this.#limits.maxSessions) break;
			}
		}
		if (this.sessions.size >= this.#limits.hardMaxSessions) {
			throw new BridgeFailure(503, "All Pi sessions are in use. Retry shortly.", { "Retry-After": "1" });
		}
	}

	/** 为这次请求挑会话：同一模型、工具齐全、已喂历史是调用方历史的开头、且不在忙。 */
	async #acquire(req) {
		let best = null;
		// 未命中时优先解释相同历史最长的候选。不同模型、范围或忙碌会话不参与历史比较。
		let closest = { stage: 0, reason: "no_session", matched: 0 };
		const miss = (stage, reason, session, base, matched = 0, plan) => {
			const priority = matched - closest.matched || stage - closest.stage ||
				(session?.lastActive ?? 0) - (closest.session?.lastActive ?? 0);
			if (priority > 0) closest = { stage, reason, session, base, matched, plan };
		};
		for (const session of this.sessions) {
			if (session.dead) continue;
			if (session.modelId !== req.modelId) { miss(1, "model"); continue; }
			if (session.scope !== req.scope) { miss(2, "scope"); continue; }
			if (session.busy) { miss(3, "busy"); continue; }
			const base = fedBase(session.fed);
			if (base < (best?.base ?? 0)) continue;
			const matched = matchedPrefix(req.messages, session.fed, base);
			if (!base || matched < base) { miss(4, "history", session, base, matched); continue; }
			const plan = this.#planContinuation(session, base, req.messages);
			if (plan.miss) { miss(5, plan.miss, session, base, matched, plan); continue; }
			if (!req.tools.every((tool) => isDeepStrictEqual(session.definitions.get(tool.name), tool))) {
				miss(6, "tools", session, base, matched);
				continue;
			}
			// 同一问题的不同分支可能共享结构指纹。优先使用回复内容也完全相符的分支。
			const exact = session.fed.every((msg, i) => msg.role !== "assistant" || msg.text === req.messages[i]?.text);
			if (!best || base > best.base || (exact !== best.exact ? exact : session.lastActive > best.session.lastActive)) {
				best = { session, base, plan, exact };
			}
		}
		if (best) {
			// 查找与占用之间不能让出事件循环，两个并发续写只能有一个进入原进程。
			best.session.busy = true;
			this.stats.reused++;
			return { session: best.session, kind: "continue", plan: best.plan };
		}
		this.#makeRoom();
		const diagnostics = this.#describeMiss(closest, req.messages);
		return { session: await this.#start(req), kind: "bootstrap", diagnostics };
	}

	#describeMiss({ reason, session, base, matched, plan }, incoming) {
		const info = { reuseMiss: reason };
		if (!session) return info;
		info.matchedMessages = matched;
		info.historyBase = base;
		info.pendingToolCalls = session.awaiting.size;
		// 仅统计该候选中实际在等的不同调用数。历史里的旧结果、重复结果不重复计入。
		const pendingResults = new Set();
		if (session.awaiting.size) {
			for (const message of incoming) {
				if (message.role !== "tool") continue;
				const id = session.idToPi.get(message.toolCallId);
				if (session.awaiting.has(id)) pendingResults.add(id);
			}
		}
		info.pendingResultMatches = pendingResults.size;
		if (plan) info.echoedAssistant = plan.echoedAssistant;
		if (reason === "history" && !base) info.historyDifference = "empty_base";
		else if (reason === "history" || reason === "assistant") {
			const index = plan?.mismatchIndex ?? matched;
			const expected = session.fed[index];
			const actual = incoming[index];
			info.expectedRole = expected?.role ?? "end";
			info.incomingRole = actual?.role ?? "end";
			info.historyDifference = expected ? historyDifference(expected, actual) : "extra_assistant";
		}
		return info;
	}

	/** 续写计划：跳过调用方原样带回的 assistant 消息，剩下的必须全是本会话发出过的工具结果和新的 user 消息。 */
	#planContinuation(session, base, incoming) {
		let index = base;
		while (index < incoming.length && index < session.fed.length && incoming[index].role === "assistant" && fingerprint(incoming[index]) === fingerprint(session.fed[index])) index++;
		const echoedAssistant = index > base;
		const toolMessages = [];
		const pending = new Set(session.awaiting);
		const userMessages = [];
		for (let i = index; i < incoming.length; i++) {
			const message = incoming[i];
			if (message.role === "tool") {
				if (!pending.delete(session.idToPi.get(message.toolCallId))) return { miss: "tool_id", echoedAssistant };
				toolMessages.push(message);
			}
			else if (message.role === "user") userMessages.push(message);
			else return { miss: "assistant", echoedAssistant, mismatchIndex: i };
		}
		if (!toolMessages.length && session.awaiting.size) return { miss: "pending_tools", echoedAssistant };
		if (!toolMessages.length && !userMessages.length) return { miss: "no_new_input", echoedAssistant };
		return { toolMessages, userMessages, newMessages: incoming.slice(index) };
	}

	async #start(req) {
		const session = new Session(randomBytes(8).toString("hex"), req.modelId, req.tools, req.scope);
		session.limits = this.#limits;
		this.sessions.add(session);
		try {
			await this.#relay.listen();
			if (session.dead) throw new Error("Bridge closed during startup");
			await this.#spawn(session);
			this.stats.started++;
		}
		catch (error) {
			await this.#kill(session, "startup failed");
			this.#relay.unmount(session.id);
			throw await this.#startFailure(error);
		}
		session.fed.push(...req.messages);
		this.#log(`session ${session.id} started for ${req.modelId}`);
		return session;
	}

	/** pi 起不来：区分「没登录」（让 magpie 标记账号）和其他原因。 */
	async #startFailure(error) {
		const message = String(error?.message ?? error).trim();
		const hint = `Run \`pi auth login ${PROVIDER}\` in a terminal, or sign in again in magpie.`;
		if (NOT_SIGNED_IN.test(message)) {
			return new BridgeFailure(401, `${message.split(/\r?\n/)[0]} ${hint}`, { "X-Magpie-Sign-In": "expired" }, "authentication_error");
		}
		let status = "unknown";
		try {
			status = (await this.#authStatus()).status;
		}
		catch {}
		if (status !== "ready") {
			return new BridgeFailure(401, `pi is not signed in to the Google AI Ultra plan (pi auth check: ${status}). ${status === "unknown" ? `${message} ` : ""}${hint}`, { "X-Magpie-Sign-In": "expired" }, "authentication_error");
		}
		return new BridgeFailure(502, message, {}, "api_error");
	}

	/** 等上一个 run 收尾，免得 prompt 撞上「pi 还在忙」。 */
	async #idle(session) {
		if (!session.runActive) return;
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, this.#limits.settleWaitMs);
			session.onSettled = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		if (session.runActive || session.dead) throw new BridgeFailure(503, "Previous Pi turn did not settle.", { "Retry-After": "1" });
	}

	async #feed(session, acquired, req) {
		if (acquired.kind === "continue" && !acquired.plan.toolMessages.length) await this.#idle(session);
		session.nextSystem = req.system;
		session.nextActive = req.tools.map((tool) => tool.name);
		session.nextParams = generationParams(req);
		// Gemini 的推理和正文共用输出上限，不提高调用方预算。下一轮无约束时恢复启动档。
		const brief = req.maxTokens <= SHORT_OUTPUT;
		const thinking = effortToThinking(req.effort ?? (brief ? "minimal" : undefined), session.levels) ?? session.defaultThinking;
		if (thinking && thinking !== session.thinking) {
			await session.rpc.request({ type: "set_thinking_level", level: thinking });
			session.thinking = thinking;
		}
		if (acquired.kind === "bootstrap") {
			const last = userPayload(req.messages.filter((message) => message.role === "user").slice(-1));
			session.mark = session.seq;
			await session.rpc.request({ type: "prompt", message: buildBootstrapPrompt(req.messages), ...(last.images.length ? { images: last.images } : {}) });
			return;
		}
		const { toolMessages, userMessages, newMessages } = acquired.plan;
		let promptAfter = false;
		// 上一轮回复之后的事件都是过程事件，与本轮无关：只看这次喂完之后的事件。
		session.mark = session.seq;
		if (toolMessages.length > 0) {
			if (userMessages.length > 0) {
				// pi 正卡在工具执行上：先把新的 user 消息排进它的队列，再交还工具结果，续写前它就能看到。
				try {
					await session.rpc.request({ type: "steer", ...userPayload(userMessages) });
				}
				catch {
					promptAfter = true;
				}
			}
			for (const message of toolMessages) {
				const piId = session.idToPi.get(message.toolCallId);
				session.awaiting.delete(piId);
				session.deliverResult(piId, toolResultContent(message));
			}
			for (const piId of session.awaiting) {
				session.deliverResult(piId, { content: [{ type: "text", text: "The calling agent returned no result for this tool call." }], isError: true });
			}
			session.awaiting.clear();
		}
		if ((userMessages.length > 0 && toolMessages.length === 0) || promptAfter) {
			try {
				await session.rpc.request({ type: "prompt", ...userPayload(userMessages) });
			}
			catch (error) {
				if (!promptAfter) throw error;
			}
		}
		session.fed.push(...newMessages);
	}

	async #respond(session, req, signal, onOpen, trace, elapsed) {
		const cancelled = new AbortController();
		const stopSignal = signal ? AbortSignal.any([signal, cancelled.signal]) : cancelled.signal;
		const writer = new ChatWriter({ model: req.model || `${PROVIDER}/${req.modelId}`, stream: req.stream, emitReasoning: this.#emitReasoning, onCancel: () => cancelled.abort() });
		// 推理和正文共用上限。短请求先等到有正文或工具调用，避免错误只能写进 SSE。
		const waitForContent = req.maxTokens <= SHORT_OUTPUT;
		const open = () => {
			if (!req.stream || writer.opened) return;
			trace.streamOpenMs = elapsed();
			writer.open();
			onOpen(writer.response);
		};
		let lastError = null;
		const fail = (mapped) => {
			trace.errorStatus = mapped.status;
			if (writer.opened) return writer.streamError({ message: mapped.body.error.message, type: mapped.body.error.type, code: mapped.body.error.code });
			return errorResponse(mapped.status, mapped.body.error.message, { headers: mapped.headers, type: mapped.body.error.type, code: mapped.body.error.code });
		};
		const stall = setTimeout(() => {
			this.#log(`session ${session.id}: pi sent nothing for ${Math.round(this.#limits.stallMs / 60000)} minutes`);
			this.#kill(session, "stalled");
		}, this.#limits.stallMs);
		try {
			for (;;) {
				const next = await session.next(stopSignal);
				if (next.aborted || stopSignal.aborted) {
					trace.outcome = "cancelled";
					if (writer.opened) writer.streamError({ message: "Request cancelled", type: "cancelled" });
					return await this.#abort(session);
				}
				if (next.seq <= session.mark) continue;
				stall.refresh?.();
				if (next.failure) return fail(mapProcessError(`${next.failure.message}${session.stderrTail.trim() ? `: ${lastLine(session.stderrTail)}` : ""}`));
				const event = next.event;
				if (event.type === "message_update") {
					const update = event.assistantMessageEvent;
					if (update?.type === "text_delta" && update.delta) {
						trace.firstDeltaMs ??= elapsed();
						if (update.delta.trim()) trace.firstTextMs ??= elapsed();
						if (!waitForContent || trace.firstTextMs != null) open();
						writer.text(update.delta);
					}
					else if (update?.type === "thinking_delta" && update.delta) {
						trace.firstDeltaMs ??= elapsed();
						if (this.#emitReasoning && !waitForContent) open();
						writer.reasoning(update.delta);
					}
				}
				else if (event.type === "message_end" && event.message?.role === "assistant") {
					const message = event.message;
					if (message.stopReason === "error") {
						// pi 可能自己重试：调用方还没看到内容就让它重试，看到过了就让调用方重发整轮。
						lastError = message.errorMessage || "pi reported an error";
						writer.reset();
						continue;
					}
					if (message.stopReason === "aborted") {
						trace.outcome = "cancelled";
						if (writer.opened) writer.streamError({ message: "Pi aborted", type: "cancelled" });
						return await this.#abort(session);
					}
					const usage = toChatUsage(message.usage);
					if (usage) {
						this.stats.input += usage.prompt_tokens;
						this.stats.output += usage.completion_tokens;
					}
					trace.outputTokens = message.usage?.output;
					trace.reasoningTokens = message.usage?.reasoning;
					const visible = message.content?.some((block) => (block.type === "text" && block.text?.trim()) || (block.type === "toolCall" && block.name));
					if (message.stopReason === "length" && !visible) {
						this.stats.exhausted++;
						trace.outcome = "output_budget_exhausted";
						// Magpie 按文本推断流内状态。"limit reached" 会误触额度分类并引发重试。
						const reason = req.maxTokens
							? `Invalid ${req.maxTokensField}=${req.maxTokens} for this response. No text or tool call fit after reasoning. Increase ${req.maxTokensField} or reduce reasoning_effort.`
							: "Generation ended during reasoning before any text or tool call. Specify max_tokens or reduce reasoning_effort.";
						return fail({ status: req.maxTokens ? 400 : 502, body: { error: { message: reason, type: req.maxTokens ? "invalid_request_error" : "api_error", code: trace.outcome } } });
					}
					trace.outcome = message.stopReason ?? "stop";
					return this.#finish(session, req, message, writer, open, usage);
				}
				else if (event.type === "auto_retry_start") {
					trace.retries = (trace.retries ?? 0) + 1;
					this.#log(`pi retries (${event.attempt}/${event.maxAttempts})`);
					if (writer.opened) {
						await this.#abort(session);
						return writer.streamError({ message: lastError ?? event.errorMessage, type: "api_error" });
					}
					writer.keepalive(`pi retrying, attempt ${event.attempt} of ${event.maxAttempts}`);
				}
				else if (event.type === "auto_retry_end" && event.success === false && lastError) return fail(mapPiError(lastError));
				else if (event.type === "agent_settled") {
					if (lastError) return fail(mapPiError(lastError));
					return fail(mapProcessError(`pi settled without answering${session.stderrTail.trim() ? `: ${lastLine(session.stderrTail)}` : ""}`));
				}
			}
		}
		catch (error) {
			if (writer.opened) writer.streamError({ message: "Pi stream failed", type: "api_error" });
			throw error;
		}
		finally {
			clearTimeout(stall);
		}
	}

	#finish(session, req, message, writer, open, usage) {
		const content = Array.isArray(message.content) ? message.content : [];
		const text = content.filter((block) => block.type === "text").map((block) => block.text).join("");
		const reasoning = content.filter((block) => block.type === "thinking").map((block) => block.thinking).join("");
		writer.setContent(text, reasoning);
		open();
		const toolCalls = [];
		content.filter((block) => block.type === "toolCall" && block.name).forEach((call, index) => {
			const piId = typeof call.id === "string" && call.id ? call.id : `call_${session.callCounter++}`;
			let mine = piId;
			while (session.idToPi.has(mine)) mine = `${piId}_${++session.callCounter}`;
			session.idToPi.set(mine, piId);
			session.idToMine.set(piId, mine);
			session.awaiting.add(piId);
			session.slot(piId);
			writer.toolCall(index, { id: mine, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) });
			toolCalls.push({ id: mine, name: call.name, arguments: call.arguments ?? {} });
		});
		session.fed.push({ role: "assistant", text, toolCalls });
		const reason = toolCalls.length > 0 ? "tool_calls" : message.stopReason === "length" ? "length" : "stop";
		this.#log(`answered ${req.modelId}: ${reason}${usage ? `, ${usage.prompt_tokens} in / ${usage.completion_tokens} out` : ""}`);
		return writer.finish({ reason, usage });
	}

	/** 调用方放弃了：让 pi 停下，会话等到它收尾后再接新请求。 */
	async #abort(session) {
		session.rpc?.request({ type: "abort" }, { timeoutMs: this.#limits.settleWaitMs }).catch(() => {});
		if (session.runActive && !session.dead) {
			session.holdUntilSettled = true;
			const timer = setTimeout(() => {
				if (session.holdUntilSettled) void this.#kill(session, "abort did not settle");
			}, this.#limits.settleWaitMs);
			session.onSettled = () => clearTimeout(timer);
		}
		return new Response(null, { status: 499 });
	}

	/** 默认的会话启动：真实的 pi，RPC 模式，带桥接扩展。 */
	async #spawnReal(session) {
		const launch = this.#launch();
		this.#relay.mount(session.id, session.token, session.relayHandlers(this.#log));
		const child = spawnPi({
			node: launch.node,
			cliPath: launch.cliPath,
			installRoot: launch.installRoot,
			args: bridgeArgs({ extensionPath: launch.extensionPath, modelId: session.modelId }),
			cwd: launch.cwd,
			env: bridgeEnv({ relayUrl: this.#relay.url, token: session.token, sessionId: session.id, proxy: launch.proxy, piDir: launch.piDir }),
		});
		const rpc = new PiRpc({ child });
		session.rpc = rpc;
		rpc.on("event", (event) => session.onEvent(event, this.#log));
		rpc.on("exit", () => {
			const exited = rpc.exited;
			if (session.dead) return;
			this.#log(`session ${session.id}: pi exited (${JSON.stringify(exited)})`);
			session.die(new Error(exited?.error ? `pi could not start: ${exited.error}` : "pi exited before answering"));
			this.sessions.delete(session);
			this.#relay.unmount(session.id);
		});
		session.stop = async () => {
			await stopPi(child, { graceMs: 5000 });
			this.#relay.unmount(session.id);
		};
		try {
			const state = await rpc.request({ type: "get_state" }, { timeoutMs: this.#limits.startTimeoutMs });
			if (state.model?.provider !== PROVIDER || state.model?.id !== session.modelId) {
				throw new Error(`pi did not select ${PROVIDER}/${session.modelId} (it has ${state.model ? `${state.model.provider}/${state.model.id}` : "no model"})`);
			}
			const { levels } = await rpc.request({ type: "get_available_thinking_levels" });
			session.levels = Array.isArray(levels) ? levels : [];
			session.defaultThinking = session.thinking = state.thinkingLevel;
		}
		catch (error) {
			try {
				await stopPi(child, { graceMs: 2000 });
			}
			catch {}
			this.#relay.unmount(session.id);
			const tail = lastLine(rpc.stderrTail);
			throw new Error(`${error?.message ?? error}${tail ? `: ${tail}` : ""}`);
		}
	}
}

function safeParse(text) {
	try {
		return JSON.parse(text);
	}
	catch {
		return undefined;
	}
}
