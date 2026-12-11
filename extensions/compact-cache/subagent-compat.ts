import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const PACKAGE_SOURCE = "npm:@gotgenes/pi-subagents";
const PATCHED_VERSION = "26.0.2";
// SHA-256 of patched src/session/context.ts with LF line endings.
const PATCHED_CONTEXT_HASH =
  "a39db7e08f523ad0bf364ee7f2470dbb1d9abe773ecb629878b4a37d020eead7";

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
      if (!declared && sourceInfo.source !== "cli") continue;

      const srcDir = dirname(sourceInfo.path);
      let manifest: { name?: string; version?: string };
      try {
        manifest = JSON.parse(
          readFileSync(join(srcDir, "..", "package.json"), "utf8"),
        );
      } catch (error) {
        // A CLI command with the same name may not belong to an npm package.
        if (
          !declared &&
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          continue;
        throw error;
      }
      if (
        manifest.name !== "@gotgenes/pi-subagents" ||
        manifest.version !== PATCHED_VERSION
      )
        continue;

      const contextFile = join(srcDir, "session", "context.ts");
      const context = readFileSync(contextFile, "utf8").replaceAll(
        "\r\n",
        "\n",
      );
      const hash = createHash("sha256").update(context).digest("hex");
      if (hash !== PATCHED_CONTEXT_HASH) {
        throw new Error(
          `compact-cache: @gotgenes/pi-subagents ${manifest.version} context patch not detected. ` +
            "Do not use inherit_context until the patch is applied and Pi reloaded. " +
            "See extensions/compact-cache/README.md.",
        );
      }
    }
  });
}
