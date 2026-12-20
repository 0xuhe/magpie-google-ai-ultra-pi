/**
 * Chat Completions（magpie 对 @ai-sdk/openai-compatible 提供方的翻译结果）的归一化、历史渲染与 SSE 编码。
 */
import { createHash } from "node:crypto";
import { PROVIDER } from "./models.mjs";

export function readContent(content) {
	if (typeof content === "string") return { text: content, images: [] };
	const text = [];
	const images = [];
	for (const part of Array.isArray(content) ? content : []) {
		if (!part || typeof part !== "object") continue;
		if (part.type === "text" && typeof part.text === "string") text.push(part.text);
		else if (part.type === "image_url") {
			const url = part.image_url?.url;
			const match = typeof url === "string" ? /^data:([^;,]+);base64,([\s\S]*)$/.exec(url) : null;
			if (match) images.push({ mimeType: match[1], data: match[2] });
		}
	}
	return { text: text.join("\n"), images };
}

function parseArguments(value) {
	if (typeof value === "string") {
		try {
			return JSON.parse(value);
		}
		catch {
			return { __raw: value };
		}
	}
	return value ?? {};
}

const firstString = (...values) => values.find((value) => typeof value === "string" && value.trim())?.trim();

/** 把请求体整理成桥接内部使用的形状。 */
export function normalizeRequest(body) {
	const model = String(body?.model ?? "").trim();
	const modelId = model.startsWith(`${PROVIDER}/`) ? model.slice(PROVIDER.length + 1) : model;
	const system = [];
	const messages = [];
	for (const raw of Array.isArray(body?.messages) ? body.messages : []) {
		const role = raw?.role;
		if (role === "system" || role === "developer") {
			const { text } = readContent(raw.content);
			if (text) system.push(text);
		}
		else if (role === "user") {
			const { text, images } = readContent(raw.content);
			messages.push({ role: "user", text, images });
		}
		else if (role === "assistant") {
			const { text } = readContent(raw.content);
			const toolCalls = (Array.isArray(raw.tool_calls) ? raw.tool_calls : [])
				.filter((call) => call?.function?.name)
				.map((call, index) => ({ id: typeof call.id === "string" && call.id ? call.id : `call_${index}`, name: call.function.name, arguments: parseArguments(call.function.arguments) }));
			messages.push({ role: "assistant", text, toolCalls });
		}
		else if (role === "tool") {
			const { text, images } = readContent(raw.content);
			messages.push({ role: "tool", toolCallId: String(raw.tool_call_id ?? ""), name: typeof raw.name === "string" ? raw.name : "", text, images });
		}
	}
	const tools = [];
	const seen = new Set();
	for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
		const definition = tool?.type === "function" ? tool.function : null;
		if (!definition?.name || seen.has(definition.name)) continue;
		seen.add(definition.name);
		tools.push({
			name: definition.name,
			description: String(definition.description ?? ""),
			parameters: definition.parameters && typeof definition.parameters === "object" ? definition.parameters : { type: "object", properties: {} },
		});
	}
	const reasoning = body?.reasoning && typeof body.reasoning === "object" ? body.reasoning : {};
	const maxTokensField = ["max_tokens", "max_completion_tokens", "max_output_tokens"].find((key) => Number.isFinite(body?.[key]));
	return {
		model,
		modelId,
		scope: JSON.stringify([body?.user, body?.session_id, body?.conversation_id]),
		system: system.join("\n\n"),
		messages,
		tools,
		stream: body?.stream === true,
		effort: firstString(body?.reasoning_effort, reasoning.effort, body?.reasoning?.reasoning?.effort),
		maxTokensField,
		maxTokens: maxTokensField ? body[maxTokensField] : undefined,
		temperature: Number.isFinite(body?.temperature) ? body.temperature : undefined,
		topP: Number.isFinite(body?.top_p) ? body.top_p : undefined,
	};
}

function stable(value) {
	if (Array.isArray(value)) return value.map(stable);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
	}
	return value;
}

/**
 * 消息的结构指纹，用来判断调用方送来的历史是否以某个会话已喂过的消息开头。
 * user 消息比全文；assistant 只比工具调用（中间件可能改写回复文本）；tool 只比 id（有的 agent 会在后续回合折叠旧的工具输出）。
 */
