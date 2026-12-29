import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, sliceByColumn, truncateToWidth } from "@earendil-works/pi-tui";

const maxBytes = 512 * 1024;
const maxUntracked = 64;
const diffArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"];

/** Keep the index and the worktree separate, even if their changes cancel relative to HEAD. */
export async function collectDiff(cwd: string, signal?: AbortSignal): Promise<string[]> {
	const timeout = AbortSignal.timeout(20_000);
	const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const env = { ...process.env, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" };
	const flags = ["--no-pager", "--no-optional-locks", "-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false",
		"-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "-c", "core.quotePath=false"];
	function git(args: string[], allowOne = false, limit = maxBytes): Promise<{ text: string; truncated: boolean }> {
		return new Promise((done, reject) => {
			const child = execFile("git", [...flags, ...args], {
				cwd, env, signal: cancel, maxBuffer: limit, encoding: "buffer", windowsHide: true,
			}, (error, stdout, stderr) => {
				const truncated = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && stdout.length >= limit;
				if (error && !truncated && !(allowOne && error.code === 1 && !stderr.length)) {
					const message = cancel.aborted ? "Git diff cancelled or timed out." : stderr.toString() || error.message;
					reject(new Error(replaceControlCharacters(message).slice(0, 300)));
				} else done({ text: stdout.toString(), truncated });
			});
			child.stdin?.end();
		});
	}

	const root = await git(["rev-parse", "--show-toplevel"]);
	if (root.truncated || root.text.includes("\uFFFD")) throw new Error("Cannot decode Git worktree root.");
	cwd = root.text.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
	// Git can otherwise execute clean/process filters while reading a worktree,
	// even with --no-ext-diff. Disable each driver for this invocation only.
	const filters = await git(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"], true);
	if (filters.truncated || filters.text.includes("\uFFFD")) throw new Error("Cannot read Git filter configuration safely.");
	const drivers = new Set(filters.text.split("\0").filter(Boolean).map(key => key.slice(0, key.lastIndexOf("."))));
	for (const driver of drivers) {
		if (driver.includes("=")) throw new Error("Unsupported Git filter name.");
		flags.push("-c", `${driver}.clean=`, "-c", `${driver}.process=`, "-c", `${driver}.required=false`);
	}
	const [staged, unstaged, untracked] = await Promise.all([
		git([...diffArgs, "--cached", "--"]), git([...diffArgs, "--"]), git(["ls-files", "--others", "--exclude-standard", "-z"]),
	]);
	const rows: string[] = [];
	function section(label: string, result: typeof staged) {
		if (!result.text && !result.truncated) return;
		if (label) rows.push(label);
		for (const row of result.text.replace(/\r?\n$/, "").split(/\r?\n/)) {
			if (rows.length >= 16000) break;
			rows.push(replaceControlCharacters(row.replaceAll("\t", "    ")));
		}
		if (result.truncated) rows.push("[Diff truncated at 512 KiB]");
	}
	section("Staged", staged);
	section("Unstaged", unstaged);
	const paths = untracked.text.split("\0").slice(0, -1).filter(path => !path.endsWith("/"));
	if (paths.length) rows.push("Untracked");
	let remaining = maxBytes;
	let count = 0;
	for (const path of paths) {
		if (remaining <= 0 || count >= maxUntracked || rows.length >= 16000) break;
		count++;
		try {
			if (path.includes("\uFFFD")) throw new Error("Undecodable path");
			const info = await lstat(resolve(cwd, path));
			if (!(info.isFile() || info.isSymbolicLink()) || info.size > remaining) throw new Error("Not a small file");
			// Read-only diff: avoid CRLF warnings on stderr masking a valid exit-1 patch.
			const patch = await git(["-c", "core.safecrlf=false", ...diffArgs, "--no-index", "--", "/dev/null", path === "-" ? "./-" : path], true);
			remaining -= Buffer.byteLength(patch.text);
			section("", patch);
		} catch {
			cancel.throwIfAborted();
			rows.push(`[Skipped large, special or unreadable file: ${replaceControlCharacters(path)}]`);
		}
	}
	if (count < paths.length || untracked.truncated || rows.length >= 16000) rows.push("[More changes omitted. Use git diff or git status for details.]");
	return rows;
}

export async function openDiff(ctx: ExtensionContext): Promise<void> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return ctx.ui.notify("/diff needs an interactive terminal.", "warning");
	let rows: string[];
	try {
		rows = await collectDiff(ctx.cwd, ctx.signal);
	} catch (error) {
		return ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
	}
	if (!rows.length) return ctx.ui.notify("No uncommitted changes.", "info");
	await ctx.ui.custom<void>((tui, theme, _keys, done) => {
		let top = 0, left = 0;
		const page = () => Math.max(1, tui.terminal.rows - 6);
		return {
			render(width) {
				top = Math.max(0, Math.min(top, rows.length - page()));
				const header = `Git diff  ${top + 1}–${Math.min(top + page(), rows.length)}/${rows.length}`;
				const result = [theme.fg("accent", truncateToWidth(header, width))];
				for (const line of rows.slice(top, top + page())) {
					const color = line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved"
						: /^(diff --git |@@|Staged$|Unstaged$|Untracked$)/.test(line) ? "accent" : line.startsWith("[") ? "warning" : "text";
					result.push(theme.fg(color, sliceByColumn(line, left, width, true)));
				}
				result.push(theme.fg("dim", truncateToWidth("↑↓ scroll · ←→ pan · PgUp/PgDn · Home/End · q close", width)));
				return result;
			},
			invalidate() {},
			handleInput(key) {
				if (key === "q" || matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) return done();
				if (matchesKey(key, "up") || key === "k") top--;
				if (matchesKey(key, "down") || key === "j") top++;
				if (matchesKey(key, "pageUp")) top -= page();
				if (matchesKey(key, "pageDown") || key === " ") top += page();
				if (matchesKey(key, "left")) left = Math.max(0, left - 12);
				if (matchesKey(key, "right")) left += 12;
				if (matchesKey(key, "home")) top = left = 0;
				if (matchesKey(key, "end")) top = rows.length;
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: { width: "96%", anchor: "center" } });
}
