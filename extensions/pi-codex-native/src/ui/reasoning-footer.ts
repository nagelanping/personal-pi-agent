import { FooterComponent, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { getCodexNativeSettings, subscribeCodexNativeSettings } from "../settings.ts";
import { ultraEffort } from "../provider/ultra-mode.ts";

const key = "codex-native-reasoning";
const level = "persistent";

function withPersistent(lines: readonly string[], width: number, id: string, native: boolean, theme: Theme) {
	if (native) {
		// Pi right-aligns the model on row two. Use padding first, then drop the provider.
		const row = lines[1] ?? "";
		const start = row.lastIndexOf(`${id} • `);
		if (start < 0 || stripTerminalSequences(row).includes(" → ")) return lines;
		const prefix = row.slice(0, start);
		const left = prefix.replace(/\(openai-codex\) $/, "").trimEnd();
		const room = width - visibleWidth(left);
		const label = `${id} • ${level}`;
		const full = `(openai-codex) ${label}`;
		const right = prefix.endsWith("(openai-codex) ") && visibleWidth(full) + 2 <= room ? full
			: visibleWidth(label) + 2 <= room ? label : level;
		const gap = " ".repeat(Math.max(0, room - visibleWidth(right)));
		return lines.with(1, truncateToWidth(left + gap + theme.fg("dim", right), width, ""));
	}

	// CC's model chip can be moved between rows. Leave other chips and unknown footers alone.
	const model = theme.fg("accent", id.includes("/") ? id : `openai-codex/${id}`);
	for (const [index, row] of lines.entries()) {
		const start = row.indexOf(model);
		if (start < 0) continue;
		const before = row.slice(0, start);
		const after = row.slice(start + model.length).replace(/^ (?:\x1b\[[\d;]*m)*[○◎◔◕◉●](?: [a-z]+)?(?:\x1b\[[\d;]*m)*/, "");
		if (!/(?:^|·)\s*$/.test(stripTerminalSequences(before)) || !/^\s*(?:·|…|\.{3}|$)/.test(stripTerminalSequences(after))) continue;
		const name = visibleWidth(`${before}${model} ${level}${after}`) <= width ? model : theme.fg("accent", id);
		const label = visibleWidth(`${before}${name} ${level}`) <= width ? `${name} ` : "";
		return lines.with(index, truncateToWidth(before + label + theme.fg("accent", level) + after, width));
	}
	return lines;
}

// Pi 1.12 doesn't expose an effort-label hook. Locate the footer next to a
// temporary marker and scope the override to that instance, never a prototype.
function overrideEffort(ctx: ExtensionContext, id: string) {
	if (!ctx.ui.setWidget) return;
	let host: TUI | undefined;
	const marker = { render: () => [], invalidate() {} };
	try {
		ctx.ui.setWidget(key, tui => { host = tui; return marker; }, { placement: "belowEditor" });
		const below = host?.children.at(-2);
		const slot = host?.children.at(-1);
		if (!(below instanceof Container) || !below.children.includes(marker) || !(slot instanceof Container) ||
			Object.getPrototypeOf(slot) !== Container.prototype ||
			Object.hasOwn(slot, "render") || !Object.isExtensible(slot)) return;
		const render = slot.render.bind(slot);
		let active = true;
		const wrapped = (width: number) => {
			const rows = render(width);
			return active && slot.children.length === 1 && width > 0
				? withPersistent(rows, width, id, slot.children[0] instanceof FooterComponent, ctx.ui.theme) : rows;
		};
		slot.render = wrapped;
		return () => {
			active = false;
			if (slot.render === wrapped) Reflect.deleteProperty(slot, "render");
			host?.requestRender();
		};
	} finally {
		ctx.ui.setWidget(key, undefined);
	}
}

export function registerReasoningFooter(pi: ExtensionAPI): void {
	let current: ExtensionContext | undefined;
	let restore: (() => void) | undefined;
	function refresh(_event: unknown, ctx: ExtensionContext) {
		restore?.();
		restore = undefined;
		current = ctx;
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		const model = ctx.model;
		if (model?.provider !== "openai-codex" || model.api !== "openai-codex-responses") return;
		const mode = getCodexNativeSettings(ctx.sessionManager.getSessionId()).reasoningMode;
		if (mode === "persistent") restore = overrideEffort(ctx, model.id);
		const effort = mode === "ultra" && ultraEffort(model.id);
		if (effort) {
			ctx.ui.setStatus(key, `ultra (${effort})`);
			restore = () => ctx.ui.setStatus(key, undefined);
		}
	}
	pi.on("session_start", refresh);
	pi.on("session_tree", refresh);
	pi.on("model_select", refresh);
	const unsubscribe = subscribeCodexNativeSettings(() => { if (current) refresh(undefined, current); });
	pi.on("session_shutdown", () => {
		unsubscribe();
		restore?.();
		restore = current = undefined;
	});
}
