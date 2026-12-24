// Resolve only Pi's host packages from the local Bun installation during Node tests.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
const parentURL = pathToFileURL(`${homedir()}/.bun/install/global/package.json`).href;
registerHooks({
  resolve(specifier, context, next) {
    return next(specifier, specifier.startsWith("@earendil-works/") ? { ...context, parentURL } : context);
  },
});
