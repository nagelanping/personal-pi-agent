import { FooterComponent, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { getCodexNativeSettings, subscribeCodexNativeSettings } from "../settings.ts";

const key = "codex-native-reasoning";
const mode = "persistent";

function showMode(lines: readonly string[], width: number, id: string, native: boolean, theme: Theme): readonly string[] {
	// Pi right-aligns the model on the stats row. Spend padding, not the mode label.
	if (native) {
		const row = lines[1] ?? "";
		const start = row.indexOf(id);
		if (start >= 0) {
			const left = row.slice(0, start).replace(/\(openai-codex\) $/, "").trimEnd();
			const available = width - visibleWidth(left) - 2;
			const model = `${id} • ${mode}`;
			const full = `(openai-codex) ${model}`;
			const label = row.includes("(openai-codex) ") && visibleWidth(full) <= available ? full : model;
			const separate = visibleWidth(label) > available;
			const right = separate ? id : label;
			const gap = " ".repeat(Math.max(0, available + 2 - visibleWidth(right)));
			return [lines[0]!, left + gap + theme.fg("dim", right), ...lines.slice(2), ...(separate ? [mode] : [])];
		}
	} else {
		// pi-cc-extensions 1.0.28: modelChip is a themed model followed by a single effort glyph.
		const model = theme.fg("accent", id.includes("/") ? id : `openai-codex/${id}`);
		const index = lines.findIndex(line => line.includes(model));
		if (index >= 0) {
			const result = [...lines];
			const row = result[index]!;
			const start = row.indexOf(model);
			const before = row.slice(0, start);
			const after = row.slice(start + model.length).replace(/^ (?:\x1b\[[\d;]*m)*[○◎◔◕◉●](?: [a-z]+)?/, "");
			const short = theme.fg("accent", id);
			const label = [model, short].find(text => visibleWidth(`${before}${text} ${mode}${after}`) <= width);
			result[index] = before + (label ? `${label} ${theme.fg("success", mode)}` : short) + after;
			if (!label) result.push(truncateToWidth(mode, width, ""));
			return result;
		}
	}
	return [...lines.map(line => truncateToWidth(line, width, "")), truncateToWidth(mode, width, "")];
}

// Pi 1.12 has no model-label hook. Locate only the footer immediately following
// our below-editor marker, never replace the footer factory or patch a prototype.
function mount(ctx: ExtensionContext, id: string): () => void {
	const { ui } = ctx;
	let tui: TUI | undefined;
	const marker = { render: () => [], invalidate() {} };
	ui.setWidget(key, host => { tui = host; return marker; }, { placement: "belowEditor" });
	const below = tui?.children.at(-2);
	const slot = tui?.children.at(-1);
	const found = below instanceof Container && below.children.includes(marker);
	ui.setWidget(key, undefined);
	if (!found || !(slot instanceof Container) || Object.hasOwn(slot, "render") || !Object.isExtensible(slot)) {
		ui.setStatus(key, mode);
		return () => ui.setStatus(key, undefined);
	}

	const render = slot.render.bind(slot);
	let active = true;
	const wrapped = (width: number) => {
		const lines = render(width);
		return active ? showMode(lines, width, id, slot.children[0] instanceof FooterComponent, ui.theme) : lines;
	};
	slot.render = wrapped;
	tui?.requestRender();
	return () => {
		active = false;
		if (slot.render === wrapped) Reflect.deleteProperty(slot, "render");
		tui?.requestRender();
	};
}

/** Register after the settings command restores the current branch's session overrides. */
export function registerReasoningFooter(pi: ExtensionAPI): void {
	let current: ExtensionContext | undefined;
	let remove: (() => void) | undefined;
	const update = (_event: unknown, ctx: ExtensionContext) => {
		current = ctx;
		remove?.();
		remove = undefined;
		const model = ctx.model;
		if (
			ctx.mode === "tui" && ctx.hasUI && model?.provider === "openai-codex" && model.api === "openai-codex-responses" &&
			getCodexNativeSettings(ctx.sessionManager.getSessionId()).reasoningMode === mode
		) {
			remove = mount(ctx, model.id);
		}
	};
	pi.on("session_start", update);
	pi.on("session_tree", update);
	pi.on("model_select", update);
	const unsubscribe = subscribeCodexNativeSettings(() => { if (current) update(undefined, current); });
	pi.on("session_shutdown", () => {
		unsubscribe();
		remove?.();
		current = undefined;
	});
}
