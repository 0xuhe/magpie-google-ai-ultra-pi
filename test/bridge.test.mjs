import assert from "node:assert/strict";
import test from "node:test";
import { Bridge } from "../lib/bridge.mjs";
import { RelayServer } from "../lib/relay-server.mjs";
import { MODEL, TOOLS, fakeSpawner, readSse } from "./helpers.mjs";

const quiet = () => {};
const FAST = { reapIntervalMs: 5, settleWaitMs: 2000 };

async function setup(t, scripts, limits = {}) {
	const relay = new RelayServer();
	const { spawn, spawned } = fakeSpawner(relay, scripts);
	const bridge = new Bridge({ relay, spawn, launch: () => ({}), limits: { ...FAST, ...limits }, log: quiet });
	t.after(async (t) => {
		await bridge.close();
		await relay.close();
	});
	return { relay, bridge, spawned };
}

const ask = async (bridge, body, options) => {
	const response = await bridge.handle(body, options);
	return { status: response.status, headers: Object.fromEntries(response.headers), text: await response.text() };
};

test("工具调用往返续在同一会话：流式 tool_calls → 工具结果 → 最终答复", async (t) => {
	const relay = new RelayServer();
	const { spawn, spawned } = fakeSpawner(relay, (index, rpc, session) => [
		(pi) => {
			pi.runStart();
			pi.assistant({ text: "Let me |check.", toolCalls: [{ id: "pi_1", name: "get_time", arguments: { tz: "UTC" } }] });
			pi.executeTools(relay.url, session.id, [{ id: "pi_1", name: "get_time", arguments: { tz: "UTC" } }]).then((results) => {
				assert.deepEqual(
					results.map((item) => item.status),
					[200],
				);
				pi.emitEvent({ type: "turn_start" });
				pi.assistant({ text: "It is 12:|00." });
			});
		},
		(pi) => {
			pi.runStart();
			pi.assistant({ text: "You're welcome." });
		},
	]);
	const bridge = new Bridge({ relay, spawn, launch: () => ({}), limits: FAST, log: quiet });
	t.after(async (t) => {
		await bridge.close();
		await relay.close();
	});
	const messages = [{ role: "system", content: "Be terse." }, { role: "user", content: "time in UTC?" }];

	const first = await bridge.handle({ model: MODEL, messages, tools: TOOLS, stream: true, reasoning_effort: "low" }, {});
	assert.equal(first.status, 200);
	assert.match(first.headers.get("content-type"), /text\/event-stream/);
	const frames = await readSse(first);
	assert.deepEqual(frames[0].choices[0].delta, { role: "assistant", content: "" });
	assert.deepEqual(
		frames.filter((frame) => frame.choices?.[0]?.delta?.content).map((frame) => frame.choices[0].delta.content),
		["Let me ", "check."],
	);
	const call = frames.find((frame) => frame.choices?.[0]?.delta?.tool_calls).choices[0].delta.tool_calls[0];
	assert.equal(call.id, "pi_1");
	assert.equal(call.type, "function");
	assert.deepEqual(call.function, { name: "get_time", arguments: JSON.stringify({ tz: "UTC" }) });
	assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls");
	assert.equal(frames.at(-1).usage.prompt_tokens, 10);
	assert.equal(spawned.length, 1);

	const withCall = [...messages, { role: "assistant", content: "Let me check.", tool_calls: [{ id: "pi_1", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } }] }];
	const second = await ask(bridge, { model: MODEL, messages: [...withCall, { role: "tool", tool_call_id: "pi_1", content: "12:00" }], tools: TOOLS, stream: false });
	assert.equal(second.status, 200);
	const body = JSON.parse(second.text);
	assert.equal(body.object, "chat.completion");
	assert.equal(body.choices[0].message.content, "It is 12:00.");
	assert.equal(body.choices[0].finish_reason, "stop");
	assert.equal(spawned.length, 1);
	const rpc = spawned[0].rpc;
	assert.ok(rpc.commands.some((command) => command.type === "set_thinking_level" && command.level === "low"));
	assert.equal(rpc.commands.filter((command) => command.type === "prompt").length, 1, "续写不再发 prompt");

	const third = await ask(bridge, { model: MODEL, messages: [...withCall, { role: "tool", tool_call_id: "pi_1", content: "12:00" }, { role: "assistant", content: "It is 12:00." }, { role: "user", content: "thanks" }], tools: TOOLS, stream: false });
	assert.equal(JSON.parse(third.text).choices[0].message.content, "You're welcome.");
	assert.equal(spawned.length, 1, "新一轮提问仍续在同一会话");
	assert.equal(rpc.commands.filter((command) => command.type === "prompt").length, 2);
	assert.equal(bridge.stats.requests, 3);
	await bridge.close();
	assert.equal(spawned[0].session.stopped, true);
});

