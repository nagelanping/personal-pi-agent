// Run with `node extensions/tests/run.mjs` on Windows or Linux.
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
for (const extension of ["", "agent-smart-fetch", "context-manager", "hashline-apply-patch", "pi-codex-native"]) {
  const dir = join(root, extension, "tests");
  for (const name of readdirSync(dir).sort()) {
    if (!/\.test\.(mjs|ts)$/.test(name)) continue;
    const usesBun = name.endsWith(".ts") && extension !== "agent-smart-fetch";
    (usesBun ? bunTests : nodeTests).push(join(dir, name));
  }
}

for (const [program, args] of [[process.execPath, ["--test", ...nodeTests]], ["bun", ["test", ...bunTests]]]) {
  const result = spawnSync(program, args, { stdio: "inherit", cwd: join(root, "..") });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
