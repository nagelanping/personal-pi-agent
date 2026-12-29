import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const expand = value => value?.trim().replace(/^~(?=[\\/]|$)/, () => homedir());
function findHost() {
  const root = expand(process.env.PI_ROOT);
  if (root) return root;
  const pkg = "@earendil-works/pi-coding-agent";
  const modules = expand(process.env.PI_TEST_HOST_ROOT);
  if (modules) return join(modules, pkg);
  // Match the shared test runner, including pnpm's Pi launcher on Windows.
  const bun = expand(process.env.BUN_INSTALL) || join(homedir(), ".bun");
  for (const dir of [join(bun, "install", "global", "node_modules"), ...(process.env.NODE_PATH?.split(delimiter) ?? [])]) {
    if (dir && existsSync(join(dir, pkg, "dist/index.js"))) return join(dir, pkg);
  }
  throw new Error(`Cannot locate ${pkg}; set PI_ROOT or PI_TEST_HOST_ROOT.`);
}

export const piRoot = resolve(findHost());

export function importPi(path) {
  return import(pathToFileURL(join(piRoot, path)).href);
}
