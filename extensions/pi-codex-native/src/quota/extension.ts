import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCodexNativeSettings } from "../settings.ts";
import { CodexQuotaClient, newRedemptionId } from "./client.ts";
import { safeLine } from "../ui/terminal-text.ts";
import type { CodexUsageSnapshot } from "./payload.ts";
import { createCodexReserveController } from "./reserve.ts";
import { registerQuotaStatus } from "./status.ts";
import { canRedeem, formatQuota } from "./presentation.ts";
const REDEEM_ENTRY = "pi-codex-native/reset-credit/v1";
interface PendingRedemption {
	id: string;
	accountId: string;
}
function pendingRedemption(ctx: ExtensionContext): PendingRedemption | undefined {
	const entry = [...ctx.sessionManager.getBranch()]
		.reverse()
		.find((entry) => entry.type === "custom" && entry.customType === REDEEM_ENTRY);
	if (entry?.type !== "custom" || !entry.data || typeof entry.data !== "object") return;
	if (
		!("id" in entry.data) ||
		typeof entry.data.id !== "string" ||
		!("accountId" in entry.data) ||
		typeof entry.data.accountId !== "string"
	)
		return;
	return { id: entry.data.id, accountId: entry.data.accountId };
}
export function registerQuotaManagement(pi: ExtensionAPI): {
	open(ctx: ExtensionContext): Promise<void>;
	summary(): string | undefined;
	dispose(): void;
} {
	const client = new CodexQuotaClient();
	let allowance: string | undefined;
	const dispose = registerQuotaStatus(pi, client, value => { allowance = value; });
	const reserve = createCodexReserveController(pi, client);
	let showing = false;
	const open = async (ctx: ExtensionContext) => {
		if (showing) return;
		showing = true;
		try {
			let redisplay: CodexUsageSnapshot | undefined;
			while (!ctx.signal?.aborted) {
				const snapshot: CodexUsageSnapshot = redisplay ?? (await client.usage(ctx));
				redisplay = undefined;
				const pending = pendingRedemption(ctx);
				const retry = pending !== undefined && pending.accountId === snapshot.accountId;
				const allowed = retry || canRedeem(snapshot);
				const redeem = retry ? "Retry credit reset" : "Redeem one credit";
				const action = await ctx.ui.select(
					formatQuota(snapshot),
					allowed ? ["Refresh", redeem, "Close"] : ["Refresh", "Close"],
				);
				if (action === "Refresh") continue;
				if (!allowed || action !== redeem || ctx.signal?.aborted) break;
				if (
					!snapshot.accountId ||
					!(await ctx.ui.confirm(
						"Redeem one Codex reset credit?",
						retry
							? "Retry the same pending reset. This cannot spend a second credit for that attempt."
							: "Use one banked credit to reset eligible Codex usage limits.",
					))
				) {
					redisplay = snapshot;
					continue;
				}
				if (ctx.signal?.aborted) break;
				const request = retry ? pending : { id: newRedemptionId(), accountId: snapshot.accountId };
				pi.appendEntry(REDEEM_ENTRY, request);
				try {
					const result = await client.redeem(ctx, request.id, request.accountId);
					if (result.outcome !== "unknown") pi.appendEntry(REDEEM_ENTRY, null);
					ctx.ui.notify(
						result.outcome === "reset" || result.outcome === "already_redeemed"
							? "Codex usage reset completed."
							: `Reset result: ${result.outcome.replaceAll("_", " ")}.`,
						result.outcome === "unknown" ? "warning" : "info",
					);
				} catch (error) {
					ctx.ui.notify(
						`${safeLine(error instanceof Error ? error.message : String(error))}. The same reset attempt is saved for retry.`,
						"warning",
					);
				}
			}
		} catch (error) {
			ctx.ui.notify(safeLine(error instanceof Error ? error.message : String(error)), "error");
		} finally {
			showing = false;
		}
	};
	pi.on("model_select", (_event, ctx) => {
		reserve.modelSelected(ctx);
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		if (getCodexNativeSettings(ctx.sessionManager.getSessionId()).lunaReserve) await reserve.beforeTurn(ctx);
	});
	pi.on("agent_end", async (_event, ctx) => {
		if (getCodexNativeSettings(ctx.sessionManager.getSessionId()).lunaReserve) await reserve.settled(ctx);
	});
	return {
		open,
		summary: () => allowance,
		dispose,
	};
}
