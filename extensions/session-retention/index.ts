import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkStorage, protect } from "./store.ts";

const MiB = 1024 * 1024;
const size = (bytes: number) => `${(bytes / MiB).toFixed(1)} MiB`;

export default function sessionRetention(pi: ExtensionAPI) {
  const root = resolve(getAgentDir(), "sessions");
  const setting = process.env.PI_SESSION_MAX_MIB?.trim() ?? "2048";
  const limit = /^\d+$/.test(setting) ? Number(setting) * MiB : NaN;
  let lease: ReturnType<typeof protect>;
  let nextCheck = 0;

  function check(ctx: ExtensionContext, report = false) {
    if (!Number.isSafeInteger(limit)) {
      ctx.ui.notify("PI_SESSION_MAX_MIB 应为非负整数，已暂停自动清理。", "warning");
      return;
    }
    try {
      const { bytes, count, removed, freed } = checkStorage(root, limit || Number.MAX_SAFE_INTEGER, report ? undefined : lease);
      if (report) {
        ctx.ui.notify(`会话 ${count} 个，${size(bytes)}，${limit ? `上限 ${size(limit)}` : "自动清理已关闭"}。`, "info");
      } else if (removed || bytes > limit) {
        const pending = bytes > limit ? "暂未降至上限，下次再检查。" : "";
        ctx.ui.notify(`已清理 ${removed} 个旧会话，释放 ${size(freed)}，剩余 ${size(bytes)}。${pending}`, "info");
      }
    } catch (error) {
      ctx.ui.notify(`会话清理已停止：${(error as NodeJS.ErrnoException).code ?? "无法检查文件"}`, "warning");
    }
  }

  function automatic(_event: unknown, ctx: ExtensionContext) {
    if (!lease?.main || limit === 0 || Date.now() < nextCheck) return;
    nextCheck = Date.now() + 3_600_000;
    check(ctx);
  }

  pi.on("session_start", (event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    try {
      lease = protect(root, file);
    } catch {
      ctx.ui.notify("无法保护当前会话，已跳过本次自动清理。", "warning");
      return;
    }
    automatic(event, ctx);
  });
  pi.on("agent_settled", automatic);
  pi.on("session_shutdown", (event, ctx) => {
    const held = lease;
    lease = undefined;
    if (event.reason === "reload") return;
    try { held?.release(); }
    catch { ctx.ui.notify("会话保护标记暂无法移除。", "warning"); }
  });
  pi.registerCommand("session-storage", {
    description: "查看本机 Pi 会话总量与清理上限（只读）",
    handler: async (_args, ctx) => check(ctx, true),
  });
}
