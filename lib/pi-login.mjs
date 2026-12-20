/**
 * 在 magpie 里完成 Google 登录：在伪终端里运行真实 pi 的 `pi auth login google-ai-ultra --no-browser`，
 * 从它的输出取出授权链接交给 magpie。授权码由 pi 自己的 127.0.0.1 回调端口接收（浏览器直接访问，或 magpie 把粘贴的
 * 回调地址转过去），换令牌和保存凭据都在 pi 进程里，插件不经手。
 *
 * pi 的登录命令要求交互式终端，所以需要 Bun 自带的伪终端（magpie 的插件宿主就是 Bun）。
 */
import { PROVIDER, piEnv } from "./pi-process.mjs";

const MAX_OUTPUT = 64 * 1024;

/** 去掉终端控制序列；移动光标的序列换成换行，免得前后两段文字粘在一起。 */
export function plainText(raw) {
	return raw
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*([@-~])/g, (_, final) => (/[A-HJf]/.test(final) ? "\n" : ""))
		.replace(/\x1b[=>78]/g, "")
		.replace(/\r/g, "\n");
}

/** pi 打印的 Google 授权链接；还没完整出现，或者不是回到本机端口的链接时返回 null。 */
export function findAuthUrl(text) {
	const found = /https:\/\/accounts\.google\.com\/\S+(?=\s)/.exec(text)?.[0];
	if (!found || !URL.canParse(found)) return null;
	const params = new URL(found).searchParams;
	const redirect = params.get("redirect_uri") ?? "";
	if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(redirect) || !params.get("state") || !params.get("code_challenge")) return null;
	return found;
}

/** 登录没成功时 pi 给出的原因，只取它自己的错误行，不带出链接或授权码。 */
export function failureReason(text) {
	// 粘贴提示还停在当前行时，错误会接在它后面，所以不按行首匹配
	const line = [...text.matchAll(/(?:Failed to log in to |Login cancelled|Unknown provider |^Error: )[^\n]*/gm)].at(-1)?.[0];
	return line ? line.replace(/https?:\/\/\S+/g, "").replace(/^Failed to log in to [^:]+:\s*/, "").trim().slice(0, 300) : "";
}

/**
 * 启动一次登录。返回授权链接 `url`、结束时兑现的 `done`（{ ok, error }）和 `cancel()`。
 * pi 只在登录成功后才写入凭据，中途取消或失败都不影响原来的登录。
 */
export async function startPiLogin({ node, cliPath, installRoot, piDir, proxy, env = process.env, urlTimeoutMs = 30_000, spawn = globalThis.Bun?.spawn }) {
	if (!spawn) throw new Error("当前宿主不是 Bun，无法在后台运行 pi 的登录命令");
	let text = "";
	let raw = "";
	let wake = () => {};
	const decoder = new TextDecoder();
	const child = spawn([node, cliPath, "auth", "login", PROVIDER, "--no-browser"], {
		env: { ...piEnv({ installRoot, piDir, proxy, env }), TERM: "xterm-256color" },
		// 授权链接有七百多个字符，列数不够时 Windows 的伪终端会把它折行
		terminal: {
			cols: 4000,
			rows: 50,
			data(_terminal, chunk) {
				raw = (raw + decoder.decode(chunk, { stream: true })).slice(-MAX_OUTPUT);
				text = plainText(raw);
				wake();
			},
		},
	});
	if (!child.terminal) {
		child.kill();
		throw new Error("当前 Bun 版本没有伪终端，无法在后台运行 pi 的登录命令");
	}
	let exited = false;
	let cancelled = false;
	const exit = child.exited.then(async (code) => {
		// 进程退出时，最后一段输出可能还在伪终端里
		await new Promise((resolve) => setTimeout(resolve, 200));
		exited = true;
		wake();
		return code;
	});
	const cancel = () => {
		if (exited || cancelled) return;
		cancelled = true;
		child.kill();
	};
	const changed = () => new Promise((resolve) => (wake = resolve));

	const deadline = Date.now() + urlTimeoutMs;
	let url = findAuthUrl(text);
	while (!url && !exited && Date.now() < deadline) {
		let timer;
		await Promise.race([changed(), new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))))]);
		clearTimeout(timer);
		url = findAuthUrl(text);
	}
	if (!url) {
		const why = failureReason(text) || (exited ? "pi 提前退出" : `${Math.round(urlTimeoutMs / 1000)} 秒内没有拿到授权链接`);
		cancel();
		await exit;
		child.terminal.close();
		throw new Error(why);
	}

	const done = (async () => {
		// 凭据保存后 pi 还会刷新一次模型目录（最多 15 秒）；看到保存成功就不用再等
		while (!exited && !/Credentials saved to /.test(text)) await changed();
		const saved = /Credentials saved to /.test(text);
		const code = saved ? 0 : await exit;
		exit.then(() => child.terminal.close());
		if (code === 0) return { ok: true };
		return { ok: false, error: cancelled ? "登录已取消" : failureReason(text) || `pi auth login 退出码 ${code}` };
	})();
	return { url, done, cancel };
}