const fingerprints = new WeakMap();
export function fingerprint(message) {
	// 归一化后的历史在桥接内只读。比对多个候选时只需计算一次，图片按内容区分。
	const cached = fingerprints.get(message);
	if (cached) return cached;
	const hash = createHash("sha256").update(message.role);
	if (message.role === "user") hash.update(JSON.stringify(message.text ?? ""));
	if (message.role === "assistant") hash.update(JSON.stringify((message.toolCalls ?? []).map((call) => [call.id, call.name, stable(call.arguments)])));
	if (message.role === "tool") hash.update(JSON.stringify(message.toolCallId ?? ""));
	for (const image of message.images ?? []) hash.update(`\0${image.mimeType}\0`).update(image.data ?? "");
	const result = hash.digest("hex");
	fingerprints.set(message, result);
	return result;
}

/** 已喂消息去掉结尾的 assistant 消息：调用方被打断的那次回复可能没有进入它的历史。 */
export function fedBase(fed) {
	let end = fed.length;
	while (end > 0 && fed[end - 1].role === "assistant") end--;
	return end;
}

/** 与会话历史一致的连续消息数。只计算到已喂给 Pi 的基底末尾。 */
export function matchedPrefix(incoming, fed, baseLength) {
	const end = Math.min(baseLength, incoming.length, fed.length);
	let index = 0;
	while (index < end && fingerprint(incoming[index]) === fingerprint(fed[index])) index++;
	return index;
}

export function startsWith(incoming, fed, baseLength) {
	return matchedPrefix(incoming, fed, baseLength) === baseLength;
}

/** 仅在指纹不同时调用。输出固定分类，不记录原值、指纹或工具名。 */
export function historyDifference(expected, incoming) {
	if (!incoming) return "shorter";
	if (!expected || expected.role !== incoming.role) return "role";
	if (expected.role === "user") return expected.text !== incoming.text ? "user_text" : "image";
	if (expected.role === "tool") return expected.toolCallId !== incoming.toolCallId ? "tool_id" : "image";
	const before = expected.toolCalls ?? [];
	const after = incoming.toolCalls ?? [];
	if (before.length !== after.length) return "call_count";
	if (before.some((call, i) => call.id !== after[i].id)) return "call_id";
	if (before.some((call, i) => call.name !== after[i].name)) return "call_name";
	return "call_arguments";
}

function renderMessage(message) {
	if (message.role === "user") {
		const note = message.images?.length ? `\n[${message.images.length} 张图片未随历史转发]` : "";
		return `[user]\n${message.text}${note}`;
	}
	if (message.role === "assistant") {
		const calls = (message.toolCalls ?? []).map((call) => `\n[tool call ${call.name} id=${call.id}]\n${JSON.stringify(call.arguments)}`).join("");
		const text = message.text.trim() ? message.text : "";
		return text || calls ? `[assistant]\n${text}${calls}` : "";
	}
	if (message.role === "tool") {
		const images = message.images?.length ? `\n[${message.images.length} 张图片未随历史转发]` : "";
		return `[tool result${message.name ? ` of ${message.name}` : ""} id=${message.toolCallId}]\n${message.text}${images}`;
	}
	return "";
}

/**
 * 新会话的第一条提示词：把调用方带来的历史渲染成文字记录，最后一条 user 消息原样放在末尾；
 * 历史停在工具结果或 assistant 消息上时，请模型接着往下回复。
 */
export function buildBootstrapPrompt(messages) {
	const last = messages.at(-1);
	const cut = last?.role === "user" ? messages.length - 1 : messages.length;
	const history = messages.slice(0, cut).map(renderMessage).filter(Boolean);
	let prompt = history.length ? `[Earlier conversation, for context]\n${history.join("\n\n")}\n[End of earlier conversation]\n\n` : "";
	if (cut < messages.length) prompt += last.text;
	else prompt += "[The conversation was interrupted. Continue as the assistant: give your next reply to the last message or tool result above.]";
	return prompt;
}

export function toChatUsage(usage) {
	if (!usage || typeof usage !== "object") return undefined;
	const cached = usage.cacheRead ?? 0;
	const reasoning = usage.reasoning ?? 0;
	const prompt = (usage.input ?? 0) + cached;
	const completion = usage.output ?? 0;
	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: usage.totalTokens ?? prompt + completion,
		prompt_tokens_details: { cached_tokens: cached },
		completion_tokens_details: { reasoning_tokens: reasoning },
	};
}

const sseFrame = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

