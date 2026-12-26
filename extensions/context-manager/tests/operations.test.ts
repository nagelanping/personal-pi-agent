import { expect, test } from "bun:test";
import type {
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { makeOperation, operationState } from "../operations.ts";
import { toolText } from "../shared.ts";
const raw = ["a", "b"].map((id) => ({
  type: "message",
  id,
  message: {
    role: "toolResult",
    toolName: "grep",
    toolCallId: id,
    isError: false,
    content: toolText("secret" + id),
  },
})) as SessionEntry[];
const edits = raw.map(({ id }) => ({ id, content: toolText("preview" + id) }));
const write = ({ id, content }: (typeof edits)[number]) => ({
  type: "context_edit",
  targetId: id,
  replacement: { content },
});
function project(branch: SessionEntry[]) {
  return {
    entries: branch.flatMap((sourceEntry) => {
      if (sourceEntry.type !== "message") return [];
      const last = branch.findLast(
        (e) => e.type === "context_edit" && e.targetId === sourceEntry.id,
      );
      const replacement = last?.type === "context_edit" ? last.replacement : {};
      return [
        {
          sourceEntry,
          messages: replacement
            ? [{ ...sourceEntry.message, ...replacement }]
            : [],
        },
      ];
    }),
  } as SessionProjection;
}
const append = (branch: SessionEntry[], ...drafts: unknown[]): SessionEntry[] =>
  JSON.parse(
    JSON.stringify([
      ...branch,
      ...drafts.map((d, i) => ({
        id: `d${branch.length + i}`,
        ...(d as object),
      })),
    ]),
  );
const state = (branch: SessionEntry[]) =>
  operationState(branch, project(branch));
const plan = () => makeOperation(raw, project(raw), "p", "preview", edits);
const applied = () => append(raw, plan(), ...edits.map(write));
test("interrupted previews cannot claim a later matching edit across another record", () => {
  for (const barrier of [
    { type: "custom", customType: "unrelated" },
    { ...write(edits[0]), targetId: "other" },
  ]) {
    const s = state(append(raw, plan(), write(edits[0]), barrier, write(edits[1])));
    expect(s.owned.size).toBe(0);
    expect(s.recent[0].status).toBe("partial");
  }
});
test("T5: branch replay after each durable prefix; no body in metadata", () => {
  const branch = applied();
  expect(JSON.stringify(plan())).not.toMatch(/secret|previewa/);
  expect(state(branch).owned).toEqual(new Set(["a", "b"]));
  expect(state(branch).recent).toEqual([{ opId: "p", status: "applied" }]);
  for (const n of [3, 4]) {
    const s = state(branch.slice(0, n));
    expect(s.blocked).toEqual(new Set(["a", "b"]));
    expect(s.owned.size).toBe(0);
    expect(s.recent[0].status).toBe("partial");
  }
  expect(state(raw).seen.size).toBe(0);
});
test("T5: external edits, stale projection, duplicates and unknown versions cannot grant ownership", () => {
  const branch = applied();
  for (const draft of [
    write(edits[0]),
    { ...write(edits[0]), replacement: null },
    plan(),
  ])
    expect(state(append(branch, draft)).owned.has("a")).toBe(false);
  const stale = operationState(branch, project(raw));
  expect(stale.owned.size).toBe(0);
  expect(stale.recent).toEqual([{ opId: "p", status: "partial" }]);
  for (const mutate of [
    (d: any) => d.version++,
    (d: any) => (d.sources[0].fingerprint = "bad"),
    (d: any) => (d.targets[0].projectionFingerprint = "bad"),
  ]) {
    const altered = structuredClone(branch);
    mutate((altered[2] as any).data);
    const s = state(altered);
    expect(s.blocked.has("a")).toBe(true);
    expect(s.seen.has("p")).toBe(true);
    expect(s.recent[0].status).toBe("rejected");
  }
});
test("T5: fold consumes only its own preview and requires a matching synopsis", () => {
  const branch = applied();
  const edit = { id: "a", content: toolText("summary") };
  const op = makeOperation(
    branch,
    project(branch),
    "f",
    "fold",
    [edit],
    "note",
  );
  const note = {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      name: "note",
      opId: "f",
      core: "summary",
      body: "",
      targetIds: ["a"],
    },
  };
  const s = state(append(branch, op, note, write(edit)));
  expect(s.owned).toEqual(new Set(["b"]));
  expect(s.blocked).toEqual(new Set(["a"]));
  expect(s.recent.map((r) => r.status)).toEqual(["applied", "applied"]);
  expect(
    state(append(branch, op, write(edit))).recent.find((r) => r.opId === "f")
      ?.status,
  ).toBe("partial");
});
test("T5: reject external pre-edits, duplicate IDs, omissions and nontext edits", () => {
  const branch = append(raw, write(edits[0]));
  expect(() =>
    makeOperation(branch, project(branch), "f", "fold", edits, "note"),
  ).toThrow();
  for (const content of [[], [{ type: "image" }], ["text"], null])
    expect(() =>
      makeOperation(raw, project(raw), "p", "preview", [
        { id: "a", content: content as never },
      ]),
    ).toThrow();
  expect(() =>
    makeOperation(raw, project(raw), "p", "preview", [edits[0], edits[0]]),
  ).toThrow();
});
