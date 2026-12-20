/**
 * magpie / OpenCode 提供方插件：Google AI Ultra 计划，经本机真实的 Pi CLI。
 *
 * 登录、令牌续期和每一次模型请求都由真实 pi 完成（pi auth login / pi --mode rpc）；插件进程不保存、不读取
 * pi 的凭据。pi 要调工具时，经回环转发交给发起请求的 agent 执行，pi 的工具循环原生续写。
 * 剩余额度由加载进 pi 的 pi-quota-extension.ts 查询，令牌不离开 pi 进程（选项 quota: false 可关闭）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bridge } from "./lib/bridge.mjs";
import { errorResponse } from "./lib/errors.mjs";
import { PROVIDER, PROVIDER_NAME, createModelCatalog, magpieModels } from "./lib/models.mjs";
import { startPiLogin } from "./lib/pi-login.mjs";
import { bridgeCwd, defaultPiDir, findNode, piAuthStatus, resolvePiCli } from "./lib/pi-process.mjs";
import { QuotaReader, queryPiQuota, quotaWindows } from "./lib/quota.mjs";
import { RelayServer } from "./lib/relay-server.mjs";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 占位地址：请求从不发往这里，全部由 loader 的 fetch 交给桥接。 */
const BASE_URL = `https://${PROVIDER}.via-pi.invalid/v1`;
const STATUS_CACHE_MS = 60_000;
const LOGIN_NOTE = [
	"用持有 Google AI Ultra 的账号授权，登录由 Pi 完成。",
	"Google 会记录并可能审阅这个计划的提示词和回复（Unpaid Services 条款：https://ai.google.dev/gemini-api/terms#unpaid-services）。",
].join("\n");

function readOptions(raw) {
	const source = typeof raw === "string" ? safeJson(raw) : raw;
	const options = source && typeof source === "object" ? source : {};
	const count = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
	const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	return {
		node: text(options.node),
		piDir: text(options.piDir),
		piCli: text(options.piCli),
		proxy: text(options.proxy),
		maxSessions: count(options.maxSessions, 8),
		idleMinutes: count(options.idleMinutes, 15),
		emitReasoning: options.emitReasoning !== false,
		debug: options.debug === true,
		metrics: options.metrics === true,
		quota: options.quota !== false,
		hydrogen1024Override: options.hydrogen1024Override,
	};
}

function safeJson(text) {
	try {
		return JSON.parse(text);
	}
	catch {
		return undefined;
	}
}

/** 真实 pi 的启动要素，首次用到时解析一次。 */
function installResolver(options) {
	let cached = null;
	return () => {
		if (cached) return cached;
		const piDir = options.piDir ?? defaultPiDir();
		const node = options.node ?? findNode();
		if (!node) throw new Error("找不到 Node.js（pi 需要它运行，22.19 以上）。把 node 加进 PATH，或在插件选项里把 node 设成 node 可执行文件的完整路径。");
		const { cliPath, installRoot, version } = resolvePiCli(piDir, { piCli: options.piCli, node });
		const launcherPath = path.join(piDir, "bin", "pi-launcher.js");
		cached = {
			node,
			cliPath,
			installRoot,
			version,
			piDir,
			launcherPath: fs.existsSync(launcherPath) ? launcherPath : null,
			extensionPath: path.join(PLUGIN_DIR, "pi-bridge-extension.ts"),
			quotaExtensionPath: path.join(PLUGIN_DIR, "pi-quota-extension.ts"),
			cwd: bridgeCwd(),
			proxy: options.proxy,
		};
		return cached;
	};
}

