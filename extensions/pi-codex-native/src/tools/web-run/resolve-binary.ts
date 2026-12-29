import type { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expandLocalPath } from "../../local-path.ts";

const REVISION = "dac9040e408c92aae5d375cd3218af31748d8146";
const SOURCE = "https://github.com/luan/agents";

interface Runtime {
	agentDir: string;
	moduleDir: string;
	override: string | undefined;
	platform: NodeJS.Platform;
	spawn: typeof spawn;
	signal?: AbortSignal | undefined;
}

function accessibleFile(path: string, mode = constants.X_OK): boolean {
	try {
		accessSync(path, mode);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function checkoutBinary(start: string, name: string): string | undefined {
	for (let dir = resolve(start); ; dir = dirname(dir)) {
		if (
			accessibleFile(join(dir, "Cargo.toml"), constants.R_OK) &&
			accessibleFile(join(dir, "crates", "web-run", "Cargo.toml"), constants.R_OK)
		) {
			for (const profile of ["release", "debug"]) {
				const path = join(dir, "target", profile, name);
				if (accessibleFile(path)) return path;
			}
			throw new Error(`web-run is not built in ${dir}. Run cargo build --release -p web-run`);
		}
		if (dirname(dir) === dir) return undefined;
	}
}

const toolchainHint = "Install a Rust toolchain from https://rustup.rs or set PI_CODEX_WEB_RUN_BIN.";

async function runBuildCommand(runtime: Runtime, root: string, command: string, args: string[]): Promise<void> {
	const probe = args[0] === "--version";
	runtime.signal?.throwIfAborted();
	const child = runtime.spawn(command, args, {
		// Don't pick up a project's rust-toolchain.toml or .cargo/config.toml at startup.
		cwd: root, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		signal: runtime.signal, timeout: probe ? 10_000 : 15 * 60_000,
	});
	let tail = "";
	child.stderr.setEncoding("utf8").on("data", (text: string) => {
		tail = (tail + text).slice(-8_000);
	});
	const [code, signal] = await once(child, "close").catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		throw new Error(`${command} was not found. ${toolchainHint}`);
	});
	if (code === 0) return;
	if (probe) throw new Error(`${command} --version failed (${signal ?? code}). ${toolchainHint} ${tail.trim()}`);
	throw new Error(`cargo install web-run failed (${signal ?? code}): ${tail.trim()}`);
}

async function install(runtime: Runtime, root: string, binary: string, onBuild?: (message: string) => void): Promise<string> {
	await mkdir(root, { recursive: true });
	// rustup can put both proxies on PATH without installing a usable toolchain.
	await runBuildCommand(runtime, root, "cargo", ["--version"]);
	await runBuildCommand(runtime, root, process.env.RUSTC || "rustc", ["--version"]);
	onBuild?.("Building web-run (first use); this takes a minute.");
	await runBuildCommand(runtime, root, "cargo", ["install", "--git", SOURCE, "--rev", REVISION, "--root", root, "--locked", "web-run"]);
	if (!accessibleFile(binary)) throw new Error(`cargo install did not produce ${binary}`);
	return binary;
}

// Share in-flight installs across extension reloads, not across different agent directories.
const key = Symbol.for("pi-codex-native/web-run/installs");
const host = globalThis as typeof globalThis & { [key]?: Map<string, Promise<string>> };

export async function ensureWebRun(runtime: Runtime, onBuild?: (message: string) => void): Promise<string> {
	if (runtime.override !== undefined) {
		const override = runtime.override.trim();
		if (!override) throw new Error("PI_CODEX_WEB_RUN_BIN is set but empty");
		const path = runtime.platform === "win32" ? expandLocalPath(override, runtime.platform) : override;
		if (!accessibleFile(path)) throw new Error(`PI_CODEX_WEB_RUN_BIN is not executable: ${path}`);
		return resolve(path);
	}

	const name = runtime.platform === "win32" ? "web-run.exe" : "web-run";
	const root = resolve(runtime.agentDir, "native", "web-run", REVISION);
	const binary = join(root, "bin", name);
	if (accessibleFile(binary)) return binary;
	const local = checkoutBinary(runtime.moduleDir, name);
	if (local) return local;

	const installs = host[key] ??= new Map<string, Promise<string>>();
	const pending = installs.get(binary);
	if (pending) return pending;
	const build = install(runtime, root, binary, onBuild);
	installs.set(binary, build);
	try {
		return await build;
	} finally {
		installs.delete(binary);
	}
}
