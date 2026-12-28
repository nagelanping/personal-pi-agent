import type { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const REVISION = "dac9040e408c92aae5d375cd3218af31748d8146";
const SOURCE = "https://github.com/luan/agents";

interface Runtime {
	agentDir: string;
	moduleDir: string;
	override: string | undefined;
	platform: NodeJS.Platform;
	spawn: typeof spawn;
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

async function install(runtime: Runtime, root: string, binary: string): Promise<string> {
	await mkdir(root, { recursive: true });
	const args = ["install", "--git", SOURCE, "--rev", REVISION, "--root", root, "--locked", "web-run"];
	const cargo = runtime.spawn("cargo", args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
	let tail = "";
	cargo.stderr.setEncoding("utf8").on("data", (text: string) => {
		tail = (tail + text).slice(-8_000);
	});
	const [code, signal] = await once(cargo, "close").catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		throw new Error("cargo was not found. Install Rust from https://rustup.rs or set PI_CODEX_WEB_RUN_BIN.");
	});
	if (code !== 0) throw new Error(`cargo install web-run failed (${signal ?? code}): ${tail.trim()}`);
	if (!accessibleFile(binary)) throw new Error(`cargo install did not produce ${binary}`);
	return binary;
}

// Share in-flight installs across extension reloads, not across different agent directories.
const key = Symbol.for("pi-codex-native/web-run/installs");
const host = globalThis as typeof globalThis & { [key]?: Map<string, Promise<string>> };

export async function ensureWebRun(runtime: Runtime, onBuild?: (message: string) => void): Promise<string> {
	if (runtime.override !== undefined) {
		const path = runtime.override.trim();
		if (!path) throw new Error("PI_CODEX_WEB_RUN_BIN is set but empty");
		if (!accessibleFile(path)) throw new Error(`PI_CODEX_WEB_RUN_BIN is not executable: ${path}`);
		return resolve(path);
	}

	const name = runtime.platform === "win32" ? "web-run.exe" : "web-run";
	const root = join(runtime.agentDir, "native", "web-run", REVISION);
	const binary = join(root, "bin", name);
	if (accessibleFile(binary)) return binary;
	const local = checkoutBinary(runtime.moduleDir, name);
	if (local) return local;

	const installs = host[key] ??= new Map<string, Promise<string>>();
	const pending = installs.get(binary);
	if (pending) return pending;
	const build = Promise.resolve().then(() => {
		onBuild?.("Building web-run (first use); this takes a minute.");
		return install(runtime, root, binary);
	});
	installs.set(binary, build);
	try {
		return await build;
	} finally {
		installs.delete(binary);
	}
}
