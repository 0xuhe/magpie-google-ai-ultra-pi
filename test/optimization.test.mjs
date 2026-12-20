import test from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../lib/bridge.mjs";
import { RelayServer } from "../lib/relay-server.mjs";
import { fakeSpawner, MODEL, TOOLS, readSse } from "./helpers.mjs";

const user = (content) => ({ role: "user", content });
const answer = (content) => ({ role: "assistant", content });
const body = (...messages) => ({ model: MODEL, messages });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, { scripts, delay, limits, ...options } = {}) {
	const relay = new RelayServer();
	const { spawn, spawned } = fakeSpawner(relay, scripts);
	const records = [];
	const bridge = new Bridge({
		...options, relay, limits: { stallMs: 1500, ...limits },
		metrics: (record) => records.push(record),
		async spawn(session) {
			await spawn(session);
			session.defaultThinking = session.thinking = "high";
			await delay?.(session);
		},
	});
	t.after(async () => { await bridge.close(); await relay.close(); });
	return { bridge, spawned, records };
}

test("新进程完成初始化前，另一个独立请求不能选中它", async (t) => {
	const gate = Promise.withResolvers();
	const firstSpawn = Promise.withResolvers();
	const { bridge, spawned } = fixture(t, { delay: () => { firstSpawn.resolve(); return gate.promise; } });
	const first = bridge.handle(body(user("a")));
	await firstSpawn.promise;
	const second = bridge.handle(body(user("b")));
	await tick();
	gate.resolve();
	assert.deepEqual((await Promise.all([first, second])).map((r) => r.status), [200, 200]);
	assert.deepEqual(spawned.map(({ rpc }) => rpc.commands.filter((c) => c.type === "prompt").map((c) => c.message)), [["a"], ["b"]]);
});

test("同一轮两个并发续写只允许一个占用原会话", async (t) => {
	const { bridge, spawned } = fixture(t);
	await bridge.handle(body(user("q")));
	const fork = (text) => bridge.handle(body(user("q"), answer("default answer"), user(text)));
	const results = await Promise.all([fork("one"), fork("two")]);
	assert.deepEqual(results.map((r) => r.status), [200, 200]);
	assert.equal(spawned.length, 2);
	assert.equal(spawned[0].rpc.commands.filter((c) => c.type === "prompt").length, 2);
});

test("并发冷启动共享一个回环端口，硬上限拒绝新请求且不杀在途进程", async (t) => {
	const { bridge, spawned } = fixture(t, { limits: { maxSessions: 2, hardMaxSessions: 2 } });
	const responses = await Promise.all([1, 2, 3].map((n) => bridge.handle(body(user(String(n))))));
	assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 503]);
	assert.equal(spawned.length, 2);
	assert.ok(spawned.every(({ session }) => !session.stopped));
});

test("RPC 拒绝 prompt 后清退污染的进程，不能永久占满容量", async (t) => {
	const { bridge, spawned } = fixture(t, { scripts: (n) => n ? [] : [new Error("already processing")] });
	assert.ok((await bridge.handle(body(user("q")))).status >= 400);
	assert.equal(spawned[0].session.stopped, true);
	assert.equal(bridge.sessions.size, 0);
	assert.equal((await bridge.handle(body(user("q")))).status, 200);
});

test("工具结果按调用 ID 找到早先会话，即使最近还有同前缀会话", async (t) => {
	const { bridge, spawned } = fixture(t, { scripts: (index) => [(pi) => {
		pi.runStart();
		pi.assistant({ toolCalls: [{ id: `c${index}`, name: "get_time", arguments: {} }] });
	}] });
	const initial = { ...body(user("same")), tools: TOOLS };
	const msg = (await (await bridge.handle(initial)).json()).choices[0].message;
	await bridge.handle(initial);
	spawned[1].session.lastActive++;
	spawned[0].session.slots.get("c0").promise.then(() => spawned[0].rpc.assistant({ text: "matched" }));
	const reply = await bridge.handle({ ...initial, messages: [user("same"), msg, { role: "tool", tool_call_id: "c0", content: "ok" }] });
	assert.equal((await reply.json()).choices[0].message.content, "matched");
	assert.equal(spawned.length, 2);
});

