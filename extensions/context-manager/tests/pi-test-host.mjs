import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { piHostRoot } from "../pi-host.mjs";

const hostDist = join(piHostRoot(), "dist");
export const hostModuleURL = (path) => pathToFileURL(join(hostDist, path)).href;
