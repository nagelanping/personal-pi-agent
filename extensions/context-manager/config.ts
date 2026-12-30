import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// ───────────────────────── 用户配置 ─────────────────────────
// 只影响本地 native 摘要的首次尝试（含 append 降级）；重试沿用会话模型与档位。两项都留空时沿用当前会话的模型与档位，行为不变。
// 启动时匹配一次；匹配不到会在界面上报错，并退回当前模型 / 当前档位。
// 这两项是默认值：`/compact --model X` 与 `--effort Y` 优先于配置。

/** 原生（-nc）摘要用哪个模型，写 `provider/id`，例如 `deepseek/deepseek-flash`。
 *  留空沿用当前模型，`/model` 切换后跟着变。本地 native 摘要请求禁用缓存写入，
 *  可按任务需要选择成本较低的模型。 */
export const NATIVE_SUMMARY_MODEL =
  "Local/SC117/Qwen4-35B-A3B-abliterated-Basalt:MXFP8";
/** 原生（-nc）摘要用哪个思考档位，写 `off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`。
 *  留空沿用当前档位。 */
export const NATIVE_SUMMARY_EFFORT = "high";

/** 已知窗口的工作集软目标上限（正整数 token）；提醒间距取此值与窗口 20% 中较小者。 */
export const WORKING_SET_TOKENS = 96_000;

// ───────────────────────── Compaction & Cache Constants ─────────────────────────
export const MARK = "context-manager:prefix-mismatch";
/** Below 16k, prefer the shorter native input over a likely truncated full-context summary. */
export const MIN_HEADROOM = 16_384;
export const SAFETY_TOKENS = 4096;
/** Summary-specific budget, independent of the model's general output limit. */
export const SUMMARY_OUTPUT_TOKENS = 32_768;
export const MAX_DIAGNOSTIC_CHARS = 60;
export const ANCHOR_WIDTHS = [100, 160, 240];

/** pi's cache warmer asks for 1 token; openai-responses raises that to 16. */
export const WARMUP_MAX_TOKENS = 16;
/** Output caps are request parameters: they never belong to the cache prefix. */
export const OUTPUT_LIMIT_KEYS = [
  "max_tokens",
  "max_output_tokens",
  "max_completion_tokens",
] as const;
export const MINUTE_MS = 60_000;
export const TTL_MARGIN_MS = 5 * MINUTE_MS;

// Mirror Pi's getAgentDir without requiring the host package in standalone selftests.
export function resolveAgentDir(raw = process.env.PI_CODING_AGENT_DIR): string {
  if (!raw) return join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  const windows = process.platform === "win32";
  if (raw.startsWith("~/") || (windows && raw.startsWith("~\\")))
    return join(homedir(), raw.slice(2));
  if (raw.startsWith("file://")) return fileURLToPath(raw);
  if (windows && !raw.includes("\\")) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(raw);
    if (drive)
      return `${drive[1]!.toUpperCase()}:\\${(drive[2] ?? "").replaceAll("/", "\\")}`;
  }
  return raw;
}

/** pi's config dir. `getAgentDir()` resolves it the same way, including `~`; mirroring that
 *  keeps the snapshots next to pi's own files on Windows, where `HOME` is usually unset. */
export const AGENT_DIR = resolveAgentDir();

export const LOG = join(AGENT_DIR, "context-manager.log");
export const MAX_LOG_BYTES = 64_000;
export const HIT_SHARE = 0.75;
export const MISS_SHARE = 0.25;

// Snapshots are persisted so a resumed session can still replay. Headers are deliberately NOT
// written, so a snapshot holds the same conversation data as the session jsonl and no
// credentials. Stale files are worthless because the server cache is long gone, so they get pruned.
export const SNAP_DIR = join(AGENT_DIR, "context-manager");
export const MAX_SNAP_CHARS = 32 * 1024 * 1024;
export const SNAP_KEEP_MS = 7 * 24 * 3600_000;

/** pi's full thinking vocabulary; `off` is accepted here but never sent as `reasoning`. */
export const EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
/** The subset that is ever sent as `reasoning`; `satisfies` keeps it in sync with the above. */
export const REASONING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly Exclude<EffortLevel, "off">[];

/**
 * Retry cap for tool output and tool-call arguments. pi's own serialization cuts results at
 * 2000 chars but writes tool-call arguments (file contents, edit bodies) out whole.
 */
export const TRIM_CHARS = 500;

/** Local runners are identified by their address, their provider name, or a quantized
 *  weight format in the model id; none of them has a published cache retention. */
export const LOCAL_WEIGHTS = /gguf|nvfp4|int4|fp8|bf16/i;

// ───────────────────────── Context Folding & Recall Constants ─────────────────────────
export const FOLD_ENTRY = "context-manager.fold";
export const LEGACY_FOLD_ENTRY = "compact-cache.fold";
export const PROTECTED_TURNS = 3;
export const MAX_FOLD_NAME = 60;
export const MAX_FOLD_CORE = 1500;
export const MAX_FOLD_BODY = 100_000;
export const RECALL_DEFAULT_LIMIT = 4000;
export const RECALL_MAX_LIMIT = 8000;
export const RECALL_SNIPPET_THRESHOLD = 1200;
export const RECALL_SNIPPET_CONTEXT = 300;
export const RECALL_SNIPPET_MAX_MATCHES = 3;
export const RECALL_SNIPPET_MAX_CHARS = 2400;

/** 入站预览默认只观察；另由提交路径核对投影收益。 */
export const AUTO_PREVIEW = false;
export const PREVIEW_MIN_CHARS = 8_000;
export const PREVIEW_MIN_ROWS = 80;
export const PREVIEW_SAMPLES = 5;
