import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  FOLD_ENTRY,
  LEGACY_FOLD_ENTRY,
  MARK,
  MAX_FOLD_NAME,
  MIN_HEADROOM,
  MINUTE_MS,
  OUTPUT_LIMIT_KEYS,
  SUMMARY_OUTPUT_TOKENS,
  TRIM_CHARS,
  resolveAgentDir,
} from "./config.ts";
import {
  foldDisclosure,
  foldSpans,
  listSynopses,
  normalizeFoldName,
  shortenFoldCallArgs,
} from "./fold.ts";
import { excerptAroundMatch, paginateText } from "./recall.ts";
import {
  capSummaryPayload,
  decide,
  isAuxiliaryRequest,
  replay,
  snapFile,
  summaryBudget,
  ttlMs,
} from "./replay.ts";
import {
  type Gate,
  type M,
  type Verdict,
  mergeFiles,
  stripFileSections,
} from "./shared.ts";
import {
  cleanSummary,
  fillPrompt,
  parseArgs,
  pickAnchor,
  resolveModel,
  supportedEfforts,
  trimMessages,
} from "./summary.ts";

export function runSelftest(): void {
  const assert = (ok: unknown, what: string): void => {
    if (!ok) throw new Error(`self-test failed: ${what}`);
  };
  const eq = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);

  const exactId = { provider: "p", id: "abcdef" } as M;
  const providerMatch = { provider: "abcdef", id: "x" } as M;
  const candidates = [providerMatch, exactId];
  assert(
    resolveModel("abcdef", candidates) === exactId &&
      resolveModel("abcdef/x", candidates) === providerMatch,
    "exact IDs outrank provider substrings",
  );
  const tied = resolveModel("abcdef", [...candidates, { ...exactId, provider: "q" }]);
  assert(
    typeof tied === "string" && tied.startsWith("Ambiguous model"),
    "duplicate exact IDs remain ambiguous",
  );

  assert(
    eq(parseArgs("-c focus here"), {
      c: true,
      nc: false,
      codex: false,
      focus: "focus here",
    }),
    "-c + focus",
  );
  assert(
    parseArgs('--model "a/b c" -nc x').model === "a/b c",
    "quoted model value",
  );
  assert(parseArgs("-nc").nc && parseArgs("-nc").focus === "", "bare -nc");
  assert(parseArgs("note -c").c === false, "switch after text is text");
  assert(parseArgs('"-c" x').c === false, "quoted switch is text");
  assert(parseArgs("-cx").focus === "-cx", "-cx is not -c");
  assert(
    parseArgs('--model "oops x').focus === '--model "oops x',
    "unpaired quote is text",
  );

  for (const contextWindow of [262_144, 524_288]) {
    const model = { contextWindow, maxTokens: 131_072 };
    const thresholdInput = contextWindow - 36_864 + 1;
    assert(
      summaryBudget(model, thresholdInput) === 32_767,
      "strict threshold crossing still has an append budget",
    );
    assert(
      summaryBudget(model, thresholdInput + 1000) === 31_767,
      "additional input shrinks the output budget",
    );
    assert(
      summaryBudget(model, contextWindow - 16_384) < MIN_HEADROOM,
      "16k reserve prefers native compaction",
    );
    assert(
      summaryBudget(model, contextWindow + 1) === 0,
      "overflow budget is zero",
    );
    assert(
      summaryBudget(model, 0) === SUMMARY_OUTPUT_TOKENS,
      "128k model limit does not enlarge summary output",
    );
    assert(
      summaryBudget({ ...model, maxTokens: 8192 }, 0) === 8192,
      "small model output limit is respected",
    );
  }
  {
    const original = {
      max_tokens: 49_152,
      thinking: { type: "enabled", budget_tokens: 16_384 },
    };
    const capped = capSummaryPayload(original, 16_384);
    assert(
      eq(capped, {
        max_tokens: 16_384,
        thinking: { type: "enabled", budget_tokens: 15_360 },
      }),
      "wire budget includes thinking and leaves answer room",
    );
    assert(
      original.max_tokens === 49_152 &&
        original.thinking.budget_tokens === 16_384,
      "wire cap does not mutate the snapshot",
    );
    assert(
      eq(
        capSummaryPayload(
          {
            inferenceConfig: { maxTokens: 40960, temperature: 0.2 },
            additionalModelRequestFields: {
              thinking: { type: "enabled", budget_tokens: 16384 },
              other: true,
            },
          },
          16384,
        ),
        {
          inferenceConfig: { maxTokens: 16384, temperature: 0.2 },
          additionalModelRequestFields: {
            thinking: { type: "enabled", budget_tokens: 15360 },
            other: true,
          },
        },
      ),
      "Bedrock nested output and thinking caps are bounded",
    );
    for (const key of OUTPUT_LIMIT_KEYS) {
      assert(
        eq(capSummaryPayload({ [key]: 131_072 }, 32_768), { [key]: 32_768 }),
        "each provider output cap is bounded",
      );
      assert(
        eq(capSummaryPayload({ [key]: 1000 }, 32_768), { [key]: 1000 }),
        "smaller provider cap is preserved",
      );
    }
  }
  assert(
    cleanSummary("Sure:\n```markdown\n## Goal\nx\n```") === "## Goal\nx",
    "preamble + fence",
  );
  assert(cleanSummary("# Goal\nx") === "# Goal\nx", "h1 goal");
  assert(
    cleanSummary("Sure:\r\n```markdown\r\n## Goal\r\nx\r\n```\r\n") ===
      "## Goal\r\nx",
    "CRLF preamble + fence",
  );
  assert(cleanSummary("no heading") === undefined, "missing goal rejected");

  const sys = { role: "system", content: "S" };
  const u = (t: string) => ({
    role: "user",
    content: [{ type: "text", text: t, cache_control: { type: "ephemeral" } }],
  });
  const snap = {
    model: "m",
    messages: [sys, u("a"), { role: "assistant", content: "b" }],
  };
  const ok = replay(snap, {
    model: "x",
    messages: [
      { role: "system", content: "other" },
      u("a"),
      { role: "assistant", content: "b" },
      u("go"),
    ],
  });
  assert(
    ok.model === "m" && (ok.messages as unknown[]).length === 4,
    "replay keeps snapshot top-level fields",
  );
  assert(
    (ok.messages as unknown[])[0] === sys,
    "replay keeps snapshot system item",
  );
  const bad = (m: unknown[]) => {
    try {
      replay(snap, { messages: m });
      return false;
    } catch (e) {
      return String(e).includes(MARK);
    }
  };
  assert(
    bad([u("a"), { role: "assistant", content: "B" }, u("go")]),
    "diff rejected",
  );
  assert(
    bad([u("a"), { role: "assistant", content: "b" }]),
    "no tail rejected",
  );
  assert(
    eq(
      replay(
        { input: [{ role: "user", content: "a" }] },
        { input: [{ role: "user", content: "a" }, u("z")] },
      ).input,
      [{ role: "user", content: "a" }, u("z")],
    ),
    "responses `input` body",
  );

  assert(
    eq(
      mergeFiles(
        { readFiles: ["a", "b"], modifiedFiles: ["c"] },
        ["b", "c", "d"],
        ["b"],
      ),
      { readFiles: ["a", "d"], modifiedFiles: ["b", "c"] },
    ),
    "file merge",
  );
  assert(
    stripFileSections(
      "S\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nb\n</modified-files>",
      { readFiles: ["a"], modifiedFiles: ["b"] },
    ) === "S",
    "strip file sections",
  );
  assert(
    pickAnchor({ content: "hello world" }, [
      { content: "x hello world y" },
      { content: "hello world" },
    ]) === undefined,
    "duplicate anchor falls back",
  );
  assert(
    pickAnchor({ content: "only me" }, [{ content: "only me" }]) === "only me",
    "unique anchor",
  );
  assert(
    pickAnchor({ content: "aba" }, [{ content: "ababa" }]) === undefined,
    "overlapping occurrences do not make a unique anchor",
  );
  assert(
    fillPrompt("A$&", "").includes(">>> A$&\n"),
    "anchor filled literally",
  );
  const focused = fillPrompt("A", "look at the logs");
  const literalAnchor = fillPrompt(
    "literal {{focus_block}} anchor",
    "review notes",
  );
  assert(
    literalAnchor.includes(">>> literal {{focus_block}} anchor\n") &&
      literalAnchor.includes(
        "**Additional focus requested by the user:** review notes",
      ),
    "focus substitution cannot rewrite the retained excerpt",
  );
  assert(
    focused.indexOf("Additional focus") > 0 &&
      focused.indexOf("Additional focus") < focused.indexOf("\n## Goal\n"),
    "focus placed before the format spec",
  );
  assert(
    fillPrompt(undefined, "").includes("Nothing is retained verbatim"),
    "no-anchor boundary drops the retained-region claim",
  );
  assert(
    !fillPrompt(undefined, "").includes(">>>"),
    "no-anchor boundary has no arrow",
  );
  assert(
    eq(supportedEfforts({ reasoning: false }), ["off"]),
    "non-reasoning model only allows off",
  );
  assert(
    !supportedEfforts({ reasoning: true }).includes("max") &&
      supportedEfforts({ reasoning: true }).includes("high"),
    "xhigh/max require an explicit mapping",
  );
  assert(
    supportedEfforts({
      reasoning: true,
      thinkingLevelMap: { max: "max" },
    }).includes("max"),
    "mapped max is allowed",
  );
  assert(
    !supportedEfforts({
      reasoning: true,
      thinkingLevelMap: { low: null },
    }).includes("low"),
    "null mapping is excluded",
  );
  assert(
    parseArgs("--effort high refactor").effort === "high" &&
      parseArgs("--effort high refactor").focus === "refactor",
    "--effort + focus",
  );
  assert(
    parseArgs("-m a/b rest").model === "a/b" &&
      parseArgs("-m a/b rest").focus === "rest",
    "-m is --model",
  );
  assert(
    parseArgs("-e low rest").effort === "low" &&
      parseArgs("-e low rest").focus === "rest",
    "-e is --effort",
  );
  assert(
    parseArgs("--cached rest").c && parseArgs("--cached rest").focus === "rest",
    "--cached is -c",
  );
  assert(
    parseArgs("--not-cached rest").nc &&
      parseArgs("--not-cached rest").focus === "rest",
    "--not-cached is -nc",
  );
  assert(
    parseArgs("-e").focus === "-e" && parseArgs("-e").effort === undefined,
    "-e without a value is text",
  );
  assert(parseArgs("-m").focus === "-m", "-m without a value is text");
  assert(parseArgs("-effort").focus === "-effort", "-effort is not -e");
  assert(
    parseArgs('--not-cached -m "a b" y').nc &&
      parseArgs('--not-cached -m "a b" y').model === "a b",
    "long forms chain with a quoted value",
  );
  assert(
    parseArgs('--effort "max" -c').effort === "max" &&
      parseArgs('--effort "max" -c').c === true,
    "quoted effort value",
  );
  assert(
    parseArgs("--effort").focus === "--effort" &&
      parseArgs("--effort").effort === undefined,
    "--effort without value is text",
  );
  {
    const chain = parseArgs("--model a/b --effort low x");
    assert(
      chain.model === "a/b" && chain.effort === "low" && chain.focus === "x",
      "flags chain in order",
    );
  }
  assert(
    eq(
      Object.keys(
        replay(
          { messages: [{ role: "user", content: "a" }] },
          {
            messages: [
              { role: "user", content: "a" },
              { role: "user", content: "b" },
            ],
            temperature: 0.2,
            reasoning_effort: "high",
          },
          true,
        ),
      ).sort(),
      ["messages", "reasoning_effort", "temperature"],
    ),
    "effort takes params from the new payload",
  );
  assert(
    replay(
      { messages: [{ role: "user", content: "a" }], temperature: 0.1 },
      {
        messages: [
          { role: "user", content: "a" },
          { role: "user", content: "b" },
        ],
        temperature: 0.2,
      },
    ).temperature === 0.1,
    "without effort the snapshot params win",
  );
  {
    const before = {
      messages: [u("a")],
      tools: [{ name: "kept" }],
      reasoning_effort: "high",
      temperature: 0.5,
    };
    const after = replay(
      before,
      { messages: [u("a"), u("summary")], max_tokens: 1000 },
      true,
    );
    assert(
      !("reasoning_effort" in after) && !("temperature" in after),
      "parameters omitted by the new request are removed (high to off)",
    );
    assert(
      after.tools === before.tools &&
        after.max_tokens === 1000 &&
        before.reasoning_effort === "high",
      "parameter replacement preserves structure, output cap and snapshot",
    );
  }
  {
    const tool = { role: "tool", tool_call_id: "1", content: "result" };
    const cached = {
      ...tool,
      content: [
        { type: "text", text: "result", cache_control: { type: "ephemeral" } },
      ],
    };
    const after = replay(
      { messages: [cached] },
      { messages: [tool, u("summary")] },
    );
    assert(
      (after.messages as unknown[])[0] === cached,
      "cache marker text wrapping is equivalent and the original prefix is retained",
    );
    assert(
      (
        replay({ messages: [tool] }, { messages: [cached, u("summary")] })
          .messages as unknown[]
      )[0] === tool,
      "text wrapping is equivalent in either direction",
    );
    const original = { ...tool, arguments: { content: "x" } };
    for (const changed of [
      { ...original, content: "changed" },
      { ...original, content: [{ type: "text", text: "result", extra: true }] },
      {
        ...original,
        content: [
          { type: "text", text: "result" },
          { type: "image", source: "x" },
        ],
      },
      { ...original, arguments: { content: [{ type: "text", text: "x" }] } },
    ]) {
      let rejected = false;
      try {
        replay({ messages: [original] }, { messages: [changed, u("summary")] });
      } catch (error) {
        rejected = String(error).includes(MARK);
      }
      assert(
        rejected,
        "text normalization does not hide content or argument changes",
      );
    }
  }

  // ── warm-up / auxiliary requests ──
  assert(isAuxiliaryRequest({ max_output_tokens: 1 }), "warm-up cap 1");
  assert(
    isAuxiliaryRequest({ inferenceConfig: { maxTokens: 1 } }),
    "Bedrock warm-up uses a nested output cap",
  );
  assert(
    isAuxiliaryRequest({ max_output_tokens: 16 }),
    "warm-up cap raised to 16",
  );
  assert(
    !isAuxiliaryRequest({ max_tokens: 4096 }),
    "real cap is not auxiliary",
  );
  assert(
    !isAuxiliaryRequest({ messages: [{ role: "user", content: "hi" }] }),
    "plain request is not auxiliary",
  );

  // ── decision table ──
  const gate = (over: Partial<Gate>): Verdict =>
    decide({
      reason: "manual",
      forced: false,
      native: false,
      modelDiffers: false,
      hasSnapshot: true,
      headroom: MIN_HEADROOM,
      ...over,
    });
  assert(
    eq(gate({ reason: "overflow" }), { why: "overflow" }),
    "overflow never appends",
  );
  assert(
    eq(gate({ native: true }), { why: "-nc" }),
    "-nc beats everything below it",
  );
  assert(
    eq(gate({ modelDiffers: true, forced: true }), {
      why: "-c vs --model",
      warn: "c-vs-model",
    }),
    "-c with another --model drops to native with a warning",
  );
  assert(
    eq(gate({ modelDiffers: true }), { why: "model" }),
    "a model switch drops to native",
  );
  assert(
    eq(gate({ hasSnapshot: false }), { why: "no-snapshot" }),
    "no snapshot",
  );
  assert(
    eq(gate({ idleMs: 1000, limitMs: 500 }), { why: "ttl" }),
    "an expired guess drops to native",
  );
  assert(
    eq(gate({ idleMs: 1000, limitMs: 500, forced: true }), { warn: "ttl" }),
    "-c overrides the TTL guess",
  );
  assert(
    eq(gate({ headroom: MIN_HEADROOM - 1 }), { why: "headroom" }),
    "headroom gate",
  );
  assert(eq(gate({}), {}), "everything green appends");
  assert(
    eq(gate({ headroom: MIN_HEADROOM - 1, idleMs: 1000, limitMs: 500 }), {
      why: "headroom",
    }),
    "headroom outranks the TTL guess",
  );

  // ── output caps are request parameters, never prefix ──
  const warmed = replay(
    { messages: [{ role: "user", content: "a" }], max_output_tokens: 16 },
    {
      messages: [
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ],
    },
  );
  assert(
    warmed.max_output_tokens === undefined,
    "warm-up cap never leaks into the replay",
  );
  const bedrock = replay(
    {
      messages: [{ role: "user", content: "a" }],
      inferenceConfig: { maxTokens: 1000, temperature: 0.5 },
    },
    {
      messages: [
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ],
      inferenceConfig: { maxTokens: 8000 },
    },
    false,
    "bedrock-converse-stream",
  );
  assert(
    eq(bedrock.inferenceConfig, { temperature: 0.5, maxTokens: 8000 }),
    "Bedrock takes the new output cap without changing unrelated parameters",
  );
  const bedrockTools = { tools: [{ toolSpec: { name: "original" } }] };
  assert(
    eq(
      replay(
        {
          messages: [{ role: "user", content: "a" }],
          toolConfig: bedrockTools,
        },
        {
          messages: [
            { role: "user", content: "a" },
            { role: "user", content: "b" },
          ],
          toolConfig: { tools: [] },
        },
        true,
        "bedrock-converse-stream",
      ).toolConfig,
      bedrockTools,
    ),
    "Bedrock keeps the saved tool declarations when taking new generation parameters",
  );
  const capped = replay(
    { messages: [{ role: "user", content: "a" }] },
    {
      messages: [
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ],
      max_tokens: 8000,
    },
  );
  assert(
    capped.max_tokens === 8000,
    "the new request decides its own output cap",
  );

  // ── cache TTL guesses ──
  assert(
    ttlMs({
      baseUrl: "http://127.0.0.1:12434/v1",
      provider: "Local",
      id: "x",
    } as M) ===
      60 * MINUTE_MS,
    "a local server keeps a 1h guess",
  );
  assert(
    ttlMs({ provider: "deepseek", id: "deepseek-flash" } as M) ===
      3 * 24 * 60 * MINUTE_MS,
    "deepseek keeps a 3d guess",
  );
  assert(
    ttlMs({
      provider: "Local",
      id: "x",
      baseUrl: "https://api.example.com/v1",
    } as M) ===
      60 * MINUTE_MS,
    "a local provider name counts even behind a proxy",
  );
  assert(
    ttlMs({
      provider: "somewhere",
      id: "x",
      baseUrl: "https://localhost.example.com/v1",
    } as M) ===
      15 * MINUTE_MS,
    "a hostname that only starts with localhost stays remote",
  );
  assert(
    ttlMs({
      provider: "openrouter",
      id: "unsloth/Qwen3.8-27B-GGUF:Q4_K_XL",
      baseUrl: "https://openrouter.ai/api/v1",
    } as M) ===
      60 * MINUTE_MS,
    "a quantized model id counts on any host",
  );
  assert(
    ttlMs({
      provider: "somewhere",
      id: "gemma-4-31b-nvfp4",
      baseUrl: "https://api.example.com/v1",
    } as M) ===
      60 * MINUTE_MS,
    "an fp4/fp8/bf16 suffix counts too",
  );
  assert(
    ttlMs({
      provider: "somewhere",
      id: "x",
      promptCache: { short: 60, long: 60 },
    } as M) ===
      60 * 1000,
    "a TTL shorter than the margin still gets its full TTL",
  );

  // ── summary heading tolerance ──
  assert(cleanSummary("### Goal\nx") === "### Goal\nx", "h3 goal");
  assert(cleanSummary("**Goal**\nx") === "**Goal**\nx", "bold goal");

  // ── anchors ──
  const emojiBoundary = { content: "a".repeat(99) + "😀" };
  assert(
    pickAnchor(emojiBoundary, [{ content: "a".repeat(99) + "b" }, emojiBoundary]) === emojiBoundary.content,
    "retention anchor widths never cut a surrogate pair",
  );
  assert(
    pickAnchor(
      {
        content: [
          { type: "toolCall", name: "bash", arguments: { command: "ls /tmp" } },
        ],
      },
      [
        {
          content: [
            {
              type: "toolCall",
              name: "bash",
              arguments: { command: "ls /tmp" },
            },
          ],
        },
      ],
    ) === "bash ls /tmp",
    "tool call anchor when there is no text",
  );
  assert(
    pickAnchor({ content: "same\nunique tail" }, [
      { content: "same\nother" },
      { content: "same\nunique tail" },
    ]) === "same\nunique tail",
    "anchor grows past the first line",
  );
  assert(
    pickAnchor({ content: "same\r\nunique tail" }, [
      { content: "same\r\nother" },
      { content: "same\r\nunique tail" },
    ]) === "same\r\nunique tail",
    "anchor preserves CRLF when growing past the first line",
  );

  // ── retry trimming ──
  {
    const long = "x".repeat(TRIM_CHARS + 50);
    const trimmed = JSON.stringify(
      trimMessages([
        { role: "user", content: long },
        { role: "toolResult", content: [{ type: "text", text: long }] },
        { role: "toolResult", content: [{ type: "text", text: "ok" }] },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "write",
              arguments: { path: "a", body: long, n: 1 },
            },
          ],
        },
        { role: "bashExecution", command: "ls", output: long },
      ]),
    );
    assert(
      trimmed.split(long).length === 2,
      "only the user message keeps the long text",
    );
    assert(
      trimmed.split("50 more characters truncated").length === 4,
      "result, argument and bash output are cut and marked",
    );
    assert(
      trimmed.includes('"path":"a"') &&
        trimmed.includes('"n":1') &&
        trimmed.includes('"ok"'),
      "short values stay",
    );
    // Surrogate-pair safety: emoji straddling TRIM_CHARS must not leave a lone high surrogate.
    const emojiStr = `${"a".repeat(TRIM_CHARS - 1)}😀tail`;
    const emojiTrimmed = (
      trimMessages([
        { role: "toolResult", content: [{ type: "text", text: emojiStr }] },
      ])[0] as { content: { text: string }[] }
    ).content[0].text;
    assert(
      !/[\uD800-\uDBFF]$/.test(emojiTrimmed.split("\n")[0]),
      "clip strips dangling high surrogate",
    );
  }

  // ── stricter cache_control canonicalization & cleanSummary body check ──
  assert(
    cleanSummary("## Goal\n") === undefined &&
      cleanSummary("**Goal**") === undefined &&
      cleanSummary("## Goal\n### Empty\n```") === undefined,
    "heading-only summary is rejected",
  );
  assert(
    cleanSummary("**Goal**: Fix cache replay") ===
      "**Goal**: Fix cache replay" &&
      cleanSummary("## Goal: Fix cache replay") === "## Goal: Fix cache replay",
    "same-line body after Goal heading is accepted",
  );
  {
    // Nested cache_control inside tool arguments must NOT be stripped.
    const a = {
      role: "assistant",
      tool_calls: [{ name: "write", arguments: { cache_control: { x: 1 } } }],
    };
    const b = {
      role: "assistant",
      tool_calls: [{ name: "write", arguments: { cache_control: { x: 2 } } }],
    };
    let rejected = false;
    try {
      replay(
        { messages: [a] },
        { messages: [b, u("summary")] },
        false,
        "openai-completions",
      );
    } catch (err) {
      rejected = String(err).includes(MARK);
    }
    assert(rejected, "nested cache_control diff in tool args is not masked");
  }
  assert(
    pickAnchor({ content: "same\n\n  unique tail" }, [
      { content: "same\nother" },
      { content: "same\n\n  unique tail" },
    ]) === "same\n\n  unique tail",
    "anchor preserves blank lines and indentation verbatim",
  );
  assert(
    pickAnchor(
      {
        content: [
          { type: "toolCall", name: "read", arguments: { path: "dup.ts" } },
          { type: "toolCall", name: "read", arguments: { path: "uniq.ts" } },
        ],
      },
      [
        {
          content: [
            { type: "toolCall", name: "read", arguments: { path: "dup.ts" } },
          ],
        },
        {
          content: [
            { type: "toolCall", name: "read", arguments: { path: "dup.ts" } },
            { type: "toolCall", name: "read", arguments: { path: "uniq.ts" } },
          ],
        },
      ],
    ) === "read uniq.ts",
    "anchor falls back to second tool call when first is duplicated",
  );

  // ── context folding & recall helpers ──
  assert(
    normalizeFoldName("  debug-cache.md  ") === "debug-cache" &&
      normalizeFoldName("   ") === undefined &&
      normalizeFoldName("a".repeat(MAX_FOLD_NAME + 1)) === undefined,
    "normalizeFoldName strips .md and enforces bounds",
  );
  {
    const shortened = shortenFoldCallArgs(
      [
        { type: "text", text: "folding now" },
        {
          type: "toolCall",
          id: "c1",
          name: "fold_context",
          arguments: { name: "n1", body: "very long body" },
        },
        {
          type: "toolCall",
          id: "c2",
          name: "read",
          arguments: { path: "a.ts" },
        },
      ],
      new Map([["c1", "[saved to synopsis/n1]"]]),
    );
    const blocks = shortened.content as Record<string, unknown>[];
    assert(
      shortened.changed &&
        (blocks[1].arguments as Record<string, unknown>).body ===
          "[saved to synopsis/n1]" &&
        (blocks[2].arguments as Record<string, unknown>).path === "a.ts",
      "shortenFoldCallArgs only replaces target fold_context body",
    );
    const bothShortened = shortenFoldCallArgs(
      [
        {
          type: "toolCall",
          id: "c1",
          name: "fold_context",
          arguments: { name: "n1", core: "inline core", body: "very long body" },
        },
      ],
      new Map([
        [
          "c1",
          {
            core: "[inline in synopsis/n1]",
            body: "[saved to synopsis/n1]",
          },
        ],
      ]),
    );
    const bothArgs = (
      bothShortened.content[0] as { arguments: Record<string, unknown> }
    ).arguments;
    assert(
      bothShortened.changed &&
        bothArgs.core === "[inline in synopsis/n1]" &&
        bothArgs.body === "[saved to synopsis/n1]",
      "shortenFoldCallArgs replaces both core and body when specified",
    );
    const noop = shortenFoldCallArgs(
      [{ type: "text", text: "no fold calls" }],
      new Map([["c1", "[saved to synopsis/n1]"]]),
    );
    assert(
      !noop.changed,
      "shortenFoldCallArgs reports unchanged when no target call",
    );
  }
  {
    const page1 = paginateText("ab😀cd", 1, 3);
    assert(
      page1.startsWith("ab😀\n\n[showing chars 1-3 of 5; pass cursor=4"),
      "paginateText code-point pagination with emoji",
    );
    assert(
      paginateText("ab😀cd", 4, 3) === "cd",
      "paginateText emoji continuation",
    );
    assert(
      paginateText("abcdef", 9, 4).includes("exceeds total length 6"),
      "paginateText out-of-range cursor",
    );
  }
  {
    const spans = foldSpans([
      {
        startId: "u1",
        endId: "a1",
        entryIds: ["u1", "a1"],
        excerpt: "one",
        chars: 400,
        tokens: 100,
        group: 1,
        toolCalls: 1,
      },
      {
        startId: "u2",
        endId: "a2",
        entryIds: ["u2", "a2"],
        excerpt: "two",
        chars: 800,
        tokens: 200,
        group: 1,
        toolCalls: 2,
      },
      {
        startId: "u4",
        endId: "a4",
        entryIds: ["u4", "a4"],
        excerpt: "four",
        chars: 1200,
        tokens: 300,
        group: 2,
        toolCalls: 0,
      },
    ]);
    assert(
      spans.length === 2 &&
        spans[0].startId === "u1" &&
        spans[0].endId === "a2" &&
        spans[0].turnCount === 2 &&
        spans[0].tokens === 300 &&
        spans[1].group === 2 &&
        spans[1].turnCount === 1,
      "foldSpans merges turns within contiguous groups",
    );
    assert(
      foldDisclosure("noise", "Skipped noisy build.", 2, 500, false).includes(
        'recall_context({"name":"noise","query":""})',
      ),
      "foldDisclosure links small text directly",
    );
    assert(
      foldDisclosure("noise", "Skipped noisy build.", 4, 5000, false).includes(
        'recall_context({"name":"noise","view":"index"})',
      ),
      "foldDisclosure routes large folds to the source index even without notes",
    );
    assert(
      foldDisclosure('review "phase A"', "Checked.", 2, 300, true).includes(
        'recall_context({"name":"review \\"phase A\\""})',
      ),
      "foldDisclosure escapes quotes in synopsis names",
    );
    const withFiles = foldDisclosure(
      "fix",
      "Fixed auth.",
      4,
      500,
      true,
      ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"],
    );
    assert(
      withFiles.includes("Modified: a.ts, b.ts, c.ts, d.ts, e.ts, f.ts (+1 more)"),
      "foldDisclosure includes bounded modified files index",
    );
    const legacyList = listSynopses([
      {
        type: "custom",
        id: "c1",
        parentId: null,
        timestamp: "",
        customType: LEGACY_FOLD_ENTRY,
        data: {
          version: 1,
          opId: "op1",
          name: "old-fold",
          core: "c",
          body: "b",
          targetIds: ["u1"],
          turnCount: 1,
          tokens: 100,
          createdAt: "",
        },
      },
      {
        type: "custom",
        id: "c2",
        parentId: "c1",
        timestamp: "",
        customType: FOLD_ENTRY,
        data: {
          version: 1,
          opId: "op2",
          name: "new-fold",
          core: "c2",
          body: "",
          targetIds: ["u2"],
          turnCount: 1,
          tokens: 120,
          createdAt: "",
        },
      },
    ]);
    assert(
      legacyList.length === 2 &&
        legacyList[0].name === "old-fold" &&
        legacyList[1].name === "new-fold",
      "listSynopses reads both legacy compact-cache.fold and context-manager.fold",
    );
    const longFormatted = `[entry=e1 role=toolResult tool=read at=t]\n${"a".repeat(900)}TARGET_TOKEN${"b".repeat(900)}`;
    const excerpt = excerptAroundMatch(longFormatted, "target_token", "e1");
    assert(
      excerpt.startsWith("[entry=e1 role=toolResult tool=read at=t]\n") &&
        excerpt.includes("TARGET_TOKEN") &&
        excerpt.includes('pass query="e1" for full entry') &&
        excerpt.length < longFormatted.length,
      "excerptAroundMatch focuses long entries around search hits",
    );
  }
  {
    const codexArgs = parseArgs("-codex focus text");
    assert(
      codexArgs.codex && !codexArgs.c && !codexArgs.nc && codexArgs.focus === "focus text",
      "parseArgs recognizes -codex flag",
    );
    const conflictArgs = parseArgs("--codex -nc");
    assert(
      conflictArgs.codex && conflictArgs.nc,
      "parseArgs records conflicting -codex and -nc flags",
    );
    const codexSnap = {
      instructions: "sys",
      input: [
        { role: "developer", content: '<pi_system_prompt_developer_message id="1">' },
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>\nrules\n</INSTRUCTIONS>",
            },
          ],
        },
        { role: "user", content: [{ type: "input_text", text: "real turn 1" }] },
        { role: "developer", content: "# Juice: 0 !important" },
      ],
      max_output_tokens: 1024,
    };
    const codexNext = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "real turn 1" }] },
        { role: "user", content: [{ type: "input_text", text: "compact prompt" }] },
      ],
      max_output_tokens: 16384,
    };
    const merged = replay(
      codexSnap,
      codexNext,
      false,
      "openai-codex-responses",
    );
    assert(
      Array.isArray(merged.input) &&
        merged.input.length === 5 &&
        (merged.input[1] as { content: { text: string }[] }).content[0].text.startsWith(
          "# AGENTS.md instructions for ",
        ) &&
        (merged.input[3] as { content: { text: string }[] }).content[0].text ===
          "compact prompt" &&
        (merged.input[4] as { content: string }).content === "# Juice: 0 !important",
      "replay preserves Codex prompt envelope (contextual user + trailing developer)",
    );
    // P1-2 regression: real user message starting with AGENTS prefix on a diverged branch must NOT match.
    const divergedSnap = {
      instructions: "sys",
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo" }],
        },
        {
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions for branch-A" }],
        },
        { role: "user", content: [{ type: "input_text", text: "shared turn" }] },
      ],
    };
    const divergedNext = {
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions for branch-B" }],
        },
        { role: "user", content: [{ type: "input_text", text: "shared turn" }] },
        { role: "user", content: [{ type: "input_text", text: "compact prompt" }] },
      ],
    };
    let rejectedDiverged = false;
    try {
      replay(divergedSnap, divergedNext, false, "openai-codex-responses");
    } catch (e) {
      rejectedDiverged = String(e).includes(MARK);
    }
    assert(
      rejectedDiverged,
      "replay rejects diverged real user message with AGENTS prefix",
    );
    // P1-B regression: unmarked real user message with AGENTS prefix disappearing on new branch must NOT match.
    const disappearedSnap = {
      instructions: "sys",
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions for branch-A" }],
        },
        { role: "user", content: [{ type: "input_text", text: "shared turn" }] },
      ],
    };
    const disappearedNext = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "shared turn" }] },
        { role: "user", content: [{ type: "input_text", text: "compact prompt" }] },
      ],
    };
    let rejectedDisappeared = false;
    try {
      replay(disappearedSnap, disappearedNext, false, "openai-codex-responses");
    } catch (e) {
      rejectedDisappeared = String(e).includes(MARK);
    }
    assert(
      rejectedDisappeared,
      "replay rejects unmarked AGENTS user message disappearing across branches",
    );
    // P2-A regression: trailing developer already present in nextPayload must NOT be duplicated.
    const dupDevSnap = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "shared" }] },
        { role: "developer", content: "mid-dev" },
      ],
    };
    const dupDevNext = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "shared" }] },
        { role: "developer", content: "mid-dev" },
        { role: "user", content: [{ type: "input_text", text: "prompt" }] },
      ],
    };
    const dupDevMerged = replay(
      dupDevSnap,
      dupDevNext,
      false,
      "openai-codex-responses",
    );
    assert(
      Array.isArray(dupDevMerged.input) && dupDevMerged.input.length === 3,
      "replay does not duplicate trailing developer already in nextPayload",
    );
    // P2-2 & P2-C regressions: dense matches and header-only matches in huge logs must stay bounded.
    const denseLog = `[entry=e2 role=toolResult tool=bash at=t]\n${"error line\n".repeat(10_000)}`;
    const denseExcerpt = excerptAroundMatch(denseLog, "error", "e2");
    assert(
      denseExcerpt.length < 3000 &&
        denseExcerpt.includes('pass query="e2" for full entry'),
      "excerptAroundMatch bounds dense matches in huge logs",
    );
    const headerOnlyExcerpt = excerptAroundMatch(denseLog, "role=toolResult", "e2");
    assert(
      headerOnlyExcerpt.length < 1000 &&
        headerOnlyExcerpt.includes("matched entry header") &&
        headerOnlyExcerpt.includes('pass query="e2" for full entry'),
      "excerptAroundMatch bounds header-only matches in huge logs",
    );

    // ── cross-platform path & snapshot filename safety ──
    assert(
      resolveAgentDir("") === join(homedir(), ".pi", "agent") &&
        resolveAgentDir(" ~ ") === " ~ " &&
        resolveAgentDir("~/custom-agent") === join(homedir(), "custom-agent") &&
        resolveAgentDir("~\\custom-agent") ===
          (process.platform === "win32" ? join(homedir(), "custom-agent") : "~\\custom-agent"),
      "resolveAgentDir preserves whitespace and expands platform-specific tilde paths",
    );
    const snapA = snapFile("sess|provider/ModelA");
    const snapB = snapFile("sess|provider/modela");
    const snapLong = snapFile(`sess|${"very-long-model-id/".repeat(20)}`);
    const snapReserved = snapFile("CON");
    assert(
      snapA !== snapB &&
        basename(snapA).toLowerCase() !== basename(snapB).toLowerCase() &&
        /^snap-[0-9a-f]{32}\.json$/.test(basename(snapLong)) &&
        /^snap-[0-9a-f]{32}\.json$/.test(basename(snapReserved)),
      "snapFile uses fixed-length hash names safe from MAX_PATH, reserved names, and case collisions",
    );

    // ── cleanSummary trailing code fence, resolveModel blank/separator queries, long single-line pickAnchor ──
    const withCodeBlock = "## Goal\nVerify build.\n\n## Verification\n```bash\nbun test\n```";
    assert(
      cleanSummary(withCodeBlock) === withCodeBlock,
      "cleanSummary preserves trailing code block closing fence",
    );
    assert(
      cleanSummary("Preamble:\n```markdown\n## Goal\nDone.\n```\n\n\n") === "## Goal\nDone.",
      "cleanSummary strips outer fence even with multiple trailing newlines",
    );
    const fourTickUnclosed = "````markdown\n## Goal\nVerify.\n```bash\nbun test\n```";
    assert(
      cleanSummary(fourTickUnclosed) === "## Goal\nVerify.\n```bash\nbun test\n```",
      "cleanSummary does not strip inner 3-tick fence when outer fence is 4 ticks",
    );
    const dummyModel = {
      provider: "mock",
      id: "chat-1",
      name: "Chat",
      api: "openai-completions",
      baseUrl: "https://invalid.example",
      reasoning: false,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as M;
    assert(
      typeof resolveModel("", [dummyModel]) === "string" &&
        typeof resolveModel("---", [dummyModel]) === "string",
      "resolveModel rejects blank and separator-only queries",
    );
    const longPrefix = "a".repeat(250);
    const longFirst = { role: "user", content: `${longPrefix} unique-tail` };
    const longOlder = { role: "user", content: `${longPrefix} older-tail` };
    assert(
      pickAnchor(longFirst, [longOlder, longFirst]) === `${longPrefix} unique-tail`,
      "pickAnchor tries full first line when longer than 240 chars",
    );
  }
}

if ((import.meta as { main?: boolean }).main) {
  runSelftest();
}
