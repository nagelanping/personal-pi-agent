// Run all suites with `node extensions/tests/run.mjs`, or append suite names.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// Resolve once before changing cwd so both runtimes use the same Pi install.
const expand = (value) => value?.trim().replace(/^~(?=[\\/]|$)/, () => homedir());
const bunRoot = expand(process.env.BUN_INSTALL) || join(homedir(), ".bun");
process.env.PI_TEST_HOST_ROOT = resolve(
  expand(process.env.PI_TEST_HOST_ROOT) || join(bunRoot, "install", "global", "node_modules"),
);
const nodeTests = [];
const bunTests = [];
const suites = ["standalone", "agent-smart-fetch", "context-manager", "hashline-apply-patch", "pi-codex-native"];
const selected = new Set(process.argv.slice(2));
for (const extension of selected.size ? selected : suites) {
  if (!suites.includes(extension)) {
    console.error(`Unknown suite: ${extension}. Choose from: ${suites.join(", ")}`);
    process.exit(2);
  }
  const dir = join(root, extension === "standalone" ? "" : extension, "tests");
  const files = readdirSync(dir).filter(name => /\.test\.(mjs|ts)$/.test(name)).sort();
  if (!files.length) throw new Error(`No tests found in ${dir}`);
  for (const name of files) {
    const usesBun = name.endsWith(".ts") && extension !== "agent-smart-fetch";
    (usesBun ? bunTests : nodeTests).push(join(dir, name));
  }
}

for (const [program, flag, files] of [[process.execPath, "--test", nodeTests], ["bun", "test", bunTests]]) {
  if (!files.length) continue; // An empty file list triggers repository-wide discovery.
  const result = spawnSync(program, [flag, ...files], { stdio: "inherit", cwd: join(root, "..") });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
