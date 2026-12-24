import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = pathToFileURL(
  realpathSync(
    process.env.PI_EDIT_PACKAGE ??
      `${homedir()}/.bun/install/global/node_modules/@earendil-works/pi-coding-agent`,
  ) + "/",
);
const bridge = JSON.stringify(new URL("./host.mjs", import.meta.url).href);
const files = {
  "dist/cli.js": ["8189b66abc4f9f431dbb70941dcba690d76d040de1fbfff212886be35a53639d"],
  "dist/core/session-manager.js": [
    "f1462173fd279b6761716fa20d9b89a4a159a864cbec389ff3c85ede1151b4cf",
    ["appendContextEdit(targetId, replacement) {", "appendContextEdit(targetId, replacement, editSource) {"],
    [
      "replacement: normalizedReplacement,",
      `replacement: normalizedReplacement,
            ...(editSource === "message-editor/v1" ? { source: editSource } : {}),`,
    ],
  ],
  "dist/core/agent-session.js": [
    "42588b99d34df4d394907941e724936febcbd54d71eb63d3518c05bbfba545ec",
    [
      "const ctx = this._extensionRunner.createCommandContext();",
      `const ctx = this._extensionRunner.createCommandContext();
        if (command.name === "edit" && ctx.mode === "tui") attachMessageEditor(this, ctx, command);`,
    ],
    [
      "export class AgentSession {",
      `import {attachMessageEditor} from ${bridge};\nexport class AgentSession {`,
    ],
  ],
  "dist/modes/interactive/interactive-mode.js": [
    "8122e534ea881666df0c9f4451fb9c5bf65c7455f5c4ec6b0fe3c937fcbd100a",
    [
      "export class InteractiveMode {",
      `import {bindMessageEditor, displayEntries} from ${bridge};\nexport class InteractiveMode {`,
    ],
    [
      "async bindCurrentSessionExtensions() {",
      "async bindCurrentSessionExtensions() {\n        bindMessageEditor(this);",
    ],
    [
      "renderSessionEntries(entries, options = {}) {",
      "renderSessionEntries(entries, options = {}) {\n        entries = displayEntries(this.sessionManager, entries);",
    ],
  ],
};

// Validate all inputs before evaluating any Pi code. Only the exact file URLs
// below can receive replacement source; no hooks are inherited by subprocesses.
export function install() {
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  if (
    process.versions.node.split(".")[0] !== "26" ||
    pkg.name !== "@earendil-works/pi-coding-agent" ||
    pkg.version !== "1.11.0"
  )
    throw Error("pi-edit 需要 Node 26 和 Pi 1.11.0");
  const patches = new Map();
  for (const [path, [digest, ...changes]] of Object.entries(files)) {
    const url = new URL(path, root);
    let source = readFileSync(url, "utf8");
    if (createHash("sha256").update(source).digest("hex") !== digest)
      throw Error(`pi-edit 文件版本不匹配：${path}`);
    for (const [from, to] of changes) {
      if (source.split(from).length !== 2) throw Error(`pi-edit 无法唯一定位：${path} ${from}`);
      source = source.replace(from, () => to);
    }
    patches.set(url.href, source);
  }
  registerHooks({
    load(url, context, next) {
      if (!patches.has(url)) return next(url, context);
      return { shortCircuit: true, format: "module", source: patches.get(url) };
    },
  });
  return new URL("dist/cli.js", root);
}
if (import.meta.main) {
  const cli = install();
  process.argv[1] = fileURLToPath(cli);
  await import(cli.href);
}
