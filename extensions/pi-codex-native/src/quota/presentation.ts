import type { CodexUsageSnapshot, CodexUsageWindow } from "./payload.ts";
import { safeLine } from "../ui/terminal-text.ts";

function windowLabel(window: CodexUsageWindow, fallback: string): string {
	const minutes = window.windowMinutes;
	if (!minutes) return fallback;
	if (minutes === 10080) return "Weekly";
	if (minutes % 1440 === 0) return `${minutes / 1440}d`;
	return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

export function formatQuota(snapshot: CodexUsageSnapshot): string {
	const rows = [snapshot.planType ? `Codex usage · ${safeLine(snapshot.planType)}` : "Codex usage"];
	for (const limit of snapshot.limits) {
		const name = safeLine(limit.limitName ?? limit.limitId);
		if (!limit.primary && !limit.secondary) rows.push(`${name}: unavailable`);
		for (const [label, window] of [["Primary", limit.primary], ["Secondary", limit.secondary]] as const) {
			if (!window) continue;
			const left = window.usedPercent === undefined ? "unavailable" : `${Math.max(0, Math.min(100, 100 - window.usedPercent))}% remaining`;
			const reset = window.resetsAt === undefined ? "" : ` · resets ${new Date(window.resetsAt * 1000).toLocaleString()}`;
			rows.push(`${name} ${windowLabel(window, label)}: ${left}${reset}`);
		}
	}
	rows.push(`Reset credits: ${snapshot.resetCredits?.availableCount ?? "unavailable"}`);
	for (const credit of snapshot.resetCredits?.credits.slice(0, 4) ?? []) {
		if (credit.expiresAt) rows.push(`${safeLine(credit.title ?? "Credit")} · expires ${safeLine(credit.expiresAt)}`);
	}
	return rows.join("\n");
}

export function canRedeem(snapshot: CodexUsageSnapshot): boolean {
	const core = snapshot.limits.find((limit) => limit.limitId === "codex");
	return Boolean(
		snapshot.accountId &&
			(snapshot.resetCredits?.availableCount ?? 0) > 0 &&
			[core?.primary, core?.secondary].some((window) => window?.usedPercent !== undefined && window.usedPercent >= 90),
	);
}
