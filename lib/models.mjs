/** Google AI Ultra 计划的模型目录：动态读取本机 Pi 的内置目录与 models-store.json，不可用时回退到静态默认表。 */
import fs from "node:fs";
import path from "node:path";

export const PROVIDER = "google-ai-ultra";
export const PROVIDER_NAME = "Google AI Ultra (via Pi)";

export const LIMITS = { context: 1048576, output: 65536 };

export const MODELS = {
	"gemini-4-hydrogen": { name: "Gemini 4 Hydrogen", thinking: ["low", "medium", "high", "xhigh"] },
	"gemini-4-neon": { name: "Gemini 4 Neon", thinking: ["low", "medium", "high", "xhigh"] },
	"gemini-4-carbon": { name: "Gemini 4 Carbon", thinking: ["low", "medium", "high"] },
	"gemini-helium": { name: "Gemini Helium", thinking: ["minimal", "low", "medium", "high", "xhigh"] },
	"gemini-3.5-flash-lite": { name: "Gemini 3.5 Flash-Lite", thinking: ["minimal", "low", "medium", "high"] },
};

export const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_TO_THINKING = { none: "off", off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max", ultra: "max" };

/** 把调用方的 reasoning effort 换成 pi 的思考等级：取不超过它的最高可用档，都不行则取最低可用档。 */
export function effortToThinking(effort, available) {
	const wanted = EFFORT_TO_THINKING[String(effort ?? "").toLowerCase()];
	if (!wanted || !Array.isArray(available) || available.length === 0) return undefined;
	if (available.includes(wanted)) return wanted;
	const rank = THINKING_ORDER.indexOf(wanted);
	const byRank = (a, b) => THINKING_ORDER.indexOf(a) - THINKING_ORDER.indexOf(b);
	const lower = available.filter((level) => THINKING_ORDER.indexOf(level) <= rank).sort(byRank);
	return lower.at(-1) ?? [...available].sort(byRank)[0];
}

function stripBom(text) {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 与 @earendil-works/pi-ai 的 getSupportedThinkingLevels 对齐，从模型定义推导出可用思考档位。 */
function supportedThinkingLevels(raw) {
	if (raw.reasoning === false) return [];
	if (raw.thinkingLevelMap && typeof raw.thinkingLevelMap === "object") {
		return THINKING_ORDER.filter((level) => {
			const mapped = raw.thinkingLevelMap[level];
			if (mapped === null) return false;
			if (level === "xhigh" || level === "max") return mapped !== undefined;
			return true;
		});
	}
	if (Array.isArray(raw.thinking)) {
		return raw.thinking.filter((level) => THINKING_ORDER.includes(level));
	}
	return ["minimal", "low", "medium", "high"];
}

/** 把 Pi 的一条模型记录整理成插件内部结构；非 chat 或其他提供方的条目返回 null。 */
export function normalizePiModel(raw) {
	if (!raw || typeof raw !== "object") return null;
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	if (!id) return null;
	if (raw.provider !== undefined && raw.provider !== PROVIDER) return null;
	if (raw.type !== undefined && raw.type !== "chat") return null;
	const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
	const reasoning = raw.reasoning !== false;
	const thinking = supportedThinkingLevels(raw);
	const context = Number.isFinite(raw.contextWindow) && raw.contextWindow > 0 ? raw.contextWindow : LIMITS.context;
	const output = Number.isFinite(raw.maxTokens) && raw.maxTokens > 0 ? raw.maxTokens : LIMITS.output;
	const input = Array.isArray(raw.input) ? raw.input.filter((item) => typeof item === "string" && item.trim()) : [];
	return {
		id,
		entry: {
			name,
			thinking,
			reasoning,
			context,
			output,
			input: input.length > 0 ? input : ["text", "image"],
		},
	};
}

function readJsonFile(filePath) {
	try {
		return JSON.parse(stripBom(fs.readFileSync(filePath, "utf8")));
	}
	catch {
		return null;
	}
}

/** 从 pi CLI 路径向上查找相邻或嵌套的 @earendil-works/pi-ai 数据目录（兼容 Node 与 Bun，不受 exports 限制）。 */
function findPiAiDataDir(cliPath) {
	if (!cliPath) return null;
	let current;
	try {
		current = path.dirname(fs.realpathSync(cliPath));
	}
	catch {
		current = path.dirname(path.resolve(cliPath));
	}
	for (let depth = 0; depth < 12; depth++) {
		const candidate = path.join(current, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data");
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		}
		catch {}
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

/** 从已安装的 @earendil-works/pi-ai 包读取内置的 google-ai-ultra 基线目录及生成时间。 */
function readBuiltinCatalog(cliPath) {
	const dataDir = findPiAiDataDir(cliPath);
	if (!dataDir) return null;
	const rawData = readJsonFile(path.join(dataDir, `${PROVIDER}.json`));
	if (!rawData || typeof rawData !== "object") return null;
	const models = new Map();
	for (const group of Object.values(rawData)) {
		if (!group || typeof group !== "object") continue;
		for (const item of Object.values(group)) {
			const parsed = normalizePiModel(item);
			if (parsed) models.set(parsed.id, parsed.entry);
		}
	}
	if (models.size === 0) return null;
	const manifest = readJsonFile(path.join(dataDir, ".manifest.json"));
	const generatedAt = typeof manifest?.generatedAt === "string" ? Date.parse(manifest.generatedAt) : NaN;
	return { models: Object.fromEntries(models), generatedAt: Number.isNaN(generatedAt) ? undefined : generatedAt };
}

/** 从 <piDir>/models-store.json 读取 Pi 动态缓存的 google-ai-ultra 模型表。 */
function readModelsStore(storePath) {
	const data = readJsonFile(storePath);
	const section = data?.[PROVIDER];
	if (!section || typeof section !== "object" || !Array.isArray(section.models)) return null;
	const models = new Map();
	for (const item of section.models) {
		const parsed = normalizePiModel(item);
		if (parsed) models.set(parsed.id, parsed.entry);
	}
	if (models.size === 0) return null;
	const lastModified = typeof section.lastModified === "number" && Number.isFinite(section.lastModified) ? section.lastModified : undefined;
	return { models: Object.fromEntries(models), lastModified };
}

/** 读取本机 Pi 的 Google AI Ultra 模型目录（与 Pi 自身合并规则一致）；都读不到时回退到静态默认表。 */
export function loadPiModels({ piDir, cliPath, fallback = MODELS } = {}) {
	const builtin = readBuiltinCatalog(cliPath);
	const storePath = piDir ? path.join(piDir, "models-store.json") : null;
	const stored = storePath ? readModelsStore(storePath) : null;
	const storeNewer =
		stored !== null &&
		(builtin?.generatedAt === undefined || (stored.lastModified !== undefined && stored.lastModified > builtin.generatedAt));

	if (builtin) {
		return storeNewer ? { ...builtin.models, ...stored.models } : { ...builtin.models };
	}
	if (stored) {
		return { ...stored.models };
	}
	return { ...fallback };
}

/** 带文件状态缓存的动态模型目录：models-store.json 变更时自动重载，无需重启插件。 */
export function createModelCatalog({ piDir, resolveCliPath = () => undefined, fallback = MODELS } = {}) {
	let cachedKey = null;
	let cachedModels = null;

	function statKey(filePath) {
		if (!filePath) return "none";
		try {
			const stat = fs.statSync(filePath);
			return `${stat.mtimeMs}:${stat.size}`;
		}
		catch {
			return "missing";
		}
	}

	return {
		get() {
			const storePath = piDir ? path.join(piDir, "models-store.json") : null;
			const cliPath = resolveCliPath() ?? "";
			const key = `${cliPath}\0${statKey(storePath)}`;
			if (cachedModels && key === cachedKey) return cachedModels;
			cachedModels = loadPiModels({ piDir, cliPath: cliPath || undefined, fallback });
			cachedKey = key;
			return cachedModels;
		},
	};
}

/** magpie 的 config / provider.models 钩子里声明的模型表（OpenCode 的 Model 形状）。 */
export function magpieModels(models = MODELS) {
	return Object.fromEntries(
		Object.entries(models).map(([id, model]) => [
			id,
			{
				name: model.name,
				limit: { context: model.context ?? LIMITS.context, output: model.output ?? LIMITS.output },
				reasoning: model.reasoning !== false,
				tool_call: true,
				modalities: { input: model.input ?? ["text", "image"] },
				variants: Object.fromEntries((model.thinking ?? []).map((level) => [level, {}])),
			},
		]),
	);
}
