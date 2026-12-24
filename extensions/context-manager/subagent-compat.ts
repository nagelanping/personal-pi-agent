import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const PACKAGE_SOURCE = "npm:@gotgenes/pi-subagents";
// Supported versions and SHA-256 of patched src/session/context.ts with LF line endings.
const PATCHED_CONTEXTS: Record<string, string> = {
  "26.0.2": "a39db7e08f523ad0bf364ee7f2470dbb1d9abe773ecb629878b4a37d020eead7",
  "27.0.0": "a39db7e08f523ad0bf364ee7f2470dbb1d9abe773ecb629878b4a37d020eead7",
};

export function registerSubagentPatchCheck(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    // Commands remain registered even when the session restricts its tools.
    for (const { name, source, sourceInfo } of pi.getCommands()) {
      if (
        source !== "extension" ||
        !/^subagents:settings(?::\d+)?$/.test(name) ||
        !sourceInfo
      )
        continue;
      const declared =
        sourceInfo.source === PACKAGE_SOURCE ||
        sourceInfo.source.startsWith(`${PACKAGE_SOURCE}@`);
      if (!sourceInfo.path) continue;

      const srcDir = dirname(sourceInfo.path);
      let manifest: { name?: string; version?: string };
      try {
        manifest = JSON.parse(
          readFileSync(join(srcDir, "..", "package.json"), "utf8"),
        );
      } catch (error) {
        // An unrelated command with the same name may not belong to an npm package.
        if (
          !declared &&
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "ENOTDIR")
        )
          continue;
        throw error;
      }
      if (manifest.name !== "@gotgenes/pi-subagents") {
        if (declared)
          throw new Error(
            `context-manager: command ${name} declares ${PACKAGE_SOURCE} but its package is ${String(manifest.name)}.`,
          );
        continue;
      }

      const version = manifest.version ?? "unknown";
      const expectedHash = PATCHED_CONTEXTS[version];
      if (!expectedHash) {
        throw new Error(
          `context-manager: @gotgenes/pi-subagents ${version} is not supported. ` +
            "Do not use inherit_context until a patch for this version is added to " +
            "extensions/context-manager/compat/ and context-manager is reloaded. " +
            "See extensions/context-manager/README.md.",
        );
      }

      const contextFile = join(srcDir, "session", "context.ts");
      const context = readFileSync(contextFile, "utf8").replaceAll(
        "\r\n",
        "\n",
      );
      const hash = createHash("sha256").update(context).digest("hex");
      if (hash !== expectedHash) {
        throw new Error(
          `context-manager: @gotgenes/pi-subagents ${version} context patch not detected. ` +
            "Do not use inherit_context until the patch is applied and Pi reloaded. " +
            "See extensions/context-manager/README.md.",
        );
      }
    }
  });
}
