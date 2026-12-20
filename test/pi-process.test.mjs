import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PROVIDER, bridgeArgs, bridgeEnv, bridgeCwd, defaultPiDir, findNode, findOnPath, loginCommandHint, openLoginTerminal, resolvePiCli, resolvePiPackage } from "../lib/pi-process.mjs";
import { PiRpc } from "../lib/pi-rpc.mjs";
import { server } from "../index.mjs";

test("findNode：在 Bun 之外直接用 process.execPath；在 PATH 里找 node(.exe)；找不到为 null", (t) => {
	assert.equal(findNode({ versions: { node: "24" }, execPath: "/usr/bin/node", env: {} }), "/usr/bin/node");
	assert.equal(findNode({ versions: { bun: "1.4.5" }, execPath: "bun.exe", env: { PATH: "" }, platform: "win32" }), null);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-probe-"));
	const exe = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
	fs.writeFileSync(exe, "");
	t.after?.(() => fs.rmSync(dir, { recursive: true, force: true }));
	assert.equal(findNode({ versions: { bun: "1.4.5" }, execPath: "bun.exe", env: { PATH: `${path.delimiter}${dir}` }, platform: process.platform }), exe);
});

test("resolvePiCli：按 pi-launcher.js 的规则找到 CLI；版本文件与路径不合法时报错", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dir-probe-"));
	const pkgDir = path.join(root, "install", "releases", "9.9.9", "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "dist", "cli.js"), "");
	fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "./dist/cli.js" } }));
	fs.writeFileSync(path.join(root, "install", "current-version"), "9.9.9\n");
	const resolved = resolvePiCli(root);
	assert.equal(resolved.version, "9.9.9");
	assert.equal(resolved.cliPath, path.join(pkgDir, "dist", "cli.js"));
	assert.equal(resolved.installRoot, path.join(root, "install"));
	fs.writeFileSync(path.join(root, "install", "current-version"), "..");
	assert.throws(() => resolvePiCli(root), /版本文件无效/);
	fs.writeFileSync(path.join(root, "install", "current-version"), "1.0.0");
	assert.throws(() => resolvePiCli(root));
	fs.rmSync(root, { recursive: true, force: true });
	assert.equal(defaultPiDir({ PI_CODING_AGENT_DIR: "/x" }), "/x");
	assert.equal(defaultPiDir({}), path.join(os.homedir(), ".pi", "agent"));
});

test("resolvePiCli：npm 安装的 pi —— 选项 piCli（包目录或包内文件），或与 node 同前缀的全局包", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-npm-probe-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	// npm install -g --prefix <prefix> 之后的布局：<prefix>/bin/node 与 <prefix>/lib/node_modules/@earendil-works/pi-coding-agent
	const prefix = path.join(root, "node");
	const pkgDir = path.join(prefix, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
	fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "dist", "cli.js"), "");
	fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.9.0", bin: { pi: "./dist/cli.js" } }));
	const node = path.join(prefix, "bin", "node");
	fs.writeFileSync(node, "");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir);
	const expected = path.join(pkgDir, "dist", "cli.js");
	// 既没有托管布局，也没说 node 和 pi 在哪：找不到
	assert.throws(() => resolvePiCli(agentDir), /找不到 pi/);
	const byNode = resolvePiCli(agentDir, { node });
	assert.equal(byNode.cliPath, expected);
	assert.equal(byNode.version, "1.9.0");
	assert.equal(byNode.installRoot, undefined);
	assert.equal(resolvePiCli(agentDir, { piCli: pkgDir }).cliPath, expected);
	assert.equal(resolvePiCli(agentDir, { piCli: expected }).cliPath, expected);
	assert.throws(() => resolvePiPackage(path.join(root, "nope", "cli.js")), /找不到 pi/);
	fs.mkdirSync(path.join(root, "other", "sub"), { recursive: true });
	assert.throws(() => resolvePiPackage(path.join(root, "other", "sub")), /找不到 @earendil-works\/pi-coding-agent 包/);
});

