import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const expandHome = (raw) => {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\"))
    return join(homedir(), trimmed.slice(2));
  return trimmed;
};

const bunInstall = expandHome(process.env.BUN_INSTALL) || join(homedir(), ".bun");
const nodeModules =
  expandHome(process.env.PI_TEST_HOST_ROOT) ||
  join(bunInstall, "install", "global", "node_modules");
const hostDist = join(
  nodeModules,
  "@earendil-works",
  "pi-coding-agent",
  "dist",
);

export const hostModuleURL = (path) => pathToFileURL(join(hostDist, path)).href;
