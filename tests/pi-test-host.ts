import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// PI_TEST_HOST_ROOT points to the host's node_modules directory.
const hostRoot =
  process.env.PI_TEST_HOST_ROOT ??
  join(homedir(), ".bun", "install", "global", "node_modules");

export const hostModuleURL = (path: string) =>
  pathToFileURL(join(hostRoot, path)).href;

export const [ai, host, tui, diff, typebox] = await Promise.all([
  import(hostModuleURL("@earendil-works/pi-ai/dist/index.js")),
  import(hostModuleURL("@earendil-works/pi-coding-agent/dist/index.js")),
  import(hostModuleURL("@earendil-works/pi-tui/dist/index.js")),
  import(hostModuleURL("diff/libesm/index.js")),
  import(hostModuleURL("typebox/build/index.mjs")),
]);

export const extensionPaths = [
  fileURLToPath(new URL("../npm/node_modules/pi-hashline-edit-pro/index.ts", import.meta.url)),
  fileURLToPath(new URL("../extensions/hashline-apply-patch.ts", import.meta.url)),
];