test("短预算只降低默认档，显式档优先，无上限恢复初始档，重试保留预算", async (t) => {
	const { bridge, spawned } = fixture(t);
	const q = [user("q")];
	await bridge.handle({ ...body(...q), max_tokens: 2048 });
	const { session, rpc } = spawned[0];
	const handlers = session.relayHandlers();
	assert.equal(handlers.getParams().max_output_tokens, 2048);
	assert.equal(handlers.getParams().max_output_tokens, 2048);
	q.push(answer("default answer"), user("next"));
	await bridge.handle({ ...body(...q), max_completion_tokens: 512, reasoning_effort: "medium" });
	q.push(answer("default answer"), user("last"));
	await bridge.handle(body(...q));
	assert.deepEqual(rpc.commands.filter((c) => c.type === "set_thinking_level").map((c) => c.level), ["minimal", "medium", "high"]);
	assert.equal(handlers.getParams().max_output_tokens, undefined);
	assert.equal(spawned.length, 1);
});

test("预算不足时不重复消费，不伪造正文，保留正常截断和统计", async (t) => {
	const { bridge, records, spawned } = fixture(t, { scripts: (i) => [(pi) => {
		pi.runStart();
		pi.assistant({ reasoning: "private", text: i ? "partial" : "", stopReason: "length" });
	}] });
	const failed = await bridge.handle({ ...body(user("sensitive")), max_tokens: 512 });
	assert.equal(failed.status, 400);
	assert.equal((await failed.json()).error.code, "output_budget_exhausted");
	assert.equal(spawned[0].rpc.commands.filter((c) => c.type === "prompt").length, 1);
	const response = await bridge.handle({ ...body(user("new")), max_tokens: 512 });
	const choice = (await response.json()).choices[0];
	assert.equal(choice.finish_reason, "length");
	assert.equal(choice.message.content, "partial");
	assert.equal(records[0].outcome, "output_budget_exhausted");
	assert.doesNotMatch(JSON.stringify(records), /private|sensitive|partial/);
});

const hydrogen = "gemini-4-hydrogen";
const shortRequest = { model: hydrogen, messages: [user("private question")], max_tokens: 1024, stream: true };

test("1024 个 token 全用于推理时返回 HTTP 400，避免被识别成流式 429", async (t) => {
	const { bridge, records, spawned } = fixture(t, { scripts: () => [(pi) => {
		pi.runStart();
		pi.assistant({ reasoning: "private reasoning", stopReason: "length", usage: { input: 43, output: 1024, reasoning: 1024 } });
	}] });
	const res = await bridge.handle(shortRequest);
	assert.equal(res.status, 400);
	const { error } = await res.json();
	assert.equal(error.type, "invalid_request_error");
	assert.equal(error.code, "output_budget_exhausted");
	assert.match(error.message, /max_tokens.*1024/);
	assert.doesNotMatch(error.message, /limit.?reached|quota|budget (exhausted|exceeded)|private/i);
	assert.equal(spawned[0].rpc.commands.filter((c) => c.type === "prompt").length, 1);
	assert.equal(bridge.stats.output, 1024);
	assert.equal(records[0].maxTokensField, "max_tokens");
	assert.equal(records[0].effectiveMaxTokens, 1024);
	assert.doesNotMatch(JSON.stringify(records), /private/);
});

test("只允许显式配置覆盖 Hydrogen 单条用户消息的 1024，保留其它请求上限", async (t) => {
	const { bridge, records, spawned } = fixture(t, { hydrogen1024Override: 4096 });
	for (const extra of [{}, { model: MODEL }, { max_tokens: 8000 }, { max_tokens: undefined }, { messages: [user("older"), answer("reply"), user("more")] }]) {
		await bridge.handle({ ...shortRequest, ...extra, stream: false });
	}
	assert.equal(records[0].maxTokens, 1024);
	assert.deepEqual(records.map((r) => r.effectiveMaxTokens), [4096, 1024, 8000, null, 1024]);
	assert.equal(spawned[0].session.relayHandlers().getParams().max_output_tokens, 4096);
	assert.equal(spawned[3].session.relayHandlers().getParams().max_output_tokens, undefined);
});

