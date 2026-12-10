// Run: node --test ~/.pi/agent/tests/summary-timestamp.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters as strip } from "node:util";

const agent = fileURLToPath(new URL("..", import.meta.url));
const host = "/home/Si/.bun/install/global/node_modules/@earendil-works/pi-coding-agent";
const target = resolve(agent, "extensions/summary-timestamp.ts");
const upstream = resolve(agent, "npm/node_modules/pi-cc-extensions/extensions/feature/agent-summary/index.ts");
const { loadExtensions } = await import(`${host}/dist/core/extensions/loader.js`);
const { ExtensionRunner } = await import(`${host}/dist/core/extensions/runner.js`);
const { CustomEntryComponent } = await import(`${host}/dist/modes/interactive/components/custom-entry.js`);
const { getThemeByName, initTheme } = await import(`${host}/dist/modes/interactive/theme/theme.js`);
const { visibleWidth } = await import("/home/Si/.bun/install/global/node_modules/@earendil-works/pi-tui/dist/index.js");
const timestamp = "2026-06-15T12:34:56.000Z";
const localTime = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
}).format(new Date(timestamp));
const empty = { commands: 0, reads: 0, edits: 0, writes: 0, others: 0, failed: 0, durationMs: 0 };
const entry = (data) => ({ type: "custom", customType: "agent-summary", id: "test", parentId: null, timestamp, data });
const loaded = await loadExtensions([target, upstream], agent);
assert.deepEqual(loaded.errors, []);
const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, agent, {}, {});
const renderer = runner.getEntryRenderer("agent-summary");
const options = { expanded: false, keyText: () => "", keyHint: () => "" };

test("real loader registers timestamp renderer first without duplicating summary events", () => {
  assert.equal(loaded.extensions.length, 2);
  assert.equal(renderer, loaded.extensions[0].entryRenderers.get("agent-summary"));
  assert.equal(loaded.extensions[0].handlers.size, 0);
  assert.ok(loaded.extensions[1].handlers.has("agent_end"));
  assert.equal(renderer(entry(empty), options, getThemeByName("dark")), undefined);
});

test("callbacks preserve upstream wording, semantic colors, duration and local entry timestamp", () => {
  for (const name of ["dark", "light"]) {
    const theme = getThemeByName(name);
    const data = { ...empty, commands: 1, reads: 2, edits: 3, writes: 4, others: 5, failed: 2, durationMs: 3723000 };
    const component = renderer(entry(data), options, theme);
    const line = component.render(240).join("\n");
    assert.equal(strip(line), ` │ Ran 1 command, read 2 files, edited 3 files, wrote 4 files, 5 other tools, 2 failed · 1h 2m 3s · ${localTime}`);
    for (const number of ["1", "2", "3", "4", "5"]) {
      assert.ok(line.includes(theme.style(number, { fg: "success", italic: true })));
    }
    assert.ok(line.includes(theme.style("2", { fg: "error", italic: true })));
    assert.ok(line.includes(theme.fg("mdQuoteBorder", "│")));
    assert.ok(line.includes(theme.style(` · 1h 2m 3s · ${localTime}`, { fg: "mdQuote", italic: true })));
    for (const width of [1, 2, 3, 4, 5, 12, 40, 80, 240]) {
      const lines = component.render(width);
      assert.ok(lines.length > 0);
      for (const text of lines) assert.ok(visibleWidth(text) <= width, `${name}: width ${width}: ${visibleWidth(text)}`);
      if (width >= 4) {
        const content = lines.map((text) => strip(text).replace(/^ │ /, "")).join("").replace(/\s/g, "");
        assert.equal(content, strip(line).replace(/^ │ /, "").replace(/\s/g, ""));
      }
    }
    component.invalidate();
    assert.equal(component.render(240).join("\n"), line);
  }
});

