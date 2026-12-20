/**
 * 查询 Google AI Ultra 的剩余月额度。插件为每次查询启动一个短命的真实 pi，只加载本文件。
 *
 * 登录信息向 pi 要（过期由 pi 自己续），只在本进程里用于这一个只读请求；
 * 交回插件的只有 HTTP 状态和 Google 返回的额度 JSON，令牌不离开 pi 进程。
 * 这个请求由本扩展发出，pi 目前没有自带的额度查询。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER = "google-ai-ultra";
const USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";

export default function (pi: ExtensionAPI): void {
	const { PI_BRIDGE_URL, PI_BRIDGE_TOKEN, PI_BRIDGE_SESSION } = process.env;
	if (!PI_BRIDGE_URL || !PI_BRIDGE_TOKEN || !PI_BRIDGE_SESSION) throw new Error("pi-quota-extension: 本扩展只应由 magpie 的桥接服务启动");

	pi.on("session_start", async (_event, ctx) => {
		let result: { status: number; body?: unknown; error?: string };
		try {
			const headers = (await ctx.modelRegistry.getProviderAuth(PROVIDER))?.auth.headers ?? {};
			const authorization = Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];
			if (!authorization) throw new Error("not signed in");
			const res = await fetch(USAGE_URL, {
				headers: { accept: "application/json", authorization },
				redirect: "error",
				signal: AbortSignal.timeout(8_000),
			});
			result = { status: res.status, body: res.ok ? await res.json() : undefined };
		}
		catch (error) {
			// 只报错误类别，原文可能带请求细节。
			result = { status: 0, error: error instanceof Error ? error.name : "Error" };
		}
		await fetch(`${PI_BRIDGE_URL}/session/${encodeURIComponent(PI_BRIDGE_SESSION)}/call/quota`, {
			method: "POST",
			headers: { authorization: `Bearer ${PI_BRIDGE_TOKEN}`, "content-type": "application/json" },
			body: JSON.stringify(result),
		}).catch(() => {});
	});
}
