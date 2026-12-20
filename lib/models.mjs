/** Google AI Ultra 计划在 Pi 目录里的四个模型（静态目录：订阅路径没有可靠的模型列表接口）。 */
export const PROVIDER = "google-ai-ultra";
export const PROVIDER_NAME = "Google AI Ultra (via Pi)";

export const LIMITS = { context: 1048576, output: 65536 };

export const MODELS = {
	"gemini-4-hydrogen": { name: "Gemini 4 Hydrogen", thinking: ["low", "medium", "high", "xhigh"] },
	"gemini-4-neon": { name: "Gemini 4 Neon", thinking: ["low", "medium", "high", "xhigh"] },
	"gemini-4-carbon": { name: "Gemini 4 Carbon", thinking: ["low", "medium", "high"] },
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

/** magpie 的 config 钩子里声明的模型表（OpenCode 的 Model 形状）。 */
export function magpieModels() {
	return Object.fromEntries(
		Object.entries(MODELS).map(([id, model]) => [
			id,
			{
				name: model.name,
				limit: { context: LIMITS.context, output: LIMITS.output },
				reasoning: true,
				tool_call: true,
				modalities: { input: ["text", "image"] },
				variants: Object.fromEntries(model.thinking.map((level) => [level, {}])),
			},
		]),
	);
}