test("短预算暂存推理及空白，正文首包立即送出，保留推理且不重复", async (t) => {
	const started = Promise.withResolvers();
	const { bridge } = fixture(t, { scripts: () => [(pi) => {
		pi.runStart();
		for (const [type, delta] of [["thinking_delta", "think"], ["text_delta", " "]]) {
			pi.emitEvent({ type: "message_update", assistantMessageEvent: { type, delta } });
		}
		started.resolve(pi);
	}] });
	let opened = false;
	const pending = bridge.handle(shortRequest).then((r) => { opened = true; return r; });
	const pi = await started.promise;
	await tick();
	const premature = opened;
	pi.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
	await tick();
	const onText = opened;
	pi.emitEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "think" }, { type: "text", text: " ok" }], stopReason: "length" } });
	pi.runSettled();
	const frames = await readSse(await pending);
	assert.equal(premature, false);
	assert.equal(onText, true);
	assert.equal(frames.map((f) => f.choices[0].delta.reasoning_content).join(""), "think");
	assert.equal(frames.map((f) => f.choices[0].delta.content).join(""), " ok");
	assert.equal(frames.at(-1).choices[0].finish_reason, "length");
});

test("短预算工具调用保留推理，真正的 429 保留原始重试时间", async (t) => {
	const { bridge } = fixture(t, { scripts: (i) => [(pi) => {
		pi.runStart();
		if (!i) pi.assistant({ reasoning: "plan", toolCalls: [{ id: "c", name: "get_time", arguments: {} }] });
		else {
			pi.assistant({ stopReason: "error", text: "429 Please retry in 7s." });
			pi.runSettled();
		}
	}] });
	const frames = await readSse(await bridge.handle({ ...shortRequest, tools: TOOLS }));
	assert.equal(frames.map((f) => f.choices[0].delta.reasoning_content).join(""), "plan");
	assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls");
	const res = await bridge.handle(shortRequest);
	assert.equal(res.status, 429);
	assert.equal(res.headers.get("retry-after"), "7");
});

test("大预算仍即时输出推理，带内截断错误明确为参数错误且不触发额度关键词", async (t) => {
	const { bridge } = fixture(t, { scripts: () => [(pi) => pi.assistant({ reasoning: "think", stopReason: "length" })] });
	const frames = await readSse(await bridge.handle({ ...shortRequest, max_tokens: 8000 }));
	assert.equal(frames[1].choices[0].delta.reasoning_content, "think");
	const { error } = frames.at(-1);
	assert.match(error.message, /invalid/i);
	assert.doesNotMatch(error.message, /limit.?reached|quota|budget (exhausted|exceeded)/i);
});

test("统计标明上限来源和无法续写原因，不记录会话值、正文和工具参数", async (t) => {
	const { bridge, records } = fixture(t);
	const req = { ...body(user("private")), user: "private-id", max_completion_tokens: 8000 };
	await bridge.handle(req);
	await bridge.handle(req);
	await bridge.handle({ ...req, messages: [user("changed")] });
	await bridge.handle({ ...req, messages: [user("private"), answer("default answer"), user("continue")], tools: TOOLS });
	await bridge.handle({ ...body(user("other")), max_output_tokens: 4096 });
	assert.deepEqual(records.map((r) => r.reuseMiss), ["no_session", "no_new_input", "history", "tools", "scope"]);
	assert.equal(records[0].maxTokensField, "max_completion_tokens");
	assert.equal(records.at(-1).maxTokensField, "max_output_tokens");
	assert.equal(records[3].toolCount, 1);
	assert.doesNotMatch(JSON.stringify(records), /private|changed|get_time/);
});

test("历史诊断选择共同前缀最长的候选，区分文本变化、历史截短和角色替换", async (t) => {
	const { bridge, records } = fixture(t);
	const head = [user("secret-a"), answer("secret-b")];
	await bridge.handle(body(user("unrelated")));
	await bridge.handle(body(...head, user("secret-c")));
	await bridge.handle(body(...head, user("secret-edit")));
	await bridge.handle(body(...head));
	await bridge.handle(body(...head, { role: "tool", tool_call_id: "secret-id", content: "secret-output" }));
	assert.deepEqual(records.slice(2, 4).map((r) => [r.reuseMiss, r.matchedMessages, r.historyBase, r.historyDifference]), [
		["history", 2, 3, "user_text"], ["history", 2, 3, "shorter"],
	]);
	assert.equal(records[4].historyDifference, "role");
	assert.equal(records[4].expectedRole, "user");
	assert.equal(records[4].incomingRole, "tool");
	assert.doesNotMatch(JSON.stringify(records), /secret|unrelated|[a-f0-9]{64}/);
});

