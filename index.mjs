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
import { PROVIDER, PROVIDER_NAME, magpieModels } from "./lib/models.mjs";
import { bridgeCwd, defaultPiDir, findNode, openLoginTerminal, piAuthStatus, resolvePiCli } from "./lib/pi-process.mjs";
import { QuotaReader, queryPiQuota, quotaWindows } from "./lib/quota.mjs";
import { RelayServer } from "./lib/relay-server.mjs";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 占位地址：请求从不发往这里，全部由 loader 的 fetch 交给桥接。 */
const BASE_URL = `https://${PROVIDER}.via-pi.invalid/v1`;
const STATUS_CACHE_MS = 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
		log,
		metrics: options.metrics ? (record) => process.stderr.write(`[google-ai-ultra] metrics ${JSON.stringify(record)}\n`) : undefined,
		limits: { maxSessions: options.maxSessions, idleMs: options.idleMinutes * 60_000 },
		emitReasoning: options.emitReasoning,
		hydrogen1024Override: options.hydrogen1024Override,
	});

	const quota = options.quota ? new QuotaReader({ query: () => queryPiQuota({ launch: install }), log }) : null;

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

	return {
		config: async (cfg) => {
			cfg.provider ??= {};
			cfg.provider[PROVIDER] ??= {
				name: PROVIDER_NAME,
				npm: "@ai-sdk/openai-compatible",
				api: BASE_URL,
				models: magpieModels(),
			};
		},

		auth: {
			provider: PROVIDER,
			methods: [
				{
					type: "oauth",
					label: "Sign in with Google AI Ultra (through Pi)",
					// magpie 只从 callback() 接受登录成功（authorize 返回后由它调用）；这里第一次检测到 pi 已登录就直接成功。
					async authorize(inputs, { signal } = {}) {
						const first = await status();
						// 登录由真实 pi 完成（pi auth login 需要交互式终端）：有桌面就开一个终端窗口跑它；
						// 没有（SSH 进来的服务器）就给出手动步骤：pi 支持把浏览器跳转后的完整链接粘回终端，服务器上不需要浏览器和端口转发。
						let opened = false;
						if (first.status !== "ready") {
							try {
								const { node, cliPath, launcherPath } = install();
								opened = openLoginTerminal({ node, launcherPath, cliPath });
							}
							catch {}
						}
						const lines = ["登录由真实的 Pi 完成。"];
						if (first.status === "ready") lines[0] = "Pi 已登录 Google AI Ultra，直接沿用它的登录。";
						else {
							lines.push(opened
								? "已为你打开一个终端窗口运行 pi auth login google-ai-ultra；没有弹出来，就自己开一个终端执行它。"
								: "在运行 magpie 的那台机器的终端里执行（远端服务器就是 SSH 终端）：\n  pi auth login google-ai-ultra --no-browser");
							lines.push("把终端打印的链接复制到你自己电脑的浏览器打开，用持有 Google AI Ultra 的账号授权。");
							if (!opened) lines.push("浏览器最后会停在一个打不开的 127.0.0.1 页面，这是正常的：把地址栏里的完整链接复制，粘回终端并回车。");
							lines.push("完成后这里会自动检测（约 9 分钟内）。");
						}
						return {
							opened,
							instructions: lines.join("\n"),
							method: "auto",
							async callback(code, { signal: callbackSignal } = {}) {
								if (first.status === "ready") return success();
								const deadline = Date.now() + 9 * 60_000;
								while (Date.now() < deadline) {
									if (callbackSignal?.aborted || signal?.aborted) break;
									await sleep(3000);
									statusAt = 0;
									if ((await status()).status === "ready") return success();
								}
								return {
									type: "failed",
									error: "Pi 仍未登录 Google AI Ultra。确认终端里的 pi auth login google-ai-ultra 已显示 connected，再在这里点一次登录。",
								};
							},
						};
					},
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
						error: `Pi 未登录 Google AI Ultra（pi auth check: ${current.status}）。在终端运行 pi auth login google-ai-ultra，或在这里重新登录。`,
						windows: [],
						signIn: "expired",
					};
				}
				const tokens = bridge.stats.input + bridge.stats.output;
				return {
					plan,
					user: "pi",
					windows: [...(quota ? quotaWindows(await quota.read({ asked })) : []), { name: "本次运行", display: `${bridge.stats.requests} 次请求 · 新建 ${bridge.stats.started} · 复用 ${bridge.stats.reused} · 空回复截断 ${bridge.stats.exhausted} · ${tokens} tokens`, aside: true }],
				};
			},
		},

		provider: {
			id: PROVIDER,
			async models(provider) {
				return provider.models;
			},
		},
	};
}

export default { id: PROVIDER, server };

export const _internal = { readOptions, BASE_URL };
