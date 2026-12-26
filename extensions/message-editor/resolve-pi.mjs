// Resolve Pi's host packages from PI_TEST_HOST_ROOT, BUN_INSTALL, or the default Bun global dir.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";

const expand = (value) => value?.trim().replace(/^~(?=[\\/]|$)/, () => homedir());
const bunRoot = expand(process.env.BUN_INSTALL) || join(homedir(), ".bun");
const hostRoot = expand(process.env.PI_TEST_HOST_ROOT) || join(bunRoot, "install", "global", "node_modules");
const parentURL = pathToFileURL(join(hostRoot, "_placeholder.js")).href;
registerHooks({
  resolve(specifier, context, next) {
    // Let host packages resolve their own dependencies (pnpm keeps them isolated).
    if (!specifier.startsWith("@earendil-works/") || context.parentURL?.includes("/node_modules/"))
      return next(specifier, context);
    return next(specifier, { ...context, parentURL });
  },
});
