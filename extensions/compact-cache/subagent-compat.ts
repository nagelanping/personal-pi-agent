import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PACKAGE_SOURCE = "npm:@gotgenes/pi-subagents";
const PATCHED_VERSION = "26.0.2";
// SHA-256 of src/session/context.ts after applying the patch in compat/.
const PATCHED_CONTEXT_HASH =
  "6093d8c27254efaac3d93a2ba94d404ec31dc762691b0c921ae4941d1399480e";

export function registerSubagentPatchCheck(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    const provider = pi.getAllTools().find(({ name, sourceInfo: { source } }) =>
      name === "subagent" &&
      (source === PACKAGE_SOURCE || source.startsWith(`${PACKAGE_SOURCE}@`)),
    );
    if (!provider) return;

    const srcDir = dirname(provider.sourceInfo.path);
    const manifest = join(srcDir, "..", "package.json");
    const { version } = JSON.parse(readFileSync(manifest, "utf8"));
    if (version !== PATCHED_VERSION) return;

    const contextFile = join(srcDir, "session", "context.ts");
    const hash = createHash("sha256").update(readFileSync(contextFile)).digest("hex");
    if (hash !== PATCHED_CONTEXT_HASH) {
      throw new Error(
        `compact-cache: @gotgenes/pi-subagents ${version} context patch not detected. ` +
        "Do not use inherit_context until the patch is applied and Pi reloaded. " +
        "See extensions/compact-cache/README.md.",
      );
    }
  });
}
