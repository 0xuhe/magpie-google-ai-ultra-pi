/**
 * 找到并启动真实 pi：Node 可执行文件、pi 的 CLI 入口（与 ~/.pi/agent/bin/pi-launcher.js 同一套解析逻辑）、
 * 桥接会话的命令行与环境变量。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROVIDER = "google-ai-ultra";

export function defaultPiDir(env = process.env) {
	return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

/** PATH 里第一个叫这个名字的可执行文件；找不到返回 null。 */
export function findOnPath(name, { env = process.env, platform = process.platform } = {}) {
	for (const dir of String(env.PATH ?? "").split(platform === "win32" ? ";" : ":")) {
		if (!dir) continue;
		const candidate = path.join(dir, name);
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		}
		catch {}
	}
	return null;
}

/** pi 需要 Node.js；magpie 的插件宿主是 Bun，process.execPath 不能直接用。 */
export function findNode({ env = process.env, platform = process.platform, execPath = process.execPath, versions = process.versions } = {}) {
	if (!versions.bun) return execPath;
	return findOnPath(platform === "win32" ? "node.exe" : "node", { env, platform });
}

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** 读出 pi-coding-agent 包声明的 pi 入口；路径越出包目录或文件不存在时宁可报错。 */
function piEntry(packageDir, pkg) {
	const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
	if (!bin) throw new Error(`pi-coding-agent 包没有声明 pi 的 bin`);
	const cliPath = path.resolve(packageDir, bin);
	const relative = path.relative(packageDir, cliPath);
	if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.statSync(cliPath).isFile()) {
		throw new Error(`pi 的可执行入口无效：${cliPath}`);
	}
	return { cliPath, version: pkg.version ?? "unknown" };
}

/**
 * npm 安装的 pi（npm install -g @earendil-works/pi-coding-agent，也是 Pi 官方 Docker 文档里的装法）：
 * 从包目录、包内任意文件或 bin 入口出发，向上找到包的根目录再读 bin。
 */