test("历史诊断区分图片和工具调用变化，未匹配的结果不能交给旧会话", async (t) => {
	const call = (id, arg) => ({ role: "assistant", tool_calls: [{ id, function: { name: "private-function", arguments: JSON.stringify({ arg }) } }] });
	const result = (id) => ({ role: "tool", tool_call_id: id, content: "private-output" });
	const image = (data) => user([{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }]);
	const a = user("private-text");
	const b = call("private-id", "private-param");
	for (const [expected, index, replacement] of [
		["image", 0, image("BBBB")], ["call_count", 1, answer("private-answer")],
		["call_id", 1, call("changed-id", "private-param")], ["call_arguments", 1, call("private-id", "changed-param")],
		["tool_id", 2, result("changed-id")],
	]) {
		const { bridge, records, spawned } = fixture(t);
		const history = [image("AAAA"), b, result("private-id"), a];
		await bridge.handle(body(...history));
		await bridge.handle(body(...history.with(index, replacement), answer("reply"), user("next")));
		assert.equal(spawned.length, 2);
		assert.equal(records[1].historyDifference, expected);
		assert.equal(records[1].matchedMessages, index);
		assert.doesNotMatch(JSON.stringify(records), /private|changed|AAAA|BBBB/);
	}
});

test("区分工具回显丢失、结果缺失、调用 ID 改写和正常工具续写", async (t) => {
	const call = { id: "private-call", name: "get_time", arguments: { tz: "private-zone" } };
	for (const kind of ["omitted", "missing", "renamed", "ok"]) {
		const { bridge, records, spawned } = fixture(t, { scripts: (i) => i ? [] : [(pi) => pi.assistant({ toolCalls: [call] })] });
		const req = { ...body(user("private-user")), tools: TOOLS };
		const msg = (await (await bridge.handle(req)).json()).choices[0].message;
		const { session, rpc } = spawned[0];
		const slot = session.slots.get(call.id);
		const messages = [...req.messages];
		if (kind !== "omitted") messages.push(msg);
		if (kind === "renamed") msg.tool_calls[0].id = "changed-id";
		if (kind === "ok" || kind === "renamed") {
			messages.push({ role: "tool", tool_call_id: msg.tool_calls[0].id, content: "private-result" });
			slot.promise.then(() => rpc.assistant({ text: "done" }));
		} else messages.push(user("private-result"));
		await bridge.handle({ ...req, messages });
		const trace = records[1];
		assert.equal(trace.incomingToolCalls, kind === "omitted" ? 0 : 1);
		assert.equal(trace.lastRole, ["ok", "renamed"].includes(kind) ? "tool" : "user");
		if (kind === "ok") {
			assert.equal(trace.mode, "continue");
			assert.equal(trace.toolResults, 1);
			assert.equal(trace.historyDifference, undefined);
		} else {
			assert.equal(trace.pendingToolCalls, 1);
			assert.equal(trace.reuseMiss, kind === "renamed" ? "assistant" : "pending_tools");
			if (kind === "renamed") assert.equal(trace.historyDifference, "call_id");
			else assert.equal(trace.echoedAssistant, kind === "missing");
			assert.equal(slot.result, undefined);
			assert.equal(spawned.length, 2);
		}
		assert.doesNotMatch(JSON.stringify(records), /private|changed-id|get_time/);
	}
});