test("没有历史的新会话：user 消息原样发送；带历史的会话把历史渲染成文字", async (t) => {
	const { bridge, spawned } = await setup(t, (index) => [
		(pi) => {
			pi.runStart();
			pi.assistant({ text: "ok" });
		},
	]);
	const first = await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "hello" }], stream: false });
	assert.equal(JSON.parse(first.text).choices[0].message.content, "ok");
	assert.equal(spawned[0].rpc.commands.find((command) => command.type === "prompt").message, "hello");

	const history = [
		{ role: "user", content: "what is 2+2?" },
		{ role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } }] },
		{ role: "tool", tool_call_id: "call_a", content: "4" },
		{ role: "assistant", content: "It is 4." },
		{ role: "user", content: "and 3+3?" },
	];
	const second = await ask(bridge, { model: MODEL, messages: [{ role: "system", content: "sys" }, ...history], stream: false });
	assert.equal(second.status, 200);
	assert.equal(spawned.length, 2);
	const prompt = spawned[1].rpc.commands.find((command) => command.type === "prompt").message;
	assert.ok(prompt.startsWith("[Earlier conversation, for context]\n[user]\nwhat is 2+2?"), prompt);
	assert.ok(prompt.includes('[tool call calc id=call_a]\n{"expr":"2+2"}'), prompt);
	assert.ok(prompt.includes("[tool result id=call_a]\n4"), prompt);
	assert.ok(prompt.endsWith("[End of earlier conversation]\n\nand 3+3?"), prompt);
	await bridge.close();
});

test("会话的取舍：改写过的 user 消息、对不上的 assistant 工具调用、超出的工具都另起会话", async (t) => {
	const { bridge, spawned } = await setup(t, (index) => [
		(pi) => {
			pi.runStart();
			pi.assistant({ text: `answer ${index}` });
		},
	]);
	const first = [{ role: "user", content: "first" }];
	await ask(bridge, { model: MODEL, messages: first, stream: false });
	await ask(bridge, { model: MODEL, messages: [...first, { role: "user", content: "second" }], stream: false });
	assert.equal(spawned.length, 1);
	assert.equal(spawned[0].rpc.commands.filter((command) => command.type === "prompt").length, 2);

	// 已喂过的 user 消息被改了：已喂历史不再是调用方历史的开头。
	const edited = await ask(bridge, { model: MODEL, messages: [...first, { role: "user", content: "second (edited)" }], stream: false });
	assert.equal(JSON.parse(edited.text).choices[0].message.content, "answer 1");
	assert.equal(spawned.length, 2);

	// 别家写的纯文本 assistant 消息顶替了本会话的答复位置：assistant 只比工具调用，分不出来，于是续写。
	await ask(bridge, { model: MODEL, messages: [...first, { role: "user", content: "second (edited)" }, { role: "assistant", content: "from elsewhere" }, { role: "user", content: "third" }], stream: false });
	assert.equal(spawned.length, 2);
	assert.equal(spawned[1].rpc.commands.filter((command) => command.type === "prompt").length, 2);

	// assistant 带着本会话没发过的工具调用：另起会话。
	await ask(bridge, { model: MODEL, messages: [...first, { role: "assistant", content: "", tool_calls: [{ id: "x", type: "function", function: { name: "calc", arguments: "{}" } }] }, { role: "user", content: "third" }], stream: false });
	assert.equal(spawned.length, 3);

	// 请求的工具超出会话已注册的范围：另起会话。
	await ask(bridge, { model: MODEL, messages: first, tools: [...TOOLS, { type: "function", function: { name: "other", parameters: { type: "object" } } }], stream: false });
	assert.equal(spawned.length, 4);
	// 请求的工具是会话工具的子集：续写。
	const before = spawned[3].rpc.commands.filter((command) => command.type === "prompt").length;
	await ask(bridge, { model: MODEL, messages: [...first, { role: "user", content: "more" }], tools: [TOOLS[0]], stream: false });
	assert.equal(spawned.length, 4);
	assert.equal(spawned[3].rpc.commands.filter((command) => command.type === "prompt").length, before + 1);
});

