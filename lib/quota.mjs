/** Google AI Ultra 的剩余月额度：让一个短命的真实 pi 去查，解析后换成 magpie 用量卡片的窗口。 */
import { randomBytes } from "node:crypto";
import { MODELS } from "./models.mjs";
import { bridgeArgs, bridgeEnv, spawnPi, stopPi } from "./pi-process.mjs";
import { RelayServer } from "./relay-server.mjs";

const CACHE_MS = 120_000;
/** 用户手动刷新也至少隔这么久，免得连点时反复启动 pi。 */
const MIN_GAP_MS = 10_000;
const TIMEOUT_MS = 25_000;

const round = (value) => Math.round(value * 10) / 10;
const percent = (value) => (typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined);

/** 解析 getUsagePerUserQuota 的响应；看不出额度时返回 null，不猜成 0% 或 100%。 */
export function parseQuota(body) {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const reset = typeof body.resetTime === "string" ? Date.parse(body.resetTime) : NaN;
	const resetsAt = Number.isNaN(reset) ? undefined : new Date(reset).toISOString();
	// protobuf 的 JSON 会省略值为 0 的字段：有重置时间而没有百分比，就是用完了。
	const exact = body.remainingPercentage === undefined && resetsAt ? 0 : percent(body.remainingPercentage);
	if (exact === undefined) return null;
	// 用到 100% 时 magpie 会停用账号，所以只要还有剩余，就不能四舍五入成用完。
	const remaining = exact > 0 ? Math.max(0.1, round(exact)) : 0;
	const models = (remaining < 100 && Array.isArray(body.modelUsages) ? body.modelUsages : [])
		.map((item) => ({ id: item?.modelId, share: percent(item?.usedPercentage) }))
		.filter((item) => typeof item.id === "string" && item.id && item.share > 0)
		.map((item) => ({ id: item.id, share: round(item.share) }))
		.sort((a, b) => b.share - a.share);
	return { remaining, used: round(100 - remaining), resetsAt, models };
}

const modelName = (id, models = MODELS) => (Object.hasOwn(models, id) ? models[id].name.replace(/^Gemini /, "") : id);

/** magpie 用量卡片的窗口。只有「月额度」参与路由，其余仅供查看。 */
export function quotaWindows(quota, models = MODELS) {
	if (!quota) return [{ name: "剩余额度", display: "暂时读不到", aside: true }];
	const windows = [
		{ name: "月额度", used: quota.used, ...(quota.resetsAt ? { resetsAt: quota.resetsAt } : {}) },
		{ name: "剩余额度", display: `${quota.remaining}%`, aside: true },
	];
	if (quota.models.length) windows.push({ name: "已用占比", display: quota.models.map((item) => `${modelName(item.id, models)} ${item.share}%`).join(" · "), aside: true });
	return windows;
}

/** 启动一次只加载额度扩展的 pi，等它经回环交回结果。返回 { status, body?, error? }。回环服务每次单开，用完即关。 */
export async function queryPiQuota({ launch, modelId = "gemini-3.5-flash-lite", timeoutMs = TIMEOUT_MS }) {
	const { node, cliPath, installRoot, quotaExtensionPath, cwd, proxy, piDir } = launch();
	const relay = new RelayServer();
	const relayUrl = await relay.listen();
	const id = `quota-${randomBytes(8).toString("hex")}`;
	const token = randomBytes(24).toString("hex");
	let child;
	let timer;
	try {
		return await new Promise((resolve, reject) => {
			relay.mount(id, token, {
				getConfig: () => ({}),
				getParams: () => ({}),
				onCall: (_callId, result) => {
					resolve(result);
					return { ok: true };
				},
			});
			timer = setTimeout(() => reject(new Error("quota query timed out")), timeoutMs);
			child = spawnPi({
				node,
				cliPath,
				installRoot,
				args: bridgeArgs({ extensionPath: quotaExtensionPath, modelId }),
				cwd,
				env: bridgeEnv({ relayUrl, token, sessionId: id, proxy, piDir }),
			});
			// 管道要读空，否则 pi 可能卡在写输出上。
			child.stdout.resume();
			child.stderr.resume();
			child.stdin.on("error", () => {});
			child.once("error", reject);
			child.once("exit", (code) => reject(new Error(`pi exited (${code}) before answering the quota query`)));
		});
	}
	finally {
		clearTimeout(timer);
		if (child) void stopPi(child, { graceMs: 2000 });
		await relay.close();
	}
}

/** 带缓存的额度读取：并发请求共用一次查询；读不到时返回 null 且不抛错，10 秒后可重试。 */
export class QuotaReader {
	#query;
	#log;
	#now;
	#last = null;
	#pending = null;

	constructor({ query, log = () => {}, now = Date.now }) {
		this.#query = query;
		this.#log = log;
		this.#now = now;
	}

	/** asked：用户手动刷新，跳过缓存。 */
	async read({ asked = false } = {}) {
		const age = this.#last ? this.#now() - this.#last.at : Infinity;
		if (age < (asked || !this.#last?.quota ? MIN_GAP_MS : CACHE_MS)) return this.#last.quota;
		this.#pending ??= this.#fetch().finally(() => {
			this.#pending = null;
		});
		return this.#pending;
	}

	/** 登录换了账号：旧账号的额度作废。 */
	clear() {
		this.#last = null;
	}

	async #fetch() {
		let quota = null;
		try {
			const result = await this.#query();
			quota = result?.status === 200 ? parseQuota(result.body) : null;
			if (!quota) this.#log(`quota unavailable: HTTP ${result?.status ?? "?"}${result?.error ? ` ${result.error}` : ""}`);
		}
		catch (error) {
			this.#log(`quota unavailable: ${error?.message ?? error}`);
		}
		this.#last = { at: this.#now(), quota };
		return quota;
	}
}
