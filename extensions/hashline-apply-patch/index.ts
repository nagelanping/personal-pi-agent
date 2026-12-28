/*
 * Patch syntax and matching derived from OpenAI Codex apply_patch.
 * Copyright 2025 OpenAI. SPDX-License-Identifier: Apache-2.0
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { relative } from "node:path";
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
const parameters = Type.Object({ input: Type.String() }, { additionalProperties: false });
type PatchDetails = Awaited<ReturnType<typeof executePatch>>["details"];

export default function hashlineApplyPatch(pi: ExtensionAPI): void {
  pi.registerTool<typeof parameters, PatchDetails>({
    name,
    // Pi maps the raw Responses custom tool input to this single string property.
    parameters,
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
      "Apply a Codex patch. Send plain text directly in FREEFORM mode, otherwise use the input field. Omit hashline prefixes. Add/Move may overwrite; repeated paths run in order. Preflight covers all files, but writes are not transactional. Existing paths support undo_last_change, new paths do not. Cannot Delete/Move a symlink source or write through multiple hardlink aliases.",
    promptGuidelines: [
      "Use apply_patch for normal code changes: submit native *** Begin Patch / *** End Patch syntax and plain text, not hashline row prefixes. Its returned +/space diff anchors can be used by hashline tools.",
    ],
    async execute(_id, { input }, signal, _onUpdate, ctx) {
      return executePatch(input, ctx, signal);
    },
    renderCall({ input }, theme) {
      const first = typeof input === "string" &&
        /^\*\*\* (Add|Update|Delete) File: (.+)$/m.exec(input);
      const path = first ? ` ${replaceControlCharacters(first[2]!)}` : "";
      return new Text(theme.fg("toolTitle", "Apply patch") + truncateToWidth(path, 100), 0, 0);
    },
    renderResult(result, { expanded }, theme, ctx) {
      const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
      const lines = text.split("\n").map(replaceControlCharacters);
      // Preserve recovery instructions and all completed paths on partial failure.
      if (ctx.isError) return new Text(theme.fg("error", lines.join("\n")), 0, 0);
      const completed = result.details?.completed;
      if (expanded || !Array.isArray(completed)) {
        return new Text(lines.map(line => {
          if (/^\+[a-z]{5}│/.test(line)) return theme.fg("toolDiffAdded", line);
          if (/^-(?:[a-z]{5}| {5})│/.test(line)) return theme.fg("toolDiffRemoved", line);
          return line;
        }).join("\n"), 0, 0);
      }
      const summary = completed.slice(0, 6).map(op => {
        const color = op[0] === "A" ? "toolDiffAdded" : op[0] === "D" ? "toolDiffRemoved" : "accent";
        const path = relative(ctx.cwd, op.slice(2));
        return theme.fg(color, op[0]!) + " " + truncateToWidth(replaceControlCharacters(path), 100);
      });
      if (completed.length > 6) summary.push(`… ${completed.length - 6} more operations`);
      summary.push(ctx.keyHint("app.tools.expand", result.details.truncated ? "show truncated diff" : "show diff"));
      return new Text(summary.join("\n"), 0, 0);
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
    // A read-only active selection must stay read-only, including on branch switches.
    if (eligible && !active.includes(name) && (active.includes("write") || active.includes("replace")))
      pi.setActiveTools([...active, name]);
    else if (!eligible && active.includes(name))
      pi.setActiveTools(active.filter((other) => other !== name));
  };
  pi.on("session_start", (_event, ctx) => sync(ctx));
  pi.on("session_tree", (_event, ctx) => sync(ctx));
  pi.on("model_select", (event, ctx) => sync(ctx, event.model));
  pi.on("before_agent_start", (_event, ctx) => sync(ctx));
}
