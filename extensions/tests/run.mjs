// Run all suites with `node extensions/tests/run.mjs`, or append suite names.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// Resolve once before changing cwd so both runtimes use the same Pi install.
const expand = (value) => value?.trim().replace(/^~(?=[\\/]|$)/, () => homedir());
const bunRoot = expand(process.env.BUN_INSTALL) || join(homedir(), ".bun");
process.env.PI_TEST_HOST_ROOT = resolve(
  expand(process.env.PI_TEST_HOST_ROOT) || join(bunRoot, "install", "global", "node_modules"),
);
const nodeTests = [];
const bunTests = [];
const suites = [
  "standalone",
  "agent-smart-fetch",
  "context-manager",
  "hashline-apply-patch",
  "message-editor",
  "pi-codex-native",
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

const bunBin = join(bunRoot, "bin", process.platform === "win32" ? "bun.exe" : "bun");
const bunProgram = existsSync(bunBin) ? bunBin : "bun";
const bunNeedsShell = process.platform === "win32" && bunProgram === "bun";

for (const [program, args, shell] of [
  ...(nodeTests.length ? [[process.execPath, ["--test", ...nodeTests], false]] : []),
  ...(bunTests.length ? [[bunProgram, ["test", ...bunTests], bunNeedsShell]] : []),
  ...extraRuns.map(([program, args]) => [program, args, false]),
]) {
  const result = spawnSync(program, args, { stdio: "inherit", cwd: join(root, ".."), shell });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
