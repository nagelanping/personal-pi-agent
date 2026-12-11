import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const hostNodeModules = process.env.PI_TEST_HOST_ROOT ?? join(homedir(), ".bun", "install", "global", "node_modules");
export const piRoot = resolve(process.env.PI_ROOT ?? join(hostNodeModules, "@earendil-works", "pi-coding-agent"));

export function importPi(path) {
  return import(pathToFileURL(join(piRoot, path)).href);
}
