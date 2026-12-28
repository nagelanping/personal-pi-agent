import type { ExtensionAPI, ExtensionContext, MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { sliceByColumn } from "@earendil-works/pi-tui";
import { safeLine } from "./terminal-text.ts";

interface WebCitationSource {
	readonly title: string;
	readonly url: string;
}

// type-boundary: Pi session/tool details are untyped; nestedWebText validates the optional libtui v1 snapshot.
type ToolDetails = unknown;

function nestedWebText(details: ToolDetails): string[] {
	if (!details || typeof details !== "object") return [];
	const snapshot: ToolDetails = Reflect.get(details, "libtuiNestedCalls");
	if (!snapshot || typeof snapshot !== "object" || Reflect.get(snapshot, "version") !== 1) return [];
	const calls: ToolDetails = Reflect.get(snapshot, "calls");
	if (!Array.isArray(calls)) return [];
	const texts: string[] = [];
	for (const saved of calls) {
		const call: ToolDetails = saved;
		if (!call || typeof call !== "object" || Reflect.get(call, "name") !== "web__run") continue;
		const result: ToolDetails = Reflect.get(call, "result");
		if (!result || typeof result !== "object") continue;
		const content: ToolDetails = Reflect.get(result, "content");
		if (!Array.isArray(content)) continue;
		for (const savedBlock of content) {
			const block: ToolDetails = savedBlock;
			if (!block || typeof block !== "object" || Reflect.get(block, "type") !== "text") continue;
			const text: ToolDetails = Reflect.get(block, "text");
			if (typeof text === "string") texts.push(text);
		}
	}
	return texts;
}

function collectSources(text: string, sources: Map<string, WebCitationSource>): void {
	// Web output places its citation ID immediately after the page title and URL.
	for (const match of text.matchAll(/(?:^|\n)([^\r\n]*)\)\r?\n\uE200cite\uE202(turn[\w-]+)\uE201/gu)) {
		const line = match[1]!;
		const start = Math.max(line.lastIndexOf("(https://"), line.lastIndexOf("(http://"));
		if (start < 0) continue;
		const href = line.slice(start + 1);
		if (/[\s\p{Cc}\p{Bidi_Control}]/u.test(href)) continue;
		try {
			const url = new URL(href);
			if (url.username || url.password) continue;
			const title = safeLine(line.slice(0, start)) || url.hostname;
			sources.set(match[2]!, {
				title: sliceByColumn(title, 0, 200, true),
				url: url.href,
			});
		} catch {
			// Malformed source URLs stay readable references, never terminal hyperlinks.
		}
	}
}

/**
 * Transform Codex private-use citation tokens into standard Markdown links.
 * Avoids custom mouse/OSC hover widgets so standard Pi UI and third-party
 * TUI extensions (such as pi-cc-extensions) never conflict.
 */
export function registerWebCitations(pi: Pick<ExtensionAPI, "on" | "registerMarkdownTransformer">): void {
	const sources = new Map<string, WebCitationSource>();
	const restore = (ctx: ExtensionContext): void => {
		sources.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			if (entry.message.isError) continue;
			if (entry.message.toolName !== "web__run" && entry.message.toolName !== "codemode") continue;
			for (const block of Array.isArray(entry.message.content) ? entry.message.content : []) {
				if (block?.type === "text" && typeof block.text === "string") collectSources(block.text, sources);
			}
			for (const text of nestedWebText(entry.message.details)) collectSources(text, sources);
		}
	};
	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("session_shutdown", () => {
		sources.clear();
	});
	pi.on("tool_result", (event) => {
		if (event.isError || event.toolName !== "web__run") return;
		for (const block of event.content) {
			if (block?.type === "text" && typeof block.text === "string") collectSources(block.text, sources);
		}
	});
	const transform: MarkdownTransformer = (markdown, context) => {
		if (context.messageType === "user") return markdown;
		const rendered = markdown.replace(/\uE200cite\uE202([^\uE201]*)\uE201/gu, (_token, references: string) => {
			const ids = [...new Set(references.split("\uE202"))].filter((id) => /^turn[\w-]+$/u.test(id));
			if (!ids.length) return "[source unavailable]";
			return ids
				.map((id) => {
					const source = sources.get(id);
					if (!source) return `[${id}]`;
					return `[${source.title.replace(/[\\[\]]/g, "\\$&")}](${source.url.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
				})
				.join(" ");
		});
		return rendered.replace(/\uE200[^\uE201]*$/u, context.isStreaming ? "" : "[source unavailable]");
	};
	pi.registerMarkdownTransformer(transform);
}
