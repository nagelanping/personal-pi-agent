import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensureWebRun } from "./resolve-binary.ts";
import { safeText } from "../../ui/terminal-text.ts";
import type { WebRunParameters } from "./schema.ts";

const MAX_DIAGNOSTIC_CHARS = 8_192;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;

export function resolveWebRunBinary(hooks?: { onBuild?(message: string): void; signal?: AbortSignal }): Promise<string> {
	return ensureWebRun({
		agentDir: getAgentDir(),
		moduleDir: fileURLToPath(new URL(".", import.meta.url)),
		override: process.env.PI_CODEX_WEB_RUN_BIN,
		platform: process.platform,
		spawn,
		signal: hooks?.signal,
	}, hooks?.onBuild);
}

export function boundedWebRunDiagnostic(value: string): string {
	const normalized = safeText(value).trim();
	return normalized.length <= MAX_DIAGNOSTIC_CHARS ? normalized : `${normalized.slice(0, MAX_DIAGNOSTIC_CHARS)}…`;
}

export function runWebRunBinary(binary: string, input: WebRunParameters, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const request = JSON.stringify(input);
		const child = spawn(binary, ["-"], {
			// Without HOME the Rust client otherwise looks for auth.json under the project cwd.
			env: { ...process.env, PI_CODING_AGENT_DIR: getAgentDir() },
			stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal,
		});
		let stdout = "";
		let stdoutBytes = 0;
		let stderr = "";
		let settled = false;
		const finish = (callback: () => void) => {
			if (!settled) {
				settled = true;
				callback();
			}
		};
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (settled) return;
			stdoutBytes += Buffer.byteLength(chunk);
			if (stdoutBytes > MAX_STDOUT_BYTES) {
				child.kill();
				finish(() => reject(new Error(`web_run stdout exceeded ${MAX_STDOUT_BYTES} bytes`)));
			} else stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < MAX_DIAGNOSTIC_CHARS + 1) stderr += chunk;
		});
		child.on("error", (error) => finish(() => reject(error)));
		child.on("close", (code) =>
			finish(() =>
				code === 0
					? resolve(stdout)
					: reject(new Error(boundedWebRunDiagnostic(stderr) || `web_run exited with code ${code ?? "unknown"}`)),
			),
		);
		child.stdin.on("error", (error) => {
			child.kill();
			finish(() => reject(error));
		});
		child.stdin.end(request);
	});
}
