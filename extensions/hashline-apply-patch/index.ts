/*
 * Patch syntax and matching derived from OpenAI Codex apply_patch.
 * Copyright 2025 OpenAI. SPDX-License-Identifier: Apache-2.0
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { executePatch, hasHashlineRead } from "./execute.ts";

export { executePatch } from "./execute.ts";
export { parsePatch } from "./patch.ts";
export { planPatch } from "./plan.ts";

/** The no-environment-ID grammar used by Codex's OpenAI custom tool. */
const APPLY_PATCH_LARK_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

const name = "apply_patch";

export default function hashlineApplyPatch(pi: ExtensionAPI): void {
  pi.registerTool({
    name,
    // Pi maps the raw Responses custom tool input to this single string property.
    parameters: Type.Object({ input: Type.String() }, { additionalProperties: false }),
    constrainedSampling: {
      type: "grammar",
      variants: { openai_lark: APPLY_PATCH_LARK_GRAMMAR },
    },
    executionMode: "sequential",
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
      "Apply a native Codex patch as plain text. In FREEFORM mode send the patch directly, without JSON. Use ordinary file contents, without hashline row prefixes. Supports Codex context matching, Add/Move overwrites and sequential changes to the same path. Returns live hashline diff anchors. Existing files support per-path undo_last_change; new file creation does not. All changes are preflighted, but execution is not a multi-file transaction. Delete/Move of a symlink source and writes involving multiple hardlink aliases are refused.",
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
      /(?:^|\/)(?:gpt|deepseek)(?:$|[^a-z0-9])/i.test(model.id) &&
      active.includes("read") &&
      hasHashlineRead(pi.getAllTools());
    if (eligible && !active.includes(name))
      pi.setActiveTools([...active, name]);
    else if (!eligible && active.includes(name))
      pi.setActiveTools(active.filter((other) => other !== name));
  };
  pi.on("session_start", (_event, ctx) => sync(ctx));
  pi.on("model_select", (event, ctx) => sync(ctx, event.model));
  pi.on("before_agent_start", (_event, ctx) => sync(ctx));
}