test("bridgeArgs / bridgeEnv / 其它辅助：隔离的参数与环境", () => {
	const args = bridgeArgs({ extensionPath: "C:/p/ext.ts", modelId: "gemini-4-neon" });
	for (const flag of ["--mode", "rpc", "--no-session", "--no-extensions", "--no-builtin-tools", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--no-approve", "--offline", "-e"]) {
		assert.ok(args.includes(flag), flag);
	}
	assert.equal(args[args.indexOf("--model") + 1], `${PROVIDER}/gemini-4-neon`);
	assert.equal(args.at(-1), "C:/p/ext.ts");
	const env = bridgeEnv({ relayUrl: "http://127.0.0.1:1234", token: "t", sessionId: "s", proxy: "http://127.0.0.1:7890", parent: { PATH: "x", NO_PROXY: "example.com" } });
	assert.equal(env.PI_BRIDGE_URL, "http://127.0.0.1:1234");
	assert.equal(env.PI_BRIDGE_TOKEN, "t");
	assert.equal(env.PI_BRIDGE_SESSION, "s");
	assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
	assert.ok(env.NO_PROXY.split(",").includes("127.0.0.1") && env.NO_PROXY.split(",").includes("example.com"));
	assert.equal(env.PATH, "x");
	assert.equal(env.PI_CODING_AGENT_DIR, undefined);
	// 显式给了 piDir 时，桥接会话与 pi auth check 用同一个配置目录（登录凭据在那里）
	assert.equal(bridgeEnv({ relayUrl: "http://127.0.0.1:1234", token: "t", sessionId: "s", piDir: "/config/pi", parent: { PATH: "x" } }).PI_CODING_AGENT_DIR, "/config/pi");
	assert.ok(fs.statSync(bridgeCwd()).isDirectory());
	assert.match(loginCommandHint({ cliPath: "cli.js" }), new RegExp(`^pi auth login ${PROVIDER}`));
});

test("PiRpc：按 LF 分帧、按 id 对应响应、失败命令拒绝、退出时结束全部等待", async () => {
	const script = path.join(os.tmpdir(), `fake-pi-${process.pid}.js`);
	fs.writeFileSync(
		script,
		[
			"process.stdin.setEncoding('utf8');",
			"let buf = '';",
			"process.stdin.on('data', (chunk) => {",
			"  buf += chunk;",
			"  let nl;",
			"  while ((nl = buf.indexOf('\\n')) !== -1) {",
			"    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);",
			"    if (!line.trim()) continue;",
			"    const cmd = JSON.parse(line);",
			"    if (cmd.type === 'hello') process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'hello', success: true, data: { hi: true, note: 'line\\u2028sep' } }) + '\\n');",
			"    else if (cmd.type === 'boom') process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'boom', success: false, error: 'nope' }) + '\\n');",
			"    else if (cmd.type === 'event') { process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n'); process.stderr.write('diagnostic\\n'); process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'event', success: true }) + '\\n'); }",
			"    else if (cmd.type === 'quit') { process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'quit', success: true }) + '\\n'); process.exit(3); }",
			"  }",
			"});",
		].join("\n"),
	);
	const { spawn } = await import("node:child_process");
	const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
	const rpc = new PiRpc({ child });
	const events = [];
	rpc.on("event", (event) => events.push(event));
	const exited = new Promise((resolve) => rpc.on("exit", resolve));
	assert.deepEqual(await rpc.request({ type: "hello" }), { hi: true, note: "line\u2028sep" });
	await rpc.request({ type: "event" });
	await assert.rejects(rpc.request({ type: "boom" }), /nope/);
	const pending = rpc.request({ type: "silent" });
	const late = pending.catch((error) => error);
	await rpc.request({ type: "quit" });
	assert.equal((await exited).code, 3);
	assert.match((await late).message, /已退出/);
	await assert.rejects(rpc.request({ type: "hello" }), /已退出/);
	assert.equal(events.length, 1);
	assert.match(rpc.stderrTail, /diagnostic/);
	fs.rmSync(script, { force: true });
});

/** 一个假的 pi 安装：cli.js 对 auth check 打印 ready。 */
function fakePiInstall() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fake-"));
	const pkgDir = path.join(root, "install", "releases", "0.0.1", "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "dist", "cli.js"), "process.stdin.resume();\nconsole.log(JSON.stringify({ status: 'ready', provider: 'google-ai-ultra', authType: 'oauth' }));\n");
	fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ bin: { pi: "./dist/cli.js" } }));
	fs.writeFileSync(path.join(root, "install", "current-version"), "0.0.1");
	return root;
}