test("历史改变仍能诊断待处理 ID 命中，跨范围不泄露候选状态、不交付结果", async (t) => {
	const call = { id: "private-id", name: "get_time", arguments: {} };
	const { bridge, spawned, records } = fixture(t, { scripts: (i) => i ? [] : [(pi) => pi.assistant({ toolCalls: [call] })] });
	const original = { ...body(user("private-original")), tools: TOOLS, session_id: "private-scope" };
	const msg = (await (await bridge.handle(original)).json()).choices[0].message;
	const result = { role: "tool", tool_call_id: call.id, content: "private-result" };
	const changed = { ...original, messages: [user("private-changed"), msg, result] };
	await bridge.handle({ ...changed, session_id: "other-scope" });
	assert.equal(records[1].reuseMiss, "scope");
	assert.equal(records[1].pendingResultMatches, undefined);
	assert.equal(records[1].historyDifference, undefined);
	await bridge.handle(changed);
	assert.equal(records[2].historyDifference, "user_text");
	assert.equal(records[2].pendingResultMatches, 1);
	assert.equal(records[2].matchedMessages, 0);
	assert.equal(spawned.length, 3);
	assert.equal(spawned[0].session.slots.get(call.id).result, undefined);
	assert.doesNotMatch(JSON.stringify(records), /private|other-scope|get_time/);
});

test("流式在 message_end 前收到首个增量，结束前独占会话并记录耗时", async (t) => {
	const sent = Promise.withResolvers();
	const { bridge, spawned, records } = fixture(t, { scripts: () => [(pi) => {
		pi.runStart();
		pi.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } });
		sent.resolve();
	}] });
	let response;
	const pending = bridge.handle({ ...body(user("stream")), stream: true }).then((r) => { response = r; });
	await sent.promise;
	await tick();
	const early = !!response;
	const { rpc, session } = spawned[0];
	assert.equal(session.busy, true);
	rpc.emitEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" } });
	rpc.runSettled();
	await pending;
	assert.ok(early, "响应被缓冲到 message_end");
	const text = await response.text();
	assert.equal(text.match(/hello/g)?.length, 1);
	assert.ok(text.includes("[DONE]"));
	await tick();
	assert.equal(session.busy, false);
	assert.equal(records.length, 1);
	assert.ok(records[0].firstDeltaMs >= 0 && records[0].totalMs >= records[0].firstDeltaMs);
});

test("首包后中止信号或取消读取都会通知 Pi 并结束流", async (t) => {
	for (const viaReader of [false, true]) {
		const { bridge, spawned } = fixture(t, { scripts: () => [(pi) => {
			pi.runStart();
			pi.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
		}] });
		const controller = new AbortController();
		const res = await bridge.handle({ ...body(user("hi")), stream: true }, { signal: controller.signal });
		assert.equal(res.status, 200);
		if (viaReader) await res.body.cancel();
		else {
			controller.abort();
			const frames = await res.text();
			assert.match(frames, /partial/);
			assert.match(frames, /cancelled/);
			assert.match(frames, /\[DONE\]/);
		}
		await tick();
		assert.equal(spawned[0].rpc.abortCount, 1);
		assert.equal(spawned[0].session.busy, true);
		spawned[0].rpc.runSettled();
		assert.equal(spawned[0].session.busy, false);
	}
});

test("同前缀优先选取实际回复匹配的分支，不把另一轮历史喂入 Pi", async (t) => {
	const { bridge, spawned } = fixture(t, { scripts: (i) => [(pi) => pi.assistant({ text: `answer ${i}` })] });
	await bridge.handle(body(user("same")));
	await bridge.handle(body(user("same")));
	spawned[1].session.lastActive++;
	await bridge.handle(body(user("same"), answer("answer 0"), user("continue")));
	assert.equal(spawned[0].rpc.commands.filter((c) => c.type === "prompt").length, 2);
	assert.equal(spawned[1].rpc.commands.filter((c) => c.type === "prompt").length, 1);
});

test("同样的文字、不同的图片不能复用旧图", async (t) => {
	const { bridge, spawned } = fixture(t);
	const image = (data) => user([{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }]);
	await bridge.handle(body(image("AAAA")));
	await bridge.handle(body(image("BBBB"), answer("default answer"), user("what changed?")));
	assert.equal(spawned.length, 2);
});

test("不同调用方和同名不同结构的工具不能共享对话", async (t) => {
	const { bridge, spawned } = fixture(t);
	await bridge.handle({ ...body(user("same")), user: "a", tools: TOOLS });
	const next = body(user("same"), answer("default answer"), user("more"));
	await bridge.handle({ ...next, user: "b", tools: TOOLS });
	await bridge.handle({ ...next, user: "a", tools: [{ type: "function", function: { name: "get_time", parameters: { type: "object" } } }] });
	assert.equal(spawned.length, 3);
});
