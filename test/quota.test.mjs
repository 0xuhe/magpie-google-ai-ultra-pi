import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { server } from "../index.mjs";
import { QuotaReader, parseQuota, queryPiQuota, quotaWindows } from "../lib/quota.mjs";
import { findNode } from "../lib/pi-process.mjs";

const RESET = "2027-01-01T08:00:00Z";
const BODY = {
	remainingPercentage: 94.9,
	resetTime: RESET,
	modelUsages: [{ modelId: "gemini-4-hydrogen", usedPercentage: 30 }, { modelId: "gemini-4-neon", usedPercentage: 70 }],
};

/** 假的 pi CLI：auth check 报已登录；RPC 模式下像额度扩展一样把结果交回回环服务，再等 stdin 关闭。 */
function fakePi(t, reply) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ultra-quota-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const pkg = path.join(dir, "install", "releases", "9.9.9", "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(path.join(dir, "install", "current-version"), "9.9.9");
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "9.9.9", type: "module", bin: { pi: "cli.js" } }));
	fs.writeFileSync(path.join(pkg, "cli.js"), `
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth") { console.log(JSON.stringify({ status: "ready" })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(path.join(dir, "runs.log"))}, JSON.stringify(args) + "\\n");
const reply = ${JSON.stringify(reply ?? null)};
if (!reply) process.exit(3);
const { PI_BRIDGE_URL: url, PI_BRIDGE_TOKEN: token, PI_BRIDGE_SESSION: id } = process.env;
await fetch(url + "/session/" + id + "/call/quota", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(reply) });
process.stdin.resume().on("end", () => process.exit(0));
`);
	const runs = () => (fs.existsSync(path.join(dir, "runs.log")) ? fs.readFileSync(path.join(dir, "runs.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
	return { dir, cliPath: path.join(pkg, "cli.js"), runs };
}

test("parseQuota：正常、用完（省略 0 值字段）、几乎用完、看不出额度", () => {
	assert.deepEqual(parseQuota(BODY), {
		remaining: 94.9,
		used: 5.1,
		resetsAt: "2027-01-01T08:00:00.000Z",
		models: [{ id: "gemini-4-neon", share: 70 }, { id: "gemini-4-hydrogen", share: 30 }],
	});
	assert.equal(parseQuota({ resetTime: RESET }).used, 100);
	// 还剩一点点时不能报 100%，否则 magpie 会提前停用账号。
	assert.deepEqual([parseQuota({ remainingPercentage: 0.01 }).remaining, parseQuota({ remainingPercentage: 0.01 }).used], [0.1, 99.9]);
	assert.deepEqual(parseQuota({ ...BODY, remainingPercentage: 100 }).models, []);
	assert.equal(parseQuota({ remainingPercentage: 140 }).used, 0);
	for (const body of [{}, null, [], "x", { remainingPercentage: "94" }, { resetTime: "soon" }, { modelUsages: [] }]) assert.equal(parseQuota(body), null);
});

test("quotaWindows：只有月额度参与路由；读不到时不给 used，也不显示 0% 或 100%", () => {
	const windows = quotaWindows(parseQuota(BODY));
	assert.deepEqual(windows[0], { name: "月额度", used: 5.1, resetsAt: "2027-01-01T08:00:00.000Z" });
	assert.equal(windows[1].display, "94.9%");
	assert.equal(windows[2].display, "4 Neon 70% · 4 Hydrogen 30%");
	assert.ok(windows.slice(1).every((item) => item.aside && !("used" in item)));
	assert.deepEqual(quotaWindows(null), [{ name: "剩余额度", display: "暂时读不到", aside: true }]);
});

test("QuotaReader：并发共用一次查询，2 分钟缓存，手动刷新跳过缓存，失败 10 秒后可重试", async () => {
	let clock = 0;
	let calls = 0;
	let result = { status: 200, body: BODY };
	const reader = new QuotaReader({
		now: () => clock,
		query: async () => {
			calls++;
			if (result instanceof Error) throw result;
			return result;
		},
	});
	const [a, b] = await Promise.all([reader.read(), reader.read()]);
	assert.equal(a.remaining, 94.9);
	assert.equal(a, b);
	clock = 119_000;
	await reader.read();
	assert.equal(calls, 1);
	await reader.read({ asked: true });
	assert.equal(calls, 2);
	await reader.read({ asked: true });
	assert.equal(calls, 2);
	result = { status: 403 };
	clock += 120_000;
	assert.equal(await reader.read(), null);
	await reader.read();
	assert.equal(calls, 3);
	result = new Error("boom");
	clock += 10_000;
	assert.equal(await reader.read(), null);
	assert.equal(calls, 4);
	result = { status: 200, body: BODY };
	reader.clear();
	assert.equal((await reader.read()).remaining, 94.9);
});

test("queryPiQuota：经回环取回结果；pi 中途退出或超时都会报错", async (t) => {
	const launch = (pi) => () => ({ node: findNode(), cliPath: pi.cliPath, quotaExtensionPath: "quota.ts", cwd: os.tmpdir(), piDir: pi.dir });
	const pi = fakePi(t, { status: 200, body: BODY });
	assert.deepEqual(await queryPiQuota({ launch: launch(pi) }), { status: 200, body: BODY });
	const [args] = pi.runs();
	assert.equal(args[args.indexOf("-e") + 1], "quota.ts");
	assert.ok(args.includes("--no-session") && args.includes("--no-extensions"));
	await assert.rejects(queryPiQuota({ launch: launch(fakePi(t, null)) }), /pi exited \(3\)/);
	await assert.rejects(queryPiQuota({ launch: launch(pi), timeoutMs: 1 }), /timed out/);
});

test("插件入口：usage 带上月额度；quota: false 时不启动查询", async (t) => {
	const pi = fakePi(t, { status: 200, body: BODY });
	const node = findNode();
	const on = await server({}, { piDir: pi.dir, node });
	const usage = await on.auth.usage(async () => ({}), {}, { asked: true });
	assert.deepEqual(usage.windows.map((item) => item.name), ["月额度", "剩余额度", "已用占比", "本次运行"]);
	assert.equal(pi.runs().length, 1);
	const off = await server({}, { piDir: pi.dir, node, quota: false });
	assert.deepEqual((await off.auth.usage()).windows.map((item) => item.name), ["本次运行"]);
	assert.equal(pi.runs().length, 1);
});