/** 把一次回复编码成 OpenAI Chat Completions 的流式或非流式响应。 */
export class ChatWriter {
	#model;
	#stream;
	#emitReasoning;
	#id;
	#created;
	#controller = null;
	#onCancel;
	#text = "";
	#reasoning = "";
	#toolCalls = [];
	#headers = { "cache-control": "no-cache" };
	/** 流式响应的 Response，由 open() 创建；非流式为 null。 */
	response = null;

	constructor({ model, stream, emitReasoning = true, onCancel }) {
		this.#onCancel = onCancel;
		this.#model = model;
		this.#stream = stream;
		this.#emitReasoning = emitReasoning;
		this.#id = `chatcmpl-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
		this.#created = Math.floor(Date.now() / 1000);
	}

	#chunk(delta, finish = null, usage) {
		return { id: this.#id, object: "chat.completion.chunk", created: this.#created, model: this.#model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) };
	}

	#push(payload) {
		if (!this.#controller) return;
		this.#controller.enqueue(new TextEncoder().encode(sseFrame(payload)));
	}

	#encodeError(error) {
		return new TextEncoder().encode(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
	}

	/** 开始流式响应：先推一个带 role 的空 delta。 */
	open() {
		if (!this.#stream || this.response) return;
		const stream = new ReadableStream({
			start: (controller) => {
				this.#controller = controller;
			},
			cancel: () => {
				this.#controller = null;
				this.#onCancel?.();
			},
		});
		this.#headers = { ...this.#headers, "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" };
		this.response = new Response(stream, { status: 200, headers: this.#headers });
		this.#push(this.#chunk({ role: "assistant", content: "" }));
		// 短预算可能先收到推理或空白。确认有可用回复后才提交 HTTP 200。
		if (this.#emitReasoning && this.#reasoning) this.#push(this.#chunk({ reasoning_content: this.#reasoning }));
		if (this.#text) this.#push(this.#chunk({ content: this.#text }));
	}

	/** 流式响应是否已经打开（内容已开始交给调用方，之后出错只能走带内 error 帧）。 */
	get opened() {
		return this.response !== null;
	}

	reasoning(delta) {
		if (!delta) return;
		this.#reasoning += delta;
		if (this.#stream && this.#emitReasoning) this.#push(this.#chunk({ reasoning_content: delta }));
	}

	text(delta) {
		if (!delta) return;
		this.#text += delta;
		if (this.#stream) this.#push(this.#chunk({ content: delta }));
	}

	toolCall(index, { id, name, arguments: args }) {
		this.#toolCalls[index] = { id, type: "function", function: { name, arguments: args } };
		if (this.#stream) this.#push(this.#chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] }));
	}

	/** SSE 注释行：pi 自己重试时给调用方保活。 */
	keepalive(comment) {
		if (this.#controller) this.#controller.enqueue(new TextEncoder().encode(`: ${comment}\n\n`));
	}

	/** pi 的一次尝试失败且会重试：丢掉已经攒下的半截内容（调用方还没看到）。 */
	reset() {
		if (this.opened) return;
		this.#text = "";
		this.#reasoning = "";
	}

	/** 非流式时用 pi 的最终消息覆盖增量攒下的内容。 */
	setContent(text, reasoning) {
		if (!this.opened) {
			this.#text = text;
			this.#reasoning = reasoning;
		}
	}

	/** 结束回复，返回交给网关的 Response。 */
	finish({ reason = "stop", usage } = {}) {
		if (this.#stream) {
			this.#push(this.#chunk({}, reason, usage));
			if (this.#controller) {
				this.#controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
				this.#controller.close();
				this.#controller = null;
			}
			return this.response ?? new Response(null, { status: 500 });
		}
		const message = { role: "assistant", content: this.#text };
		if (this.#emitReasoning && this.#reasoning) message.reasoning_content = this.#reasoning;
		if (this.#toolCalls.length > 0) message.tool_calls = this.#toolCalls;
		const body = { id: this.#id, object: "chat.completion", created: this.#created, model: this.#model, choices: [{ index: 0, message, finish_reason: reason }], ...(usage ? { usage } : {}) };
		return new Response(JSON.stringify(body), { status: 200, headers: { ...this.#headers, "content-type": "application/json" } });
	}

	/** 流式响应中途失败：推一个 error 帧后结束。 */
	streamError(error) {
		if (this.#controller) {
			this.#controller.enqueue(this.#encodeError(error));
			this.#controller.close();
			this.#controller = null;
		}
		return this.response;
	}
}
