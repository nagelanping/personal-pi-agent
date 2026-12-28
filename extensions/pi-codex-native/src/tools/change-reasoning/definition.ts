import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getCodexNativeSettings } from "../../settings.ts";
import { reasoningPresentation } from "./presentation.ts";
import { modelToolAvailability } from "../model-availability.ts";
import { supportsAutoReasoning } from "../../provider/conversation-policy.ts";

type Level = ReturnType<ExtensionAPI["getThinkingLevel"]>;
const levels: readonly Level[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const parameters = Type.Object({
	level: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
}, { additionalProperties: false });
export interface ReasoningDetails {
	version: 1;
	tool: "change_reasoning";
	status: "completed";
	level: Level;
	floor: Level;
}
export function autoReasoningAvailable(ctx: ExtensionContext): boolean {
	const settings = getCodexNativeSettings(ctx.sessionManager.getSessionId());
	return (
		settings.autoReasoning &&
		settings.reasoningMode === "pi" &&
		ctx.model?.provider === "openai-codex" &&
		ctx.model.api === "openai-codex-responses" &&
		supportsAutoReasoning(ctx.model.id, ctx.model.compat)
	);
}
export function registerAutoReasoning(pi: ExtensionAPI) {
	let baseline: { level: Level; model: string; session: string } | undefined;
	let applied: Level | undefined;
	const matches = (ctx: ExtensionContext) =>
		ctx.model?.provider === "openai-codex" &&
		baseline?.model === ctx.model.id && baseline?.session === ctx.sessionManager.getSessionId();
	const begin = (ctx: ExtensionContext) => {
		if (!autoReasoningAvailable(ctx) || !ctx.model) return;
		if (!matches(ctx)) {
			baseline = { level: pi.getThinkingLevel(), model: ctx.model.id, session: ctx.sessionManager.getSessionId() };
			applied = undefined;
		}
	};
	const settle = (ctx: ExtensionContext) => {
		const restore =
			matches(ctx) && applied !== undefined && pi.getThinkingLevel() === applied ? baseline?.level : undefined;
		baseline = undefined;
		applied = undefined;
		if (restore !== undefined) pi.setThinkingLevel(restore);
	};
	const setAvailable = modelToolAvailability(pi, "change_reasoning");
	const refresh = (ctx: ExtensionContext) => setAvailable(autoReasoningAvailable(ctx));
	const tool: ToolDefinition<typeof parameters, ReasoningDetails> = {
		name: "change_reasoning",
		label: "Change reasoning",
		description:
			"Adjust Astra reasoning effort by work phase. The user's starting level is the floor, restored when the run settles.",
		promptGuidelines: ["Use change_reasoning for a change in work phase, not before each tool call."],
		parameters,
		...reasoningPresentation(),
		async execute(_id, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			if (!autoReasoningAvailable(ctx))
				throw new Error(
					"Auto reasoning requires Astra Codex transport, Auto reasoning enabled, and ordinary reasoning mode",
				);
			begin(ctx);
			if (!baseline) throw new Error("No Astra reasoning baseline");
			const previous = pi.getThinkingLevel();
			if (previous !== (applied ?? baseline.level)) baseline.level = previous;
			const effective = levels.indexOf(params.level) < levels.indexOf(baseline.level) ? baseline.level : params.level;
			pi.setThinkingLevel(effective);
			applied = pi.getThinkingLevel();
			const details: ReasoningDetails = {
				version: 1,
				tool: "change_reasoning",
				status: "completed",
				level: applied,
				floor: baseline.level,
			};
			return { content: [{ type: "text", text: JSON.stringify({ level: applied, floor: baseline.level }) }], details };
		},
	};
	pi.registerTool(tool);
	pi.on("session_start", (_event, ctx) => refresh(ctx));
	pi.on("model_select", (_event, ctx) => {
		// A context-window adjustment reselects the same model mid-run.
		if (!matches(ctx)) settle(ctx);
		refresh(ctx);
	});
	pi.on("session_tree", (_event, ctx) => refresh(ctx));
	pi.on("before_agent_start", (_event, ctx) => {
		refresh(ctx);
		begin(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => settle(ctx));
	pi.on("session_shutdown", (_event, ctx) => settle(ctx));
	return refresh;
}
