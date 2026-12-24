import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { claims } from "./retention.ts";
import { isAuxiliaryRequest } from "./replay.ts";
import { isRecord, type Payload } from "./shared.ts";

const api = "openai-responses";
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Pi 1.11 convertToolResultOutput: joined text followed by data URLs. Never
// accept a placeholder, a detached user image, or a partial text match.
function output(content: TurnEndEvent["toolResults"][number]["content"]) {
  const text: string[] = [],
    images: Payload[] = [];
  for (const block of content) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "image" && block.data && block.mimeType)
      images.push({
        type: "input_image",
        detail: "auto",
        image_url: `data:${block.mimeType};base64,${block.data}`,
      });
    else return;
  }
  const joined = text.join("\n");
  if (!images.length) return joined.trim() ? joined : undefined;
  if (text.length && !joined.trim()) return;
  return text.length
    ? [{ type: "input_text", text: joined }, ...images]
    : images;
}

function normal(p: Payload, model: string) {
  return (
    p.model === model &&
    p.stream === true &&
    Array.isArray(p.input) &&
    p.previous_response_id == null &&
    p.conversation == null &&
    p.context_management == null &&
    (p.truncation == null || p.truncation === "disabled") &&
    !isAuxiliaryRequest(p) &&
    !/context summarization assistant/i.test(String(p.instructions))
  );
}

function candidates(ctx: ExtensionContext, payload: Payload) {
  const sm = ctx.sessionManager,
    branch = sm.getBranch();
  const leases = claims(branch).filter((c) => c.action === "once");
  if (!leases.length) return;
  const versions = new Map<string, string>();
  const ids = new Set(leases.map((c) => c.id));
  const count = new Map<string, number>();
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "toolResult")
      continue;
    const [key] = entry.message.toolCallId.split("|");
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const input = payload.input as unknown[];
  for (const { sourceEntry: e, messages } of sm.buildSessionProjection()
    .entries) {
    if (
      !ids.has(e.id) ||
      e.type !== "message" ||
      e.message.role !== "toolResult"
    )
      continue;
    const m = e.message,
      [key] = m.toolCallId.split("|");
    if (
      !key ||
      count.get(key) !== 1 ||
      messages.length !== 1 ||
      messages[0].role !== "toolResult" ||
      hash(messages[0].content) !== hash(m.content)
    )
      continue;
    const pair = input.filter(isRecord).filter((item) => item.call_id === key);
    if (
      pair.length !== 2 ||
      pair[0].type !== "function_call" ||
      pair[0].name !== m.toolName ||
      pair[1].type !== "function_call_output" ||
      pair[1].output == null
    )
      continue;
    const expected = output(m.content);
    if (expected !== undefined && isDeepStrictEqual(pair[1].output, expected))
      versions.set(e.id, hash([m.toolCallId, m.toolName, m.content]));
  }
  if (versions.size)
    return {
      versions,
      leases: hash(leases),
      leaf: branch.at(-1)!.id,
      digest: hash(payload),
    };
}

type Request = NonNullable<ReturnType<typeof candidates>> & {
  payload: Payload;
};
type Turn = {
  index: number;
  session: string;
  model: string;
  request?: Request;
};

export function registerDelivery(pi: ExtensionAPI, finalHandler = false) {
  // Pi cannot enumerate later payload replacers. Require explicit load-order confirmation.
  if (!finalHandler) return () => new Set<string>();
  let turn: Turn | undefined;
  function clear() {
    turn = undefined;
  }
  pi.on("session_shutdown", clear);
  pi.on("session_tree", clear);
  pi.on("session_before_compact", clear);
  pi.on("agent_end", clear);
  pi.on("model_select", clear);
  pi.on("turn_start", (event, ctx) => {
    clear();
    if (ctx.model?.api === api && ctx.model.provider === "openai")
      turn = {
        index: event.turnIndex,
        session: ctx.sessionManager.getSessionId(),
        model: ctx.model.id,
      };
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    const active = turn;
    if (!active || active.session !== ctx.sessionManager.getSessionId()) return;
    if (!isRecord(payload) || "toJSON" in payload) {
      clear();
      return;
    }
    // Ignore explicit auxiliary/unrelated requests (warmup, summarization, other models);
    // any non-normal same-model request (e.g. truncation/previous_response_id retry) clears turn state.
    if (
      payload.model !== active.model ||
      isAuxiliaryRequest(payload) ||
      /context summarization assistant/i.test(String(payload.instructions))
    ) {
      return;
    }
    if (!normal(payload, active.model) || active.request) {
      clear();
      return;
    }
    const match = candidates(ctx, payload);
    if (!match) {
      clear();
      return;
    }
    // Hold only a reference until the boundary. Never rewrite or log the request.
    active.request = { ...match, payload };
  });
  return function delivered(
    event: TurnEndEvent,
    ctx: ExtensionContext,
  ): Set<string> {
    const active = turn,
      request = active?.request,
      m = event.message;
    clear();
    const ids = new Set<string>();
    if (
      !active ||
      !request ||
      event.outcome !== "completed" ||
      ctx.signal?.aborted ||
      event.turnIndex !== active.index ||
      active.session !== ctx.sessionManager.getSessionId() ||
      ctx.model?.api !== api ||
      ctx.model.provider !== "openai" ||
      ctx.model.id !== active.model ||
      m.role !== "assistant" ||
      m.api !== api ||
      m.provider !== "openai" ||
      m.model !== active.model ||
      (m.stopReason !== "stop" && m.stopReason !== "toolUse")
    )
      return ids;
    try {
      if (hash(request.payload) !== request.digest) return ids;
    } catch {
      return ids;
    }
    const branch = ctx.sessionManager.getBranch();
    const leaf = branch.findIndex((e) => e.id === request.leaf);
    const response = branch.slice(leaf + 1).find((e) => e.type === "message");
    if (
      leaf < 0 ||
      !response ||
      response.id !== event.messageEntryId ||
      response.message.role !== "assistant" ||
      hash(response.message) !== hash(m) ||
      hash(
        claims(branch.slice(0, branch.indexOf(response))).filter(
          (c) => c.action === "once",
        ),
      ) !== request.leases
    )
      return ids;
    for (const e of branch) {
      if (
        !request.versions.has(e.id) ||
        e.type !== "message" ||
        e.message.role !== "toolResult"
      )
        continue;
      const result = e.message;
      if (
        request.versions.get(e.id) ===
        hash([result.toolCallId, result.toolName, result.content])
      )
        ids.add(e.id);
    }
    return ids;
  };
}
