// Run with `node extensions/tests/run.mjs` on Windows or Linux.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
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