test("插件入口：config 声明提供方与四个模型；只服务 chat/completions；usage 读 pi 的登录状态", async (t) => {
	const piDir = fakePiInstall();
	t.after(() => fs.rmSync(piDir, { recursive: true, force: true }));
	const hooks = await server({}, { piDir, node: process.execPath, debug: false, quota: false });
	assert.equal(typeof hooks.config, "function");
	assert.equal(hooks.auth.provider, PROVIDER);
	assert.equal(hooks.auth.methods[0].type, "oauth");
	const cfg = {};
	await hooks.config(cfg);
	await hooks.config(cfg);
	assert.equal(Object.keys(cfg.provider).length, 1);
	const provider = cfg.provider[PROVIDER];
	assert.equal(provider.npm, "@ai-sdk/openai-compatible");
	assert.deepEqual(Object.keys(provider.models), ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]);
	assert.deepEqual(await hooks.provider.models(provider), provider.models);
	const loader = await hooks.auth.loader(async () => ({ type: "oauth" }));
	assert.equal(loader.baseURL, `https://${PROVIDER}.via-pi.invalid/v1`);
	const wrongPath = await loader.fetch("https://x/v1/models", { method: "GET" });
	assert.equal(wrongPath.status, 404);
	const badModel = await loader.fetch("https://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "nope", messages: [{ role: "user", content: "hi" }] }) });
	assert.equal(badModel.status, 404);
	assert.match((await badModel.json()).error.message, /not a model of the Google AI Ultra plan/);
	assert.equal((await loader.fetch("https://x/v1/chat/completions", { method: "POST", body: "{bad" })).status, 400);
	const usage = await hooks.auth.usage();
	assert.equal(usage.plan, "Google AI Ultra · via Pi");
	assert.equal(usage.windows.length, 1);
	assert.match(usage.windows[0].display, /0 次请求/);
});

test("openLoginTerminal：没有图形会话（SSH 进的服务器）或找不到终端模拟器时返回 false，不谎报已开窗", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ultra-path-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(dir, "xterm"), "");
	// findOnPath 按宿主平台的 PATH 分隔符查找
	assert.equal(findOnPath("xterm", { env: { PATH: `${dir}${path.delimiter}${dir}` } }), path.join(dir, "xterm"));
	assert.equal(findOnPath("konsole", { env: { PATH: dir } }), null);
	// SSH 进来的 Linux 服务器：没有 DISPLAY / WAYLAND_DISPLAY，PATH 里即使有 xterm 也开不了窗
	assert.equal(openLoginTerminal({ platform: "linux", env: { PATH: "/usr/bin" }, node: "node", cliPath: "cli.js" }), false);
	// 有桌面，但 PATH 里没有任何终端模拟器
	assert.equal(openLoginTerminal({ platform: "linux", env: { PATH: "/nonexistent-dir", DISPLAY: ":0" }, node: "node", cliPath: "cli.js" }), false);
});

test("本机真实 pi：能解析出 CLI，且 node 可用（否则跳过）", { skip: !fs.existsSync(path.join(defaultPiDir(), "install", "current-version")) }, () => {
	const node = findNode();
	assert.ok(node, "PATH 里应有 node");
	const { cliPath, version } = resolvePiCli(defaultPiDir());
	assert.ok(fs.statSync(cliPath).isFile());
	assert.ok(/^\d+\.\d+\.\d+/.test(version));
	assert.equal(spawnSync(node, ["--version"]).status, 0);
});
