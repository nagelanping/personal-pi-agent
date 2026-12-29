import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const expandHome = (raw) => {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\"))
    return join(homedir(), trimmed.slice(2));
  return trimmed;
};

// Standalone Node scripts do not get Pi's extension-loader aliases.
export function piHostRoot(env = process.env) {
  const root = expandHome(env.PI_ROOT);
  if (root) return root;
  const pkg = "@earendil-works/pi-coding-agent";
  const explicit = expandHome(env.PI_TEST_HOST_ROOT);
  if (explicit) return join(explicit, pkg);
  const bun = expandHome(env.BUN_INSTALL) || join(homedir(), ".bun");
  const modules = join(bun, "install", "global", "node_modules");
  for (const dir of [modules, ...(env.NODE_PATH?.split(delimiter) ?? [])]) {
    if (dir && existsSync(join(dir, pkg, "dist/index.js"))) return join(dir, pkg);
  }
  throw new Error(`Cannot locate ${pkg}; set PI_ROOT or PI_TEST_HOST_ROOT.`);
}
