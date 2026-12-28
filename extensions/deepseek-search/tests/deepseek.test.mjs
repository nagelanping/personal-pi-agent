import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";

const root = process.env.PI_TEST_HOST_ROOT ||
  join(process.env.BUN_INSTALL || join(homedir(), ".bun"), "install/global/node_modules");
const cwd = import.meta.dirname;
// Isolated node --test worker: load only this entry, never discover settings or other extensions.
process.env = {
  NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  HOME: join(cwd, "nonexistent"),
  PI_CODING_AGENT_DIR: join(cwd, "nonexistent"),
  JITI_FS_CACHE: "false",
  ANTHROPIC_AUTH_TOKEN: "wrong-service",
};
let calls, reply;
globalThis.fetch = async (url, init) => {
  calls.push({ url, ...init, body: JSON.parse(init.body) });
  return reply(init);
};
const { loadExtensions } = await import(pathToFileURL(join(root,
  "@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")));
async function load(backend) {
  if (backend) process.env.DEEPSEEK_SEARCH_BACKEND = backend;
  const { extensions, errors } = await loadExtensions([join(cwd, "../index.ts")], cwd);
  assert.deepEqual(errors, []);
  const tools = extensions[0].tools;
  assert.deepEqual([...tools.keys()], ["web_search", "web_fetch"]);
  return { search: tools.get("web_search").definition, fetch: tools.get("web_fetch").definition };
}
const api = await load();
const server = await load("server");
const origin = "https://api.deepseek.com";
const url = "https://example.org/";
const key = "mock-provider-token";
const provider = {
  getProvider: id => id === "deepseek" && { baseUrl: origin + "/v1" },
  getApiKeyForProvider: async id => id === "deepseek" && key,
};
const run = (tool, args, modelRegistry = provider, signal) =>
  tool.execute("test", args, signal, undefined, { modelRegistry });
const text = result => result.content[0].text;
beforeEach(() => {
  calls = [];
  reply = () => Response.json({ results: [] });
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_SEARCH_MODEL;
});

test("official provider first, standalone payload only, compact details", async () => {
  process.env.DEEPSEEK_API_KEY = "env";
  reply = () => Response.json({ results: [{ url, title: "Title", summary: "Summary", content: "private-body" }] });
  const result = await run(api.search, { query: "q", allowed_domains: ["a.org", "b.org"] });
  const [request] = calls;
  assert.equal(request.url, `${origin}/v1/tools/search`);
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.Authorization, `Bearer ${key}`);
  assert.deepEqual(request.body, { query: "q site:a.org OR site:b.org", count: 10 });
  assert.match(text(result), /Title.*\nSummary/);
  assert.doesNotMatch(JSON.stringify(result), /private-body/);
  assert.equal(result.details.billable, true);
});

test("no cross-service or proxy credentials; explicit fallback on absent/failed provider", async () => {
  let lookups = 0;
  const proxy = {
    getProvider: () => ({ baseUrl: origin + ".example.org" }),
    getApiKeyForProvider: async () => { lookups++; return "proxy"; },
  };
  const broken = { ...provider, getApiKeyForProvider: async () => { throw Error(key); } };
  for (const registry of [proxy, broken, {}, { ...provider, getApiKeyForProvider: async () => " " }]) {
    for (const tool of [api.search, server.search, api.fetch]) {
      const result = await run(tool, tool === api.fetch ? { url } : { query: "q" }, registry);
      assert.equal(result.isError, true);
      assert.match(text(result), /DEEPSEEK_API_KEY/);
      assert.ok(!JSON.stringify(result).includes(key));
    }
  }
  assert.equal(calls.length, 0);
  process.env.DEEPSEEK_API_KEY = "env";
  for (const registry of [proxy, broken, {}]) {
    await run(api.search, { query: "q" }, registry);
    assert.equal(calls.at(-1).headers.Authorization, "Bearer env");
  }
  assert.equal(lookups, 0);
});

test("Unicode limit includes domain operators; count is a bounded integer", async () => {
  const query = "😀".repeat(10000 - " -site:a.org".length);
  assert.equal(api.search.parameters.properties.query.maxLength, 10000);
  for (const count of [1, 50]) {
    const result = await run(api.search, { query, blocked_domains: ["a.org"], count });
    assert.equal(result.details.billable, false);
    assert.deepEqual(calls.at(-1).body, { query: query + " -site:a.org", count });
  }
  for (const args of [
    { query: " " }, { query: query + "x", blocked_domains: ["a.org"] },
    { query, allowed_domains: ["https://a.org"] },
    { query, allowed_domains: ["a.org"], blocked_domains: ["b.org"] },
    ...[0, 51, 1.5, "1"].map(count => ({ query, count })),
  ]) assert.equal((await run(api.search, args)).isError, true);
  assert.equal(calls.length, 2);
});

