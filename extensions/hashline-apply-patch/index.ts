/*
 * Patch syntax and matching derived from OpenAI Codex apply_patch.
 * Copyright 2025 OpenAI. SPDX-License-Identifier: Apache-2.0
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createApplyPatchTool } from "../../npm/node_modules/pi-gpt-enhance/src/apply-patch-tool.ts";
import { executePatch, hasHashlineRead } from "./execute.ts";

export { executePatch } from "./execute.ts";
export { parsePatch } from "./patch.ts";
export { planPatch } from "./plan.ts";

export default function hashlineApplyPatch(pi: ExtensionAPI): void {
  const tool = createApplyPatchTool();
  pi.registerTool({
    ...tool,
    label: "Hashline Apply Patch",
    defaultActive: false,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    reachesTools: () => ["read"],
    description:
      "Apply a native Codex patch as FREEFORM text, not JSON. Use ordinary file contents, without hashline row prefixes. Supports Codex context matching, Add/Move overwrites and sequential changes to the same path. Returns live hashline diff anchors. Existing files support per-path undo_last_change; new file creation does not. All changes are preflighted, but execution is not a multi-file transaction. Delete/Move of a symlink source and writes involving multiple hardlink aliases are refused.",
    promptGuidelines: [
      "Use apply_patch for normal code changes: submit native *** Begin Patch / *** End Patch syntax and plain text, not hashline row prefixes. Its returned +/space diff anchors can be used by hashline tools.",
    ],
    async execute(_id, { input }, signal, _onUpdate, ctx) {
      return executePatch(input, ctx, signal);
    },
  });
  const sync = (ctx: ExtensionContext, model = ctx.model) => {
    const active = pi.getActiveTools();
    const eligible =
      model !== undefined &&
      (model.api === "openai-responses" ||
        model.api === "openai-codex-responses") &&
      /^(?:openai\/)?gpt-/.test(model.id) &&
      active.includes("read") &&
      hasHashlineRead(pi.getAllTools());
    if (eligible && !active.includes(tool.name))
      pi.setActiveTools([...active, tool.name]);
    else if (!eligible && active.includes(tool.name))
      pi.setActiveTools(active.filter((name) => name !== tool.name));
  };
  pi.on("session_start", (_event, ctx) => sync(ctx));
  pi.on("model_select", (event, ctx) => sync(ctx, event.model));
  pi.on("before_agent_start", (_event, ctx) => sync(ctx));
}
