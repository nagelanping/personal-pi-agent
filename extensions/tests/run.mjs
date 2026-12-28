// Run all suites with `node extensions/tests/run.mjs`, or append suite names.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// Resolve once before changing cwd so both runtimes use the same Pi install.
const expand = (value) => value?.trim().replace(/^~(?=[\\/]|$)/, () => homedir());
const bunRoot = expand(process.env.BUN_INSTALL) || join(homedir(), ".bun");
const bunHost = join(bunRoot, "install", "global", "node_modules");
// pnpm's Pi launcher exposes its dependency directories through NODE_PATH.
const hostDirs = [bunHost, ...(process.env.NODE_PATH?.split(delimiter) ?? [])];
process.env.PI_TEST_HOST_ROOT = resolve(
  expand(process.env.PI_TEST_HOST_ROOT) ||
  hostDirs.find(dir => dir && existsSync(join(dir, "@earendil-works/pi-coding-agent/dist/index.js"))) ||
  bunHost,
);
const nodeTests = [];
const bunTests = [];
const suites = [
  "standalone",
  "agent-smart-fetch",
  "context-manager",
  "deepseek-search",
  "hashline-apply-patch",
  "image-input",
  "message-editor",
  "pi-codex-native",
  "session-retention",
];
const selected = new Set(process.argv.slice(2));
const extraRuns = [];
for (const extension of selected.size ? selected : suites) {
  if (!suites.includes(extension)) {
    console.error(`Unknown suite: ${extension}. Choose from: ${suites.join(", ")}`);
    process.exit(2);
  }
  if (extension === "message-editor") {
    extraRuns.push([
      process.execPath,
      [
        "--import",
        pathToFileURL(join(root, "message-editor", "resolve-pi.mjs")).href,
        "--test",
        join(root, "message-editor", "editor.test.mjs"),
      ],
    ]);
    continue;
  }
  const dir = join(root, extension === "standalone" ? "" : extension, "tests");
  const files = readdirSync(dir).filter(name => /\.test\.(mjs|ts)$/.test(name)).sort();
  if (!files.length) throw new Error(`No tests found in ${dir}`);
  for (const name of files) {
    const usesBun = name.endsWith(".ts") && extension !== "agent-smart-fetch";
    (usesBun ? bunTests : nodeTests).push(join(dir, name));
  }
}

// Keep test paths as separate arguments even when resolving Bun via PATH.
const bunName = process.platform === "win32" ? "bun.exe" : "bun";
const bunBin = join(bunRoot, "bin", bunName);
const bunProgram = existsSync(bunBin) ? bunBin : bunName;

for (const [program, args] of [
  ...(nodeTests.length ? [[process.execPath, ["--test", ...nodeTests]]] : []),
  ...(bunTests.length ? [[bunProgram, ["test", ...bunTests]]] : []),
  ...extraRuns,
]) {
  const options = { stdio: "inherit", cwd: join(root, "..") };
  let result = spawnSync(program, args, options);
  // Global npm installs expose bun.cmd on PATH, not bun.exe. Avoid a shell.
  if (process.platform === "win32" && program === "bun.exe" && result.error?.code === "ENOENT") {
    for (const dir of process.env.PATH?.split(";") ?? []) {
      if (!dir || !existsSync(join(dir, "bun.cmd"))) continue;
      const exe = join(dir, "node_modules", "bun", "bin", "bun.exe");
      if (!existsSync(exe)) continue;
      result = spawnSync(exe, args, options);
      break;
    }
  }
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
