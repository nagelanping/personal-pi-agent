import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import { isNonRootAgent } from "../contributions/model-tool-policy.ts";
import { conversationToolAllowed, utcTime } from "../provider/conversation-policy.ts";
import { getCodexNativeSettings } from "../settings.ts";
import { safeText } from "../ui/terminal-text.ts";
import { modelToolAvailability } from "./model-availability.ts";

const maxSleep = 12 * 60 * 60 * 1000;
const clock = "clock__curr_time";
const sleep = "clock__sleep";
const message = "send_message_to_user_async";
const question = "request_user_input_async";
const noticeEntry = "pi-codex-native/notice/v1";
type Notice = { question: boolean; text: string };

function policy(ctx: ExtensionContext) {
	const model = ctx.model;
	const settings = getCodexNativeSettings(ctx.sessionManager.getSessionId());
	const noUser = !ctx.hasUI || ctx.mode !== "tui" || isNonRootAgent(ctx.sessionManager.getBranch());
	return (name: string) => model?.provider === "openai-codex" && model.api === "openai-codex-responses" &&
		conversationToolAllowed(name, model.id, noUser, settings);
}

function check(ctx: ExtensionContext, name: string, signal?: AbortSignal): void {
	signal?.throwIfAborted();
	if (!policy(ctx)(name)) throw new Error(`${name} is unavailable in this session.`);
}

function visible(text: string): string {
	return safeText(text).trim();
}

function noticeCard(data: Notice, theme: Theme) {
	const title = theme.fg("accent", data.question ? "Codex question" : "Codex");
	const hint = data.question ? theme.fg("dim", " · Reply in the editor") : "";
	return new Text(`${title}${hint}\n${visible(data.text)}`, 0, 0);
}

// CC compact can suppress a whole tool card, including a custom renderer.
// Pi's transcript entries stay visible without injecting a prompt or taking focus.
function notice<T extends TSchema>(
	pi: ExtensionAPI, name: string, label: string, description: string, parameters: T, format: (args: Static<T>) => string,
): ToolDefinition<T, { posted: true }> {
	return {
		name, label, description, parameters,
		exposure: "model-only",
		renderShell: "self",
		renderCall: () => new Text("", 0, 0),
		renderResult(result, _, theme, context) {
			if (context.isError) {
				const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
				return new Text(theme.fg("error", visible(text)), 0, 0);
			}
			if (result.details?.posted) return new Text("", 0, 0);
			// Older sessions have only the tool arguments.
			return noticeCard({ question: name === question, text: format(context.args) }, theme);
		},
		async execute(_id, args, signal, _update, ctx) {
			check(ctx, name, signal);
			const text = format(args);
			pi.appendEntry<Notice>(noticeEntry, { question: name === question, text });
			return { content: [{ type: "text", text: '{"accepted":true}' }], details: { posted: true } };
		},
	};
}

export function registerConversationTools(pi: ExtensionAPI) {
	pi.registerEntryRenderer<Notice>(noticeEntry, ({ data }, _options, theme) => {
		if (typeof data?.text !== "string" || typeof data.question !== "boolean") return;
		return noticeCard(data, theme);
	});
	pi.registerTool({
		name: clock,
		label: "Current time",
		description: "Return the current time in UTC.",
		parameters: Type.Object({}, { additionalProperties: false }),
		outputSchema: Type.Object({ current_time: Type.String() }, { additionalProperties: false }),
		annotations: { readOnlyHint: true, openWorldHint: false },
		async execute(_id, _args, signal, _update, ctx) {
			check(ctx, clock, signal);
			const current_time = utcTime(Date.now());
			return {
				content: [{ type: "text", text: `It is ${current_time}.` }],
				structuredContent: { current_time },
				details: undefined,
			};
		},
	});
	pi.registerTool({
		name: sleep,
		label: "Wait",
		description: "Pause until the duration elapses or new input arrives. Returns elapsed wall time.",
		parameters: Type.Object({
			duration_ms: Type.Integer({ minimum: 1, maximum: maxSleep, description: "Milliseconds to wait (up to 12 hours)." }),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		annotations: { readOnlyHint: true, openWorldHint: false },
		async execute(_id, { duration_ms }, signal, _update, ctx) {
			check(ctx, sleep, signal);
			if (!Number.isInteger(duration_ms) || duration_ms < 1 || duration_ms > maxSleep)
				throw new Error(`duration_ms must be between 1 and ${maxSleep}`);
			const start = performance.now();
			// Pi has a queue probe but no queue subscription. Leave all input
			// in Pi's hands, including messages queued before the tool started.
			let interrupted = ctx.hasPendingMessages();
			while (!interrupted) {
				const remaining = duration_ms - (performance.now() - start);
				if (remaining <= 0) break;
				await delay(Math.min(250, Math.ceil(remaining)), undefined, { signal });
				interrupted = ctx.hasPendingMessages();
			}
			const elapsed = ((performance.now() - start) / 1000).toFixed(4);
			const result = interrupted ? "Sleep interrupted by new input." : "Sleep completed.";
			return { content: [{ type: "text", text: `Wall time: ${elapsed} seconds\n${result}` }], details: { interrupted } };
		},
	});
	pi.registerTool(notice(pi, message, "Codex",
		"Send a finding, blocker or requested answer that needs attention while work continues. Replies arrive as user messages. Use commentary for routine progress.",
		Type.Object({ message: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
		({ message }) => {
			const text = visible(message);
			if (!text) throw new Error("Message must not be empty.");
			return text;
		},
	));
	pi.registerTool(notice(pi, question, "Codex question",
		"Ask without pausing independent work. The user replies in the editor. Delivery is not a reply or approval. For a blocking choice prefer ask_user_question when available.",
		Type.Object({
			questions: Type.Array(Type.Object({
				title: Type.String({ minLength: 1, description: "Complete question including necessary context." }),
				options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
					minItems: 1, description: "Suggested replies, recommended first. Omit for free text.",
				})),
			}, { additionalProperties: false }), { minItems: 1 }),
		}, { additionalProperties: false }),
		({ questions }) => {
			if (!questions.length) throw new Error("At least one question is required.");
			return questions.map(({ title, options }) => {
				const replies = options?.map(visible);
				if (!visible(title) || (replies && (!replies.length || replies.some(reply => !reply))))
					throw new Error("Question titles and suggested replies must not be empty.");
				return [visible(title), ...(replies ?? []).map((reply, i) => `  ${i + 1}. ${reply}`)].join("\n");
			}).join("\n\n");
		},
	));

	const tools = [clock, sleep, message, question].map(name => ({ name, set: modelToolAvailability(pi, name) }));
	const refresh = (_event: unknown, ctx: ExtensionContext) => {
		const available = policy(ctx);
		for (const tool of tools) tool.set(available(tool.name));
	};
	pi.on("session_start", refresh);
	pi.on("model_select", refresh);
	pi.on("session_tree", refresh);
	pi.on("before_agent_start", refresh);
	return (ctx: ExtensionContext) => refresh(undefined, ctx);
}
