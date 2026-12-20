/**
 * magpie → pi 桥接扩展。真实 pi 为一个桥接会话启动时加载本文件：
 *
 *   pi --mode rpc --no-session --no-extensions --no-builtin-tools ... -e <本文件>
 *
 * 每一次模型请求都由 pi 自己的登录、pi 自己的代码发出；Google 只看到真实 pi 的流量。
 * 本文件只做三件事：
 *   1. 用调用方 agent 的系统提示词整体替换 pi 的默认提示词；
 *   2. 把调用方声明的工具原样注册成 pi 的自定义工具，执行时经回环 HTTP 转回桥接服务，
 *      由发起请求的 agent 执行并把结果送回，pi 的工具循环照常续写（thought signature 留在 pi 的上下文里）；
 *   3. 按请求套用生成参数（max_output_tokens 等）。
 *
 * 需要环境变量：PI_BRIDGE_URL（如 http://127.0.0.1:端口）、PI_BRIDGE_TOKEN、PI_BRIDGE_SESSION。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type BridgeTool = { name: string; description: string; parameters: unknown };
type BridgeConfig = { systemPrompt: string; tools: BridgeTool[]; activeTools?: string[] };
type TextPart = { type: "text"; text: string };
type ImagePart = { type: "image"; data: string; mimeType: string };

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`pi-bridge-extension: 环境变量 ${name} 未设置（本扩展只应由 magpie 的桥接服务启动）`);
	return value;
}

export default async function (pi: ExtensionAPI): Promise<void> {
	const base = required("PI_BRIDGE_URL").replace(/\/+$/, "");
	const token = required("PI_BRIDGE_TOKEN");
	const session = encodeURIComponent(required("PI_BRIDGE_SESSION"));

	const call = async (path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}) => {
		return await fetch(`${base}/session/${session}${path}`, {
			method: init.method ?? "GET",
			headers: {
				authorization: `Bearer ${token}`,
				...(init.body !== undefined ? { "content-type": "application/json" } : {}),
			},
			body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
			signal: init.signal,
		});
	};
	const fetchConfig = async (): Promise<BridgeConfig> => {
		const res = await call("/config");
		if (!res.ok) throw new Error(`pi-bridge-extension: 取不到桥接配置（HTTP ${res.status}）`);
		return (await res.json()) as BridgeConfig;
	};

	const config = await fetchConfig();
	for (const tool of config.tools) {
		pi.registerTool({
			name: tool.name,
			label: tool.name,
			description: tool.description,
			parameters: tool.parameters as never,
			async execute(toolCallId, params, signal) {
				const res = await call(`/call/${encodeURIComponent(toolCallId)}`, {
					method: "POST",
					body: { name: tool.name, args: params },
					signal,
				});
				if (!res.ok) throw new Error(`magpie 桥接服务回答 ${res.status}: ${(await res.text()).slice(0, 500)}`);
				const out = (await res.json()) as { content?: unknown; isError?: boolean };
				const content: (TextPart | ImagePart)[] = (Array.isArray(out.content) ? out.content : [])
					.filter((part): part is Record<string, unknown> => !!part && typeof part === "object")
					.map((part) =>
						part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string"
							? { type: "image" as const, data: part.data, mimeType: part.mimeType }
							: { type: "text" as const, text: String(part.text ?? "") },
					)
					// 没有文字时补一个空文本块，pi 的工具结果至少要有一块内容。
					.concat([{ type: "text" as const, text: "" }]);
				return out.isError ? { content, details: {}, isError: true } : { content, details: {} };
			},
		});
	}

	// 运行时在扩展加载完成后才可用：激活工具要等到 session_start。
	const activate = (names: string[]) => pi.setActiveTools(names);
	let activeKey = "";
	if (config.tools.length > 0) {
		pi.on("session_start", async () => {
			activate(config.tools.map((tool) => tool.name));
			activeKey = config.tools.map((tool) => tool.name).join("\u0000");
		});
	}

	// 每一轮开跑前取这一轮的系统提示词与工具范围：提示词可以逐轮变化，工具只能在本会话已注册的范围内收窄。
	pi.on("before_agent_start", async () => {
		let run: BridgeConfig | null = null;
		try {
			run = await fetchConfig();
		}
		catch {
			// 取不到就沿用上一轮的提示词。
		}
		if (run?.activeTools) {
			const key = run.activeTools.join("\u0000");
			if (key !== activeKey) {
				activate(run.activeTools);
				activeKey = key;
			}
		}
		const systemPrompt = (run?.systemPrompt ?? config.systemPrompt ?? "").trim();
		return { systemPrompt: systemPrompt || "You are a helpful assistant." };
	});

	// 每次模型调用都获取当前请求参数，重试时保持上限，工具结果续写时读取新预算。
	pi.on("before_provider_request", async (event) => {
		let res: Response;
		try {
			res = await call("/params");
		}
		catch {
			return undefined;
		}
		if (!res.ok) return undefined;
		const params = (await res.json()) as Record<string, unknown>;
		if (!params || Object.keys(params).length === 0) return undefined;
		const payload = event.payload as { generation_config?: Record<string, unknown> };
		return { ...payload, generation_config: { ...(payload.generation_config ?? {}), ...params } };
	});

	// 看门狗：Windows 上宿主进程死掉后 stdin 可能收不到 EOF（管道句柄被兄弟进程继承），
	// 那样 pi 会一直挂着。桥接服务连续三次 ping 不通就当宿主没了，自行退出。
	let ctxRef: ExtensionContext | null = null;
	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
	});
	let misses = 0;
	const watchdog = setInterval(async () => {
		try {
			const res = await call("/ping", { signal: AbortSignal.timeout(5_000) });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			misses = 0;
			return;
		}
		catch {}
		if (++misses < 3) return;
		clearInterval(watchdog);
		try {
			ctxRef?.shutdown();
		}
		catch {}
		setTimeout(() => process.exit(0), 5_000).unref?.();
	}, 20_000);
	watchdog.unref?.();
}
