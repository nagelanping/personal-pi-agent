import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const PACKAGE_SOURCE = "npm:@gotgenes/pi-subagents";
// Patched src/session files, normalized to LF before hashing.
const context = "a39db7e08f523ad0bf364ee7f2470dbb1d9abe773ecb629878b4a37d020eead7";
const patches: Record<string, Record<string, string>> = {
  "26.0.2": { context },
  "27.0.0": { context, prompts: "33ac08a2bf99c00bdd17e492fa303070ec185316ab9940b3a44127d1f1f6486f" },
  "27.0.1": { context },
  "28.0.0": { context },
  "29.0.0": { context },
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
      if (!Object.hasOwn(patches, version)) {
        throw new Error(
          `context-manager: @gotgenes/pi-subagents ${version} is not supported. ` +
            "Do not use inherit_context until a patch for this version is added to " +
            "extensions/context-manager/compat/ and context-manager is reloaded. " +
            "See extensions/context-manager/README.md.",
        );
      }

      for (const [file, expected] of Object.entries(patches[version])) {
        const code = readFileSync(join(srcDir, "session", `${file}.ts`), "utf8").replaceAll("\r\n", "\n");
        if (createHash("sha256").update(code).digest("hex") === expected) continue;
        throw new Error(
          `context-manager: @gotgenes/pi-subagents ${version} ${file} patch not detected. ` +
            (file === "context" ? "Do not use inherit_context. " : "Children may inherit stale parent model and skills. ") +
            "Apply the matching patch and restart Pi. " +
            "See extensions/context-manager/README.md.",
        );
      }
    }
  });
}
