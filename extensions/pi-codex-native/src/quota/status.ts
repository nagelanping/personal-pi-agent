import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isCanonicalCodexSubscriptionModel, type CodexQuotaClient } from "./client.ts";
import type { CodexUsageSnapshot } from "./payload.ts";
import { CODEX_RESERVE_MODEL } from "./reserve-policy.ts";

function target(ctx: ExtensionContext) {
	const model = ctx.model;
	if (ctx.mode !== "tui" || !ctx.hasUI || !model || !isCanonicalCodexSubscriptionModel(model)) return;
	if (model.id === CODEX_RESERVE_MODEL || !ctx.modelRegistry?.getProviderAuth) return;
	return model.id;
}

function summary(snapshot: CodexUsageSnapshot, id: string) {
	const spark = /-spark$/i.test(id);
	const limit = spark
		? snapshot.limits.find(l => /spark|bengalfox/i.test(`${l.limitId} ${l.limitName ?? ""}`))
		: snapshot.limits[0];
	const parts: string[] = [];
	for (const [window, fallback] of [[limit?.primary, "5h"], [limit?.secondary, "7d"]] as const) {
		if (window?.usedPercent === undefined) continue;
		const m = window.windowMinutes;
		const label = !m ? fallback : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`;
		parts.push(`${label} ${Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)))}%`);
	}
	return parts.length ? `${spark ? "Spark" : "Codex"} ${parts.join(" · ")} left` : undefined;
}

export function registerQuotaStatus(pi: ExtensionAPI, client: CodexQuotaClient, onChange?: (value?: string) => void) {
	let active: ExtensionContext | undefined;
	let id: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let request: AbortController | undefined;
	let next = 0;

	function stop() {
		clearTimeout(timer);
		request?.abort();
		active?.ui.setStatus("codex-usage", undefined);
		onChange?.();
		active = id = undefined;
	}

	function refresh() {
		const ctx = active;
		if (!ctx || !id) return;
		if (target(ctx) !== id) return stop();
		clearTimeout(timer);
		const wait = next - Date.now();
		timer = setTimeout(refresh, wait > 0 ? wait : 60_000);
		timer.unref();
		if (wait > 0) return;
		next = Date.now() + 15_000;
		request?.abort();
		request = new AbortController();
		const signal = AbortSignal.any([request.signal, ...(ctx.signal ? [ctx.signal] : [])]);
		if (signal.aborted) return;
		const selected = id;
		const publish = (value?: string) => {
			if (signal.aborted || target(ctx) !== selected) return;
			ctx.ui.setStatus("codex-usage", value);
			onChange?.(value);
		};
		void client.usage(ctx, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
			.then(snapshot => publish(summary(snapshot, selected)), () => publish());
	}

	function select(_event: unknown, ctx: ExtensionContext) {
		const selected = target(ctx);
		if (selected === id) return;
		stop();
		if (!selected) return;
		active = ctx;
		id = selected;
		refresh();
	}

	pi.on("session_start", select);
	pi.on("model_select", select);
	pi.on("turn_end", () => { if (Date.now() >= next) refresh(); });
	return stop;
}