test("server uses native tool, counts cached input once; fetch stays standalone", async () => {
  assert.equal(server.search.parameters.properties.count, undefined);
  assert.match(text(await run(server.search, { query: "q", count: 1 })), /count/);
  assert.equal(calls.length, 0);
  process.env.DEEPSEEK_SEARCH_MODEL = "custom-model";
  const source = { type: "web_search_result", url, title: "Title" };
  reply = () => Response.json({
    content: [
      { type: "web_search_tool_result", content: [source, source] },
      { type: "text", citations: [{ url, cited_text: "Snippet" }] },
    ],
    usage: { input_tokens: 2, cache_read_input_tokens: 5, output_tokens: 4 },
  });
  const result = await run(server.search, { query: "q" });
  const [request] = calls;
  assert.equal(request.url, `${origin}/anthropic/v1/messages`);
  assert.equal(request.redirect, "error");
  assert.equal(request.headers["x-api-key"], key);
  assert.equal(request.body.model, "custom-model");
  assert.equal(request.body.tools[0].type, "web_search_20260209");
  assert.equal(request.body.messages.length, 1);
  assert.match(request.body.messages[0].content, /: q$/);
  assert.equal(result.details.inputTokens, 7);
  assert.equal(result.usage.cacheRead, 5);
  assert.equal(result.usage.totalTokens, 11);
  assert.equal(result.details.count, 1);
  assert.match(text(result), /Snippet/);
  const long = url.padEnd(8192, "a");
  reply = () => Response.json({ title: "Title", content: "Article" });
  assert.match(text(await run(server.fetch, { url: long })), /Article/);
  assert.equal(calls[1].url, `${origin}/v1/tools/fetch`);
  assert.equal(calls[1].redirect, "error");
  assert.deepEqual(calls[1].body, { url: long });
  for (const bad of [long + "a", "file:///etc", "https://a:b@example.org", "https://@example.org"])
    assert.equal((await run(server.fetch, { url: bad })).isError, true);
  assert.equal(calls.length, 2);
});

test("bounded output retains long paragraphs and native expand preview", async () => {
  for (const content of ["article\n".repeat(3000), "article😀".repeat(9000)]) {
    reply = () => Response.json({ title: "Title", content });
    const result = await run(api.fetch, { url });
    assert.match(text(result), /article/);
    assert.match(text(result), /Output truncated/);
    assert.ok(Buffer.byteLength(text(result)) <= 51200);
    assert.ok(text(result).split("\n").length <= 2000);
    assert.ok(JSON.stringify(result.details).length < 250);
    const render = expanded => api.fetch.renderResult(result, { expanded }, { fg: (_, s) => s },
      { keyHint: id => id === "app.tools.expand" && "ctrl+o" }).render(100).join("\n");
    assert.match(render(false), /ctrl\+o/);
    assert.match(render(true), /Output truncated/);
  }
});

test("transient retries capped; HTTP, transport, parser and native errors stay private", async () => {
  reply = () => new Response(key, { status: 429, statusText: key, headers: { "retry-after": "0" } });
  const limited = await run(api.search, { query: "q" });
  assert.match(text(limited), /429/);
  assert.ok(!JSON.stringify(limited).includes(key));
  assert.equal(calls.length, 3);
  for (reply of [
    () => Response.json({ error: { message: key } }, { status: 401 }),
    () => new Response(key), () => { throw Error(key); },
    () => Response.json({ content: [{ type: "web_search_tool_result", content: { error_code: key } }] }),
  ]) {
    for (const tool of [server.search, api.search, api.fetch]) {
      const result = await run(tool, tool === api.fetch ? { url } : { query: "q" });
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes(key));
    }
  }
  assert.equal(calls.length, 15);
});

test("long Retry-After stops automatic replay and releases the response", async () => {
  let cancelled = false;
  reply = () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
    status: 429, headers: { "retry-after": "60" },
  });
  const result = await run(api.search, { query: "q" });
  assert.equal(result.isError, true);
  assert.match(text(result), /429.*60s/);
  assert.equal(calls.length, 1);
  assert.equal(cancelled, true);
});

test("local timeouts before or after headers never replay a potentially billed POST", async (t) => {
  let deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  reply = () => { deadline.abort(); throw Error(key); };
  const search = await run(api.search, { query: "q" });
  assert.match(text(search), /timed out.*Billing status unknown/);
  deadline = new AbortController();
  reply = () => ({ status: 200, json: async () => { deadline.abort(); throw Error(key); } });
  const page = await run(api.fetch, { url });
  assert.match(text(page), /timed out.*Billing status unknown/);
  assert.equal(calls.length, 2);
});

test("search rejects invalid sources and strips terminal controls before previewing links", async () => {
  for (const source of ["", "file:///invalid", "https://user:password@a.org"]) {
    reply = () => Response.json({ results: [{ title: "source", url: source }] });
    assert.equal((await run(api.search, { query: "q" })).isError, true);
  }
  reply = () => Response.json({
    results: [{ title: "A", url: url + "wiki/A_(B)", summary: "before\x1b[31mafter\x1b[0m\x07" }],
  });
  const result = await run(api.search, { query: "q" });
  assert.ok(text(result).includes(`[A](<${url}wiki/A_(B)>)`));
  assert.match(text(result), /beforeafter/);
  for (const expanded of [false, true]) {
    const preview = api.search.renderResult(result, { expanded }, { fg: (_, s) => s }, { keyHint: () => "" });
    assert.doesNotMatch(preview.render(120).join("\n"), /[\x07\x1b]/);
  }
});

test("abort before request and during fetch on both backends", async () => {
  for (const tool of [api.search, server.search]) {
    const args = { query: "q" };
    const before = calls.length;
    assert.match(text(await run(tool, args, provider, AbortSignal.abort())), /Cancelled/);
    assert.equal(calls.length, before);
    const controller = new AbortController();
    reply = ({ signal }) => { controller.abort(); signal.throwIfAborted(); };
    assert.match(text(await run(tool, args, provider, controller.signal)), /Cancelled/);
    assert.equal(calls.at(-1).signal.aborted, true);
    assert.equal(calls.length, before + 1);
  }
});