test("failure-only, zero/subsecond durations, minutes and restored timestamps", () => {
  const theme = getThemeByName("dark");
  for (const [durationMs, duration] of [[0, ""], [999, ""], [1000, " · 1s"], [62000, " · 1m 2s"]]) {
    const line = renderer(entry({ ...empty, failed: 1, durationMs }), options, theme).render(240).join("\n");
    assert.equal(strip(line), ` │ 1 failed${duration} · ${localTime}`);
    assert.ok(line.includes(theme.style("1", { fg: "error", italic: true })));
  }
  initTheme("dark", false);
  const hidden = new CustomEntryComponent(entry(empty), renderer);
  assert.equal(hidden.hasContent(), false);
  const restored = new CustomEntryComponent(entry({ ...empty, commands: 1 }), renderer);
  assert.equal(restored.hasContent(), true);
  assert.ok(strip(restored.render(240).join("\n")).includes(localTime));
  restored.setExpanded(true);
  restored.invalidate();
  assert.ok(!strip(restored.render(12).join("\n")).includes("renderer failed"));
});

test("upstream event callbacks produce one summary with deduplication and failure counts", async () => {
  const entries = [];
  loaded.runtime.appendEntry = (customType, data) => entries.push(entry(data));
  const emit = async (type, fields = {}) => {
    for (const handler of loaded.extensions[1].handlers.get(type) ?? []) await handler({ type, ...fields }, {});
  };
  await emit("agent_start");
  await emit("agent_end");
  assert.equal(entries.length, 0);
  for (const toolName of ["read", "read", "bash"]) {
    await emit("tool_execution_start", { toolName, args: { path: "same.ts" } });
    await emit("tool_execution_end", { isError: toolName === "bash" });
  }
  await emit("agent_end");
  assert.equal(entries.length, 1);
  assert.deepEqual({ ...entries[0].data, durationMs: 0 }, { ...empty, reads: 1, commands: 1, failed: 1 });
  assert.ok(entries[0].data.durationMs >= 0);
  assert.ok(strip(renderer(entries[0], options, getThemeByName("dark")).render(240).join("\n")).includes("1 failed"));
});

test("installed bundled CLI loads and executes the render callback offline", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "summary-timestamp-"));
  try {
    const guard = resolve(dir, "offline.cjs");
    writeFileSync(guard, `globalThis.fetch = () => { throw new Error("Network forbidden"); };
require("node:net").Socket.prototype.connect = function () { throw new Error("Network forbidden"); };`);
    const probe = resolve(dir, "probe.ts");
    writeFileSync(probe, `
import assert from "node:assert/strict";
import extension from ${JSON.stringify(target)};
import { visibleWidth } from "@earendil-works/pi-tui";
export default function(pi) {
  let renderer;
  extension(new Proxy(pi, { get(target, key) {
    if (key === "registerEntryRenderer") return (type, callback) => {
      renderer = callback; target.registerEntryRenderer(type, callback);
    };
    return target[key];
  }}));
  pi.on("session_start", (_event, ctx) => {
    const component = renderer(${JSON.stringify(entry({ ...empty, commands: 1, failed: 1, durationMs: 62000 }))}, {}, ctx.ui.theme);
    const text = component.render(240).join("\\n");
    assert.ok(text.includes(${JSON.stringify(localTime)}));
    assert.ok(text.includes("1m 2s"));
    for (const width of [1, 3, 5, 12, 80]) {
      assert.ok(component.render(width).every(line => visibleWidth(line) <= width));
    }
    process.stderr.write("SUMMARY_RENDER_OK\\n");
  });
}`);
    const result = spawnSync(process.execPath, [
      "--require", guard, `${host}/dist/bundle/cli.js`,
      "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-builtin-tools", "-e", probe,
    ], {
      cwd: dir, encoding: "utf8", input: "", timeout: 30000,
      env: { ...process.env, PI_CODING_AGENT_DIR: resolve(dir, "agent") },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes("SUMMARY_RENDER_OK"), result.stderr);
    assert.ok(!/renderer failed|Failed to load extension|Network forbidden/.test(result.stderr), result.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