export async function server(input, rawOptions) {
	const options = readOptions(rawOptions);
	const log = (line) => {
		if (options.debug) process.stderr.write(`[google-ai-ultra] ${line}\n`);
	};
	const install = installResolver(options);
	const catalog = createModelCatalog({
		piDir: options.piDir ?? defaultPiDir(),
		resolveCliPath: () => {
			try {
				return install().cliPath;
			}
			catch {
				return undefined;
			}
		},
	});
	const relay = new RelayServer({ log });
	let statusAt = 0;
	let statusLast = null;

	// pi auth check --json：pi 自己判断它的 Google AI Ultra 登录是否可用（过期会顺手续期）。结果缓存一分钟。
	async function status() {
		if (statusLast && Date.now() - statusAt < STATUS_CACHE_MS) return statusLast;
		try {
			const { node, cliPath, launcherPath, installRoot, piDir } = install();
			const result = await piAuthStatus({ node, cliPath, launcherPath, installRoot, piDir, proxy: options.proxy });
			statusLast = { status: result.status, detail: result.stderr };
		}
		catch (error) {
			statusLast = { status: "error", detail: error?.message ?? String(error) };
		}
		statusAt = Date.now();
		return statusLast;
	}

	const bridge = new Bridge({
		relay,
		launch: install,
		authStatus: status,
		getModels: () => catalog.get(),
		log,
		metrics: options.metrics ? (record) => process.stderr.write(`[google-ai-ultra] metrics ${JSON.stringify(record)}\n`) : undefined,
		limits: { maxSessions: options.maxSessions, idleMs: options.idleMinutes * 60_000 },
		emitReasoning: options.emitReasoning,
		hydrogen1024Override: options.hydrogen1024Override,
	});

	const quota = options.quota
		? new QuotaReader({
			query: () => {
				const models = catalog.get();
				const modelId = Object.hasOwn(models, "gemini-3.5-flash-lite") ? "gemini-3.5-flash-lite" : Object.keys(models)[0] ?? "gemini-3.5-flash-lite";
				return queryPiQuota({ launch: install, modelId });
			},
			log,
		})
		: null;

	// magpie 只需要一条「已登录」的记录；真正的凭据在 pi 自己的 auth.json 里。
	const success = () => {
		quota?.clear();
		return {
			type: "success",
			refresh: "pi-managed",
			access: "pi",
			expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
			accountId: "pi",
			metadata: { via: "pi" },
		};
	};

	const freshStatus = () => {
		statusAt = 0;
		return status();
	};

	// 同一时间只留一次登录：重新点登录时，上一次还在等浏览器的 pi 进程先结束。
	let login = null;

	// 点登录就走 Google 授权，pi 已登录时也一样，方便提前续期或换账号；完成前原来的登录不受影响。
	async function authorize(_inputs, { signal } = {}) {
		login?.cancel();
		login = null;
		let run;
		try {
			run = await startPiLogin(install());
		}
		catch (error) {
			// 开不了伪终端：在终端里登录过的可以直接沿用，没有就给出手动命令
			if ((await freshStatus()).status === "ready") return { instructions: "Pi 已登录 Google AI Ultra，直接沿用。", method: "auto", callback: async () => success() };
			return { type: "failed", error: `Pi 登录没能启动：${error?.message ?? error}。可以在运行 magpie 的机器上执行 pi auth login ${PROVIDER} --no-browser，完成后再点一次登录。` };
		}
		login = run;
		if (signal?.aborted) run.cancel();
		return {
			url: run.url,
			instructions: LOGIN_NOTE,
			method: "auto",
			async callback(_code, { signal: waiting } = {}) {
				if (waiting?.aborted) run.cancel();
				waiting?.addEventListener("abort", run.cancel, { once: true });
				const result = await run.done;
				waiting?.removeEventListener("abort", run.cancel);
				if (login === run) login = null;
				if (!result.ok) return { type: "failed", error: /^fetch failed/.test(result.error) ? "Pi 连不上 Google，授权码没能换成登录。请检查这台机器的网络，或在插件选项里设置 proxy。" : result.error };
				const checked = await freshStatus();
				return checked.status === "ready" ? success() : { type: "failed", error: `Pi 保存了登录，但检查没有通过（pi auth check: ${checked.status}）。请再登录一次。` };
			},
		};
	}

	return {
		config: async (cfg) => {
			cfg.provider ??= {};
			cfg.provider[PROVIDER] ??= {
				name: PROVIDER_NAME,
				npm: "@ai-sdk/openai-compatible",
				api: BASE_URL,
				models: magpieModels(catalog.get()),
			};
		},

		auth: {
			provider: PROVIDER,
			methods: [
				{
					type: "oauth",
					label: "Sign in with Google AI Ultra (through Pi)",
					authorize,
				},
			],
			// pi 只有一份 Google 登录：再登录就是替换它。
			single: true,
			async loader(getAuth) {
				return {
					baseURL: BASE_URL,
					async fetch(requestUrl, init = {}) {
						const pathname = new URL(String(requestUrl)).pathname;
						if (!pathname.endsWith("/chat/completions")) {
							return errorResponse(404, `${pathname} is not served: the Google AI Ultra (via Pi) provider speaks chat completions only.`, { type: "invalid_request_error" });
						}
						const body = typeof init.body === "string" ? init.body : init.body instanceof Uint8Array ? Buffer.from(init.body).toString("utf8") : undefined;
						return await bridge.handle(body, { signal: init.signal });
					},
				}
			},
			// 月额度由 pi 里的扩展查询；本次运行经桥接用掉的 token 仅供查看，不参与路由。
			async usage(_getAuth, _provider, { asked } = {}) {
				const plan = "Google AI Ultra · via Pi";
				const current = await status();
				if (current.status !== "ready") {
					return {
						plan,
						error: `Pi 未登录 Google AI Ultra（pi auth check: ${current.status}）。请重新登录。`,
						windows: [],
						signIn: "expired",
					};
				}
				const tokens = bridge.stats.input + bridge.stats.output;
				return {
					plan,
					user: "pi",
					windows: [...(quota ? quotaWindows(await quota.read({ asked }), catalog.get()) : []), { name: "本次运行", display: `${bridge.stats.requests} 次请求 · 新建 ${bridge.stats.started} · 复用 ${bridge.stats.reused} · 空回复截断 ${bridge.stats.exhausted} · ${tokens} tokens`, aside: true }],
				};
			},
		},

		provider: {
			id: PROVIDER,
			async models(provider) {
				const latest = magpieModels(catalog.get());
				if (provider && typeof provider === "object") provider.models = latest;
				return latest;
			},
		},
	};
}

export default { id: PROVIDER, server };

export const _internal = { readOptions, BASE_URL };