test("工具结果和新的 user 消息一起到：先 steer，再交还结果，不再发 prompt", async (t) => {
	const relay = new RelayServer();
	const { spawn, spawned } = fakeSpawner(relay, (index, rpc, session) => [
		(pi) => {
			pi.runStart();
			pi.assistant({ toolCalls: [{ id: "pi_1", name: "get_time", arguments: { tz: "UTC" } }] });
			pi.executeTools(relay.url, session.id, [{ id: "pi_1", name: "get_time", arguments: { tz: "UTC" } }]).then(() => {
				pi.emitEvent({ type: "turn_start" });
				pi.assistant({ text: "steered answer" });
			});
		},
	]);
	const bridge = new Bridge({ relay, spawn, launch: () => ({}), limits: FAST, log: quiet });
	t.after(async (t) => {
		await bridge.close();
		await relay.close();
	});
	const first = await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "go" }], tools: TOOLS, stream: false });
	assert.equal(JSON.parse(first.text).choices[0].finish_reason, "tool_calls");
	const second = await ask(bridge, {
		model: MODEL,
		messages: [{ role: "user", content: "go" }, { role: "assistant", content: "", tool_calls: [{ id: "pi_1", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } }] }, { role: "tool", tool_call_id: "pi_1", content: "12:00" }, { role: "user", content: "also tell me the date" }],
		tools: TOOLS,
		stream: false,
	});
	assert.equal(JSON.parse(second.text).choices[0].message.content, "steered answer");
	const types = spawned[0].rpc.commands.map((command) => command.type);
	assert.equal(types.includes("steer"), true);
	assert.equal(types.filter((type) => type === "prompt").length, 1);
	await bridge.close();
});

test("并行工具调用：一次回复两个 tool_calls，两份结果都送达", async (t) => {
	const relay = new RelayServer();
	const calls = [
		{ id: "pi_a", name: "get_time", arguments: { tz: "UTC" } },
		{ id: "pi_b", name: "get_time", arguments: { tz: "Asia/Shanghai" } },
	];
	const { spawn, spawned } = fakeSpawner(relay, (index, rpc, session) => [
		(pi) => {
			pi.runStart();
			pi.assistant({ toolCalls: calls });
			pi.executeTools(relay.url, session.id, calls).then((results) => {
				assert.deepEqual(
					results.map((item) => item.body.content[0].text),
					["a", "b"],
				);
				pi.emitEvent({ type: "turn_start" });
				pi.assistant({ text: "both" });
			});
		},
	]);
	const bridge = new Bridge({ relay, spawn, launch: () => ({}), limits: FAST, log: quiet });
	t.after(async (t) => {
		await bridge.close();
		await relay.close();
	});
	const first = await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "two zones" }], tools: TOOLS, stream: true });
	const frames = await readSse(new Response(first.text));
	const toolCalls = frames.flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? []);
	assert.deepEqual(
		toolCalls.map((call) => [call.id, call.function.arguments]),
		[
			["pi_a", '{"tz":"UTC"}'],
			["pi_b", '{"tz":"Asia/Shanghai"}'],
		],
	);
	const messages = [{ role: "user", content: "two zones" }, { role: "assistant", content: "", tool_calls: toolCalls.map((call) => ({ id: call.id, type: "function", function: call.function })) }];
	const second = await ask(bridge, { model: MODEL, messages: [...messages, { role: "tool", tool_call_id: "pi_a", content: "a" }, { role: "tool", tool_call_id: "pi_b", content: "b" }], tools: TOOLS, stream: false });
	assert.equal(JSON.parse(second.text).choices[0].message.content, "both");
	await bridge.close();
});

test("模型失败：401 → 网关 401 并标记需要重新登录；429 带 Retry-After；额度/资格 → 402；未知 → 502", async (t) => {
	const errors = [
		["401 Token has been expired or revoked. Run /login to sign in again.", 401],
		["429 Resource exhausted. Please retry in 30s.", 429],
		["403 Your Google account does not have an eligible Google AI Ultra plan. Upgrade at https://ai.dev/ultra, or use a Gemini API key.", 402],
		["boom", 502],
	];
	const { bridge, spawned } = await setup(t, (index) => [
		(pi) => {
			pi.runStart();
			pi.assistant({ text: errors[index][0], stopReason: "error" });
			pi.emitEvent({ type: "agent_end", messages: [], willRetry: false });
			pi.emitEvent({ type: "auto_retry_end", success: false, attempt: 1, finalError: errors[index][0] });
		},
	]);
	const results = [];
	for (const [, expected] of errors) {
		const result = await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "hi" }], stream: false });
		assert.equal(result.status, expected, result.text);
		results.push(result);
	}
	assert.equal(results[0].headers["x-magpie-sign-in"], "expired");
	assert.equal(JSON.parse(results[0].text).error.type, "authentication_error");
	assert.equal(results[1].headers["retry-after"], "30");
	// 失败的回复不进已喂历史：同样的请求重试时另起会话，而不是被当成「没有新内容」。
	assert.equal(spawned.length, errors.length);
	assert.ok(spawned.every(({ session }) => session.fed.every((message) => message.role !== "assistant")));
	await bridge.close();
});

