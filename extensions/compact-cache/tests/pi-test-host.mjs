import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const nodeModules =
  process.env.PI_TEST_HOST_ROOT ??
  join(homedir(), ".bun", "install", "global", "node_modules");
const hostDist = join(
  nodeModules,
  "@earendil-works",
  "pi-coding-agent",
  "dist",
);

export const hostModuleURL = (path) => pathToFileURL(join(hostDist, path)).href;