export function resolvePiPackage(start) {
	if (!start) throw new Error("没有指定 pi 包的位置");
	let dir = path.resolve(String(start));
	if (!fs.existsSync(dir)) throw new Error(`找不到 pi：${dir}`);
	if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
	for (let depth = 0; depth < 12; depth++) {
		const manifest = path.join(dir, "package.json");
		if (fs.existsSync(manifest)) {
			let pkg = null;
			try {
				pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
			}
			catch {}
			if (pkg?.name === PI_PACKAGE) return { ...piEntry(dir, pkg), packageDir: dir };
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new Error(`在 ${path.resolve(String(start))} 及其上级目录里找不到 ${PI_PACKAGE} 包`);
}

/**
 * pi 的 CLI 入口，三种装法都认：
 * 1. 插件选项 piCli 显式指定（npm 安装的包目录、包内文件或 bin 入口）；
 * 2. pi.dev 安装脚本的托管布局：读 install/current-version，指向该版本包声明的 bin（与 pi-launcher.js 的检查一致）；
 * 3. 与所用 node 同一个安装前缀下的 npm 全局包（容器里把 node 和 pi 装在同一个前缀下就是这种）。
 */
export function resolvePiCli(piDir, { piCli, node } = {}) {
	if (piCli) {
		const { packageDir, ...entry } = resolvePiPackage(piCli);
		return { ...entry, installRoot: undefined };
	}
	const currentVersion = path.join(piDir, "install", "current-version");
	if (fs.existsSync(currentVersion)) {
		const installRoot = path.join(piDir, "install");
		const version = fs.readFileSync(currentVersion, "utf8").trim();
		if (!version || version === "." || version === ".." || !/^[0-9A-Za-z._+-]+$/.test(version)) {
			throw new Error(`pi 的版本文件无效：${currentVersion}`);
		}
		const packageDir = path.join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
		const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
		return { ...piEntry(packageDir, pkg), installRoot, version };
	}
	if (node) {
		// npm 全局前缀：POSIX 是 <prefix>/bin/node 与 <prefix>/lib/node_modules；Windows 两者都在 node 所在目录。
		const binDir = path.dirname(path.resolve(node));
		const candidates = [path.join(path.dirname(binDir), "lib", "node_modules", "@earendil-works", "pi-coding-agent"), path.join(binDir, "node_modules", "@earendil-works", "pi-coding-agent")];
		const packageDir = candidates.find((candidate) => fs.existsSync(path.join(candidate, "package.json")));
		if (packageDir) {
			const { packageDir: found, ...entry } = resolvePiPackage(packageDir);
			return { ...entry, installRoot: undefined };
		}
	}
	throw new Error(`在 ${piDir} 里找不到 pi（没有 install/current-version）。用 pi.dev 的安装脚本装 pi，或 npm install -g @earendil-works/pi-coding-agent 后把插件选项 piCli 设成 pi 包的目录。`);
}

/** 桥接会话专用的空工作目录：pi 在这里找不到任何项目级资源。 */
export function bridgeCwd() {
	const dir = path.join(os.tmpdir(), "magpie-pi-bridge-cwd");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** 启动一个桥接会话的 pi 参数：不加载用户扩展、技能、提示模板、MCP、上下文文件，不保存会话。 */
export function bridgeArgs({ extensionPath, modelId }) {
	return [
		"--mode", "rpc",
		"--no-session",
		"--no-extensions",
		"--no-builtin-tools",
		"--no-skills",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-context-files",
		"--no-approve",
		"--offline",
		"--model", `${PROVIDER}/${modelId}`,
		"-e", extensionPath,
	];
}

/** 给 pi 子进程的环境：桥接服务的地址与凭据，外加可选代理。回环地址永不走代理。 */
export function bridgeEnv({ relayUrl, token, sessionId, proxy, piDir, parent = process.env }) {
	const env = { ...parent, PI_BRIDGE_URL: relayUrl, PI_BRIDGE_TOKEN: token, PI_BRIDGE_SESSION: sessionId, ...(piDir ? { PI_CODING_AGENT_DIR: piDir } : {}) };
	const noProxy = ["127.0.0.1", "localhost", "::1", String(parent.NO_PROXY ?? parent.no_proxy ?? "")].filter(Boolean).join(",");
	if (proxy) {
		env.HTTP_PROXY = proxy;
		env.HTTPS_PROXY = proxy;
		env.http_proxy = proxy;
		env.https_proxy = proxy;
	}
	env.NO_PROXY = noProxy;
	env.no_proxy = noProxy;
	return env;
}

export function spawnPi({ node, cliPath, installRoot, args, cwd, env }) {
	return spawn(node, [cliPath, ...args], {
		cwd,
		env: { ...env, PI_MANAGED_INSTALL_ROOT: installRoot },
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
}

/** 结束 pi 进程；Windows 上连子进程树一起，防御性地兜底。 */
export async function stopPi(child, { graceMs = 5000, platform = process.platform } = {}) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.stdin?.end?.();
	await new Promise((resolve) => {
		const timer = setTimeout(resolve, graceMs);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		if (platform === "win32" && child.pid) spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		else child.kill("SIGKILL");
	}
	catch {}
}

/** 运行 `pi auth …` 命令的环境：指定 Pi 的安装与配置目录，外加可选代理。 */
export function piEnv({ installRoot, piDir, proxy, env = process.env }) {
	return {
		...env,
		...(installRoot ? { PI_MANAGED_INSTALL_ROOT: installRoot } : {}),
		...(piDir ? { PI_CODING_AGENT_DIR: piDir } : {}),
		...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy } : {}),
	};
}

/** `pi auth check --provider google-ai-ultra --json`：pi 自己判断登录是否可用（过期会顺手续期，所以要能走代理）。 */
export async function piAuthStatus({ node, launcherPath, cliPath, installRoot, piDir, proxy, env = process.env, timeoutMs = 60_000 }) {
	const entry = launcherPath ?? cliPath;
	const child = spawn(node, [entry, "auth", "check", "--provider", PROVIDER, "--json"], {
		env: piEnv({ installRoot, piDir, proxy, env }),
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let out = "";
	let err = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	child.stderr.on("data", (chunk) => (err += chunk));
	const code = await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`pi auth check 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回`));
		}, timeoutMs);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (value) => {
			clearTimeout(timer);
			resolve(value);
		});
	});
	const line = out.split(/\r?\n/).map((part) => part.trim()).filter((part) => part.startsWith("{")).at(-1);
	let result = null;
	try {
		result = line ? JSON.parse(line) : null;
	}
	catch {}
	const status = result?.status ?? (code === 0 ? "ready" : "invalid");
	return { status, code, result, stderr: err.trim().slice(-500) };
}