test("pi 重试：调用方还没收到内容时采用重试后的答复；已开流则叫停 pi 并回带内 error", async (t) => {
	const first = await setup(t, () => [
		(pi) => {
			pi.runStart();
			pi.assistant({ text: "429 slow down. Please retry in 5s.", stopReason: "error" });
			pi.emitEvent({ type: "agent_end", messages: [], willRetry: false });
			pi.emitEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "429" });
			setTimeout(() => {
				pi.emitEvent({ type: "auto_retry_end", success: true, attempt: 1 });
				pi.emitEvent({ type: "turn_start" });
				pi.assistant({ text: "recovered| answer" });
			}, 20);
		},
	]);
	const response = await ask(first.bridge, { model: MODEL, messages: [{ role: "user", content: "hi" }], stream: true });
	assert.ok(!response.text.includes("429 slow down"), "半截的失败内容不能流给调用方");
	assert.ok(!response.text.includes('"error"'), "重试成功就不该有 error 帧");
	assert.ok(response.text.includes('"recovered"'));
	await first.bridge.close();

	const second = await setup(t, () => [
		(pi) => {
			pi.runStart();
			pi.assistant({ text: "partial", stopReason: "error", partial: true });
			pi.emitEvent({ type: "agent_end", messages: [], willRetry: false });
			pi.emitEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "529" });
		},
	]);
	const opened = await ask(second.bridge, { model: MODEL, messages: [{ role: "user", content: "hi" }], stream: true });
	const frames = await readSse(new Response(opened.text));
	assert.ok(frames.some((frame) => frame.error), "已开流后失败用带内 error 帧");
	assert.ok(second.spawned[0].rpc.abortCount >= 1, "pi 被叫停");
	await second.bridge.close();
});

test("pi 没登录（No API key found）：401 并提示 pi auth login", async (t) => {
	const { bridge } = await setup(t, () => [new Error("No API key found for google-ai-ultra.\n\nUse /login to log into a provider via OAuth or API key.")]);
	const response = await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "hi" }], stream: false });
	assert.equal(response.status, 401);
	assert.equal(response.headers["x-magpie-sign-in"], "expired");
	assert.match(JSON.parse(response.text).error.message, /pi auth login google-ai-ultra/);
	await bridge.close();
});

test("首包前调用方放弃：返回 499，通知 pi abort，会话等 pi 收尾后再接新请求", async (t) => {
	const started = Promise.withResolvers();
	const { bridge, spawned } = await setup(t, (index) => [
		(pi) => {
			pi.runStart();
			if (index === 0) {
				pi.emitEvent({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } });
				started.resolve();
				return;
			}
			pi.assistant({ text: "default answer" });
		},
	]);
	const controller = new AbortController();
	const pending = bridge.handle({ model: MODEL, messages: [{ role: "user", content: "hi" }], stream: true }, { signal: controller.signal });
	await started.promise;
	controller.abort();
	assert.equal((await pending).status, 499);
	assert.equal(spawned[0].rpc.abortCount, 1);
	// pi 还没收尾：会话保持忙，新请求另起会话而不是撞上正在跑的 pi。
	const followUp = await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "hi" }, { role: "user", content: "again" }], stream: false });
	assert.equal(JSON.parse(followUp.text).choices[0].message.content, "default answer");
	assert.equal(spawned.length, 2);
	// pi 收尾后原会话重新可用。
	spawned[0].rpc.runSettled();
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(spawned[0].session.busy, false);
	await bridge.close();
});

test("未知模型 404、空消息 400、坏 JSON 400；空闲会话被回收", async (t) => {
	const { bridge, spawned } = await setup(
		t,
		() => [
			(pi) => {
				pi.runStart();
				pi.assistant({ text: "ok" });
			},
		],
		{ idleMs: 5 },
	);
	assert.equal((await ask(bridge, { model: "google-ai-ultra/nope", messages: [{ role: "user", content: "x" }] })).status, 404);
	assert.equal((await ask(bridge, { model: MODEL, messages: [] })).status, 400);
	assert.equal((await ask(bridge, "{not json")).status, 400);
	await ask(bridge, { model: MODEL, messages: [{ role: "user", content: "x" }], stream: false });
	assert.equal(spawned.length, 1);
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(spawned[0].session.stopped, true, "空闲超过 idleMs 的会话被关闭");
});
