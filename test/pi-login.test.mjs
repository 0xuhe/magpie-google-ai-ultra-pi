import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { server } from "../index.mjs";
import { failureReason, findAuthUrl, plainText, startPiLogin } from "../lib/pi-login.mjs";
import { findNode } from "../lib/pi-process.mjs";

const url = (port = 4321) => `https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/oauth2callback`)}&code_challenge=c&state=st&nonce=n`;
const hasPty = typeof globalThis.Bun?.spawn === "function";

/** 假 pi：auth login 与真 pi 一样要求终端、在 127.0.0.1 上等回调、成功后才写 auth.json；auth check 看 auth.json。 */
const FAKE_PI = `
const fs=require("node:fs"),http=require("node:http"),path=require("node:path");
const file=path.join(process.env.PI_CODING_AGENT_DIR,"auth.json");const [,,,sub]=process.argv;
if(sub==="check"){const ok=fs.existsSync(file)&&!fs.readFileSync(file,"utf8").includes("expired");console.log(JSON.stringify({status:ok?"ready":"not_ready"}));process.exit(ok?0:1)}
if(!process.stdin.isTTY||!process.stdout.isTTY){console.error("requires an interactive terminal");process.exit(1)}
if(!process.argv.includes("--no-browser")){console.error("would open a browser");process.exit(1)}
if(process.env.FAKE_PI_MODE==="broken"){console.error("Failed to log in to Google AI Ultra plan: no network");process.exit(1)}
const s=http.createServer((q,r)=>{const p=new URL(q.url,"http://x").searchParams;
if(p.get("state")!=="st"){r.writeHead(400);return r.end()}
if(p.get("code")!=="good"){r.writeHead(502);r.end();console.error("Failed to log in to Google AI Ultra plan: Google sign-in failed: 400 invalid_grant");return setTimeout(()=>process.exit(1),20)}
fs.writeFileSync(file,JSON.stringify({code:p.get("code")}));r.end("ok");console.log("Google AI Ultra plan connected. Credentials saved to "+file);setTimeout(()=>process.exit(0),1500)});
s.listen(0,"127.0.0.1",()=>{const u="https://accounts.google.com/o/oauth2/v2/auth?client_id="+"x".repeat(500)+"&redirect_uri="+encodeURIComponent("http://127.0.0.1:"+s.address().port+"/oauth2callback")+"&code_challenge=c&state=st&nonce=n";
console.log("Open this URL to sign in:\\n  "+u);console.log("Requests follow the terms.\\n  Unpaid Services terms: https://ai.google.dev/x");
require("node:readline/promises").createInterface({input:process.stdin,output:process.stdout}).question("paste here: ").catch(()=>{})});
`;

function sandbox(t, { auth } = {}) {
	const piDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ultra-login-"));
	t.after(() => fs.rmSync(piDir, { recursive: true, force: true, maxRetries: 10 }));
	const pkg = path.join(piDir, "pkg");
	fs.mkdirSync(pkg);
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0", bin: { pi: "cli.cjs" } }));
	fs.writeFileSync(path.join(pkg, "cli.cjs"), FAKE_PI);
	const authFile = path.join(piDir, "auth.json");
	if (auth) fs.writeFileSync(authFile, auth);
	return { piDir, authFile, cliPath: path.join(pkg, "cli.cjs"), pluginOptions: { piDir, piCli: pkg, node: findNode(), quota: false } };
}

const redirect = (link) => new URL(new URL(link).searchParams.get("redirect_uri"));
async function finish(link, code = "good", state = "st") {
	const back = redirect(link);
	back.search = new URLSearchParams({ code, state }).toString();
	return (await fetch(back)).status;
}
async function listening(link) {
	try {
		await fetch(redirect(link));
		return true;
	}
	catch {
		return false;
	}
}

test("授权链接：只取完整、且回到本机端口的 Google 链接", () => {
	assert.equal(findAuthUrl(`Open this URL to sign in:\n  ${url()}\nnext`), url());
	assert.equal(findAuthUrl(`  ${url()}`), null, "后面还没有换行，可能没收完");
	assert.equal(findAuthUrl(`${url().replace("accounts.google.com", "evil.example")}\n`), null);
	assert.equal(findAuthUrl(`${url().replace("127.0.0.1", "10.0.0.1")}\n`), null);
	// Windows 伪终端用移动光标代替换行
	assert.equal(findAuthUrl(plainText(`\x1b[2J\x1b[m\x1b[H\x1b]0;node\x07Open:\x1b[2;3H${url()}\x1b[K\x1b[3;1HRequests`)), url());
});

test("失败原因：保留 pi 的说明，不带出链接", () => {
	assert.equal(failureReason(`${url()}\nFailed to log in to Google AI Ultra plan: Google sign-in failed: 400 invalid_grant\n`), "Google sign-in failed: 400 invalid_grant");
	assert.doesNotMatch(failureReason(`Failed to log in to X: bad ${url()}`), /https/);
	assert.equal(failureReason(url()), "");
});

test("没有伪终端：pi 已登录就沿用，没登录则给出手动命令", { skip: hasPty }, async (t) => {
	const ready = await server({}, sandbox(t, { auth: "{}" }).pluginOptions);
	const adopted = await ready.auth.methods[0].authorize();
	assert.equal(adopted.url, undefined);
	assert.equal((await adopted.callback()).type, "success");
	const empty = await server({}, sandbox(t).pluginOptions);
	const failed = await empty.auth.methods[0].authorize();
	assert.equal(failed.type, "failed");
	assert.match(failed.error, /pi auth login google-ai-ultra --no-browser/);
});

test("在 magpie 里登录：给出链接，回调到达后检查通过才算成功", { skip: !hasPty }, async (t) => {
	const box = sandbox(t, { auth: "expired" });
	const hooks = await server({}, box.pluginOptions);
	assert.equal((await hooks.auth.usage()).signIn, "expired");
	const started = await hooks.auth.methods[0].authorize();
	assert.equal(started.method, "auto");
	assert.match(started.url, /^https:\/\/accounts\.google\.com\/.*x{500}.*nonce=n$/);
	assert.match(started.instructions, /unpaid-services/);
	const waiting = started.callback(undefined, {});
	assert.equal(await finish(started.url, "good", "other"), 400);
	assert.equal(fs.readFileSync(box.authFile, "utf8"), "expired", "别的登录的回调不算数");
	const at = Date.now();
	assert.equal(await finish(started.url), 200);
	const result = await waiting;
	assert.equal(result.type, "success");
	assert.ok(Date.now() - at < 1500, "凭据保存后不等 pi 退出");
	assert.doesNotMatch(JSON.stringify(result), /good/);
	assert.equal((await hooks.auth.usage()).signIn, undefined, "登录后立即恢复，不用等状态缓存");
});

test("授权失败时说明原因，原来的登录保留", { skip: !hasPty }, async (t) => {
	const box = sandbox(t, { auth: "{\"old\":1}" });
	const hooks = await server({}, box.pluginOptions);
	const started = await hooks.auth.methods[0].authorize();
	const waiting = started.callback(undefined, {});
	assert.equal(await finish(started.url, "bad"), 502);
	assert.deepEqual(await waiting, { type: "failed", error: "Google sign-in failed: 400 invalid_grant" });
	assert.equal(fs.readFileSync(box.authFile, "utf8"), "{\"old\":1}");
});

test("取消或重新点登录：上一次的 pi 进程结束，不留端口", { skip: !hasPty }, async (t) => {
	const box = sandbox(t, { auth: "{\"old\":1}" });
	const hooks = await server({}, box.pluginOptions);
	const { authorize } = hooks.auth.methods[0];
	const first = await authorize();
	const firstDone = first.callback(undefined, {});
	assert.equal(await listening(first.url), true);
	const second = await authorize();
	assert.deepEqual(await firstDone, { type: "failed", error: "登录已取消" });
	assert.equal(await listening(first.url), false);
	const controller = new AbortController();
	const secondDone = second.callback(undefined, { signal: controller.signal });
	controller.abort();
	assert.equal((await secondDone).type, "failed");
	assert.equal(await listening(second.url), false);
	assert.equal(fs.readFileSync(box.authFile, "utf8"), "{\"old\":1}");
});

test("pi 起不来时报出它的原因", { skip: !hasPty }, async (t) => {
	const { piDir, cliPath } = sandbox(t);
	await assert.rejects(startPiLogin({ node: findNode(), cliPath, piDir, env: { ...process.env, FAKE_PI_MODE: "broken" } }), /no network/);
});

test("假 pi 与真 pi 一样拒绝非交互终端", (t) => {
	const { piDir, cliPath } = sandbox(t);
	const run = spawnSync(findNode(), [cliPath, "auth", "login", "google-ai-ultra", "--no-browser"], { env: { ...process.env, PI_CODING_AGENT_DIR: piDir }, encoding: "utf8" });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /interactive terminal/);
});
