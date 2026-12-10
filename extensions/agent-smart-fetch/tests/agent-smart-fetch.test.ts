import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const PI_HOST_ROOT =
  process.env.PI_TEST_HOST_ROOT ??
  "/home/Si/.bun/install/global/node_modules";
const PI_AGENT_PKG = join(PI_HOST_ROOT, "@earendil-works/pi-coding-agent");
const EXT_DIR = fileURLToPath(new URL("..", import.meta.url));
const EXT_ENTRY = join(EXT_DIR, "src/index.ts");
const EXT_NODE_MODULES = join(EXT_DIR, "node_modules");

function createExtensionJiti(createJiti: (base: string, opts: Record<string, unknown>) => { import(id: string): Promise<Record<string, unknown>> }) {
  const hostRequire = createRequire(join(PI_AGENT_PKG, "package.json"));
  const aliases = {
    "@earendil-works/pi-coding-agent": join(PI_AGENT_PKG, "dist/index.js"),
    "@earendil-works/pi-tui": join(PI_HOST_ROOT, "@earendil-works/pi-tui/dist/index.js"),
    "@sinclair/typebox": hostRequire.resolve("typebox"),
  };
  return createJiti(import.meta.url, { moduleCache: false, alias: aliases });
}

test("Pi 1.9 loadExtensions & discoverAndLoadExtensions load agent-smart-fetch cleanly", async () => {
  const temp = mkdtempSync(join(tmpdir(), "agent-smart-fetch-load-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousFetch = globalThis.fetch;

  try {
    process.env.PI_CODING_AGENT_DIR = temp;
    globalThis.fetch = () => {
      throw new Error("network forbidden");
    };

    const { loadExtensions, discoverAndLoadExtensions } = await import(
      pathToFileURL(join(PI_AGENT_PKG, "dist/core/extensions/loader.js")).href
    );
    const { initTheme } = await import(
      pathToFileURL(join(PI_AGENT_PKG, "dist/index.js")).href
    );
    initTheme("dark");

    // 1. Direct load of src/index.ts
    const loaded = await loadExtensions([EXT_ENTRY], temp);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);

    const ext = loaded.extensions[0];
    assert.deepEqual([...ext.tools.keys()].sort(), [
      "smart_batch_fetch",
      "smart_fetch",
    ]);
    assert.equal(ext.commands.size, 0);
    assert.equal(ext.handlers.size, 0);

    // 2. Directory discovery via package.json pi.extensions manifest
    const discovered = await discoverAndLoadExtensions([EXT_DIR], temp, temp);
    assert.deepEqual(discovered.errors, []);
    assert.equal(discovered.extensions.length, 1);
    assert.equal(resolve(discovered.extensions[0].resolvedPath), resolve(EXT_ENTRY));

    // 3. Verify smart_fetch tool schema & offline validation behavior
    const smartFetch = ext.tools.get("smart_fetch")?.definition;
    assert.ok(smartFetch);
    assert.equal(typeof smartFetch.execute, "function");
    assert.equal(typeof smartFetch.renderCall, "function");
    assert.equal(typeof smartFetch.renderResult, "function");

    const fetchSchema = smartFetch.parameters as {
      required?: string[];
      properties?: Record<string, { anyOf?: Array<{ const?: string }> }>;
    };
    assert.ok(fetchSchema.required?.includes("url"));
    for (const key of [
      "url",
      "browser",
      "os",
      "headers",
      "maxChars",
      "timeoutMs",
      "format",
      "removeImages",
      "includeReplies",
      "proxy",
      "verbose",
    ]) {
      assert.ok(key in (fetchSchema.properties ?? {}), `missing smart_fetch param: ${key}`);
    }
    const formats =
      fetchSchema.properties?.format?.anyOf?.map((v) => v.const) ?? [];
    assert.deepEqual(formats, ["markdown", "html", "text", "json", "raw"]);

    // Execute with unsupported protocol (must fail cleanly offline)
    const invalidRes = await smartFetch.execute(
      "call-1",
      { url: "ftp://example.invalid/file.txt" },
      undefined,
      undefined,
      { cwd: temp },
    );
    assert.equal(invalidRes.details?.error, true);
    assert.match(invalidRes.content[0]?.text ?? "", /Only http\/https URLs supported/);

    const stubTheme = {
      bold: (v: string) => v,
      fg: (_c: string, v: string) => v,
      bg: (_c: string, v: string) => v,
    };
    const callLines = smartFetch.renderCall({ url: "https://example.com" }, stubTheme).render(80);
    assert.match(callLines.join("\n"), /smart_fetch/);
    const errLines = smartFetch
      .renderResult(invalidRes, { expanded: false, isPartial: false }, stubTheme)
      .render(80);
    assert.match(errLines.join("\n"), /Only http and https URLs are supported/);

    // Render a successful content result (collapsed & expanded)
    const sampleRenderResult = {
      content: [{ type: "text", text: "ignored in details view" }],
      details: {
        format: "markdown",
        fetchResult: {
          kind: "content",
          url: "https://example.com/post",
          finalUrl: "https://example.com/post",
          title: "Sample Title",
          author: "Ada",
          published: "2026-10-01",
          site: "Example",
          language: "en",
          wordCount: 20,
          content: Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n"),
          browser: "chrome_145",
          os: "windows",
        },
      },
    };
    const collapsedText = smartFetch
      .renderResult(sampleRenderResult, { expanded: false, isPartial: false }, stubTheme)
      .render(80)
      .join("\n");
    assert.match(collapsedText, /Title: Sample Title/);
    assert.match(collapsedText, /more lines/);
    const expandedText = smartFetch
      .renderResult(sampleRenderResult, { expanded: true, isPartial: false }, stubTheme)
      .render(80)
      .join("\n");
    assert.match(expandedText, /Line 12/);

    // 4. Verify smart_batch_fetch tool schema & renderer
    const smartBatch = ext.tools.get("smart_batch_fetch")?.definition;
    assert.ok(smartBatch);
    assert.equal(typeof smartBatch.execute, "function");
    assert.equal(typeof smartBatch.renderCall, "function");
    assert.equal(typeof smartBatch.renderResult, "function");
    const batchCallLines = smartBatch
      .renderCall({ requests: [{ url: "https://a.example" }, { url: "https://b.example" }] }, stubTheme)
      .render(80);
    assert.match(batchCallLines.join("\n"), /smart_batch_fetch/);
    assert.match(batchCallLines.join("\n"), /2 urls/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("runtime dependencies resolve exclusively from extensions/agent-smart-fetch/node_modules", async () => {
  const pkg = JSON.parse(readFileSync(join(EXT_DIR, "package.json"), "utf8"));
  assert.deepEqual(pkg.pi, { extensions: ["./src/index.ts"] });
  assert.equal(pkg.devDependencies, undefined);
  assert.ok(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"]);
  assert.ok(pkg.peerDependencies?.["@earendil-works/pi-tui"]);
  assert.ok(pkg.peerDependencies?.["@sinclair/typebox"]);

  // Ensure forbidden host & dev packages are absent from local node_modules
  for (const forbidden of [
    "@earendil-works",
    "@mariozechner",
    "@sinclair",
    "typebox",
    "@biomejs",
    "typescript",
    "@types",
  ]) {
    assert.equal(
      existsSync(join(EXT_NODE_MODULES, forbidden)),
      false,
      `forbidden package found in node_modules: ${forbidden}`,
    );
  }

  const { createJiti } = await import(
    pathToFileURL(join(PI_AGENT_PKG, "dist/core/extensions/jiti-loader.js")).href
  );
  const extJiti = createJiti(EXT_ENTRY, { moduleCache: false });
  const extRequire = createRequire(EXT_ENTRY);
  const expectedPrefix = `${resolve(EXT_NODE_MODULES)}/`;

  const resolvedDefuddleNode = fileURLToPath(extJiti.esmResolve("defuddle/node"));
  const resolvedLinkedom = fileURLToPath(extJiti.esmResolve("linkedom"));
  const resolvedLodash = extRequire.resolve("lodash/deburr.js");
  const resolvedMimeTypes = extRequire.resolve("mime-types");
  const resolvedWreq = fileURLToPath(extJiti.esmResolve("wreq-js"));

  for (const [name, resolvedPath] of [
    ["defuddle/node", resolvedDefuddleNode],
    ["linkedom", resolvedLinkedom],
    ["lodash/deburr.js", resolvedLodash],
    ["mime-types", resolvedMimeTypes],
    ["wreq-js", resolvedWreq],
  ] as const) {
    assert.ok(
      resolve(resolvedPath).startsWith(expectedPrefix),
      `${name} resolved outside extension node_modules: ${resolvedPath}`,
    );
  }

  const [defuddleMod, linkedomMod, lodashMod, mimeMod, wreqMod] = await Promise.all([
    import(pathToFileURL(resolvedDefuddleNode).href),
    import(pathToFileURL(resolvedLinkedom).href),
    import(pathToFileURL(resolvedLodash).href),
    import(pathToFileURL(resolvedMimeTypes).href),
    import(pathToFileURL(resolvedWreq).href),
  ]);

  assert.equal(typeof defuddleMod.Defuddle, "function");
  assert.equal(typeof linkedomMod.parseHTML, "function");
  assert.equal(lodashMod.default("crème brûlée"), "creme brulee");
  assert.equal(mimeMod.extension("application/pdf"), "pdf");
  assert.equal(typeof wreqMod.fetch, "function");
  assert.equal(typeof wreqMod.getProfiles, "function");

  const profiles = wreqMod.getProfiles() as string[];
  assert.ok(Array.isArray(profiles) && profiles.length > 0);
  assert.ok(profiles.some((p) => p.startsWith("chrome_")));

  // Also exercise src/core/dependencies.ts loadRuntimeDependencies() as loaded by jiti
  const depsMod = (await extJiti.import(join(EXT_DIR, "src/core/dependencies.ts"))) as {
    loadRuntimeDependencies: () => Promise<{
      fetch: unknown;
      defuddle: unknown;
      getProfiles: () => string[];
    }>;
  };
  const runtimeDeps = await depsMod.loadRuntimeDependencies();
  assert.equal(typeof runtimeDeps.fetch, "function");
  assert.equal(typeof runtimeDeps.defuddle, "function");
  assert.ok(runtimeDeps.getProfiles().some((p) => p.startsWith("chrome_")));
});

test("offline HTML extraction, formatting, batch execution, and settings resolution work", async () => {
  const { createJiti } = await import(
    pathToFileURL(join(PI_AGENT_PKG, "dist/core/extensions/jiti-loader.js")).href
  );
  const jiti = createExtensionJiti(createJiti);

  const core = (await jiti.import(join(EXT_DIR, "src/core/index.ts"))) as {
    createDefuddleFetch: (deps: Record<string, unknown>) => (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    buildFetchResponseText: (res: Record<string, unknown>, opts?: { verbose?: boolean }) => string;
    buildBatchFetchResponseText: (res: Record<string, unknown>, opts?: { verbose?: boolean }) => string;
    executeBatchFetchToolCall: (params: Record<string, unknown>, defaults: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
    resolveFetchToolDefaults: (cfg?: Record<string, unknown>) => Record<string, unknown>;
    markdownToText: (md: string) => string;
    truncateContent: (content: string, maxChars: number) => string;
    isError: (res: Record<string, unknown>) => boolean;
  };
  const settingsMod = (await jiti.import(join(EXT_DIR, "src/settings.ts"))) as {
    resolvePiSmartFetchSettings: (globalCfg: unknown, projectCfg: unknown) => Record<string, unknown>;
  };
  const depsMod = (await jiti.import(join(EXT_DIR, "src/core/dependencies.ts"))) as {
    loadRuntimeDependencies: () => Promise<{
      defuddle: unknown;
      getProfiles: () => string[];
    }>;
  };

  const { defuddle: Defuddle, getProfiles } = await depsMod.loadRuntimeDependencies();

  const sampleHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Local Offline Extraction Article</title>
  <meta name="author" content="Ada Lovelace" />
  <meta property="og:site_name" content="Example Tech Blog" />
</head>
<body>
  <header><nav><a href="/">Home</a> | <a href="/about">About</a></nav></header>
  <main>
    <article>
      <h1>Local Offline Extraction Article</h1>
      <p>Smart fetch extracts readable content from HTML pages without requiring a browser runtime. This paragraph ensures there is plenty of meaningful article body text for Defuddle scoring.</p>
      <p>It preserves <strong>structured formatting</strong>, inline <code>code()</code> snippets, and <a href="https://example.com/docs">reference links</a> while removing navigation chrome and footers.</p>
      <pre><code class="language-ts">export const answer = 42;</code></pre>
    </article>
  </main>
  <footer>Copyright 2026 Example Corp. All rights reserved.</footer>
</body>
</html>`;

  const mockResponse = () => ({
    ok: true,
    status: 200,
    statusText: "OK",
    url: "https://example.com/articles/offline-test",
    headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
    body: null,
    text: async () => sampleHtml,
    arrayBuffer: async () => new TextEncoder().encode(sampleHtml).buffer,
    readable: () => {
      throw new Error("not used for text/html");
    },
  });

  const offlineFetch = core.createDefuddleFetch({
    fetch: async () => mockResponse(),
    defuddle: Defuddle,
    getProfiles,
  });

  // Markdown extraction
  const mdResult = await offlineFetch({
    url: "https://example.com/articles/offline-test",
    format: "markdown",
  });
  assert.equal(core.isError(mdResult), false);
  assert.equal(mdResult.kind, "content");
  assert.equal(mdResult.title, "Local Offline Extraction Article");
  assert.equal(mdResult.author, "Ada Lovelace");
  assert.ok((mdResult.wordCount as number) > 20);
  assert.match(mdResult.content as string, /Smart fetch extracts readable content/);
  assert.match(mdResult.content as string, /export const answer = 42;/);

  const formattedVerbose = core.buildFetchResponseText(mdResult, { verbose: true });
  assert.match(formattedVerbose, /^> URL: https:\/\/example\.com\/articles\/offline-test/m);
  assert.match(formattedVerbose, /^> Title: Local Offline Extraction Article/m);
  assert.match(formattedVerbose, /^> Author: Ada Lovelace/m);
  assert.match(formattedVerbose, /^> Words: /m);

  // HTML extraction
  const htmlResult = await offlineFetch({
    url: "https://example.com/articles/offline-test",
    format: "html",
  });
  assert.equal(core.isError(htmlResult), false);
  assert.match(htmlResult.content as string, /<p>.*Smart fetch extracts readable content/s);

  // Plain text extraction
  const textResult = await offlineFetch({
    url: "https://example.com/articles/offline-test",
    format: "text",
  });
  assert.equal(core.isError(textResult), false);
  assert.match(textResult.content as string, /structured formatting/);
  assert.doesNotMatch(textResult.content as string, /\*\*structured formatting\*\*/);

  // Raw format
  const rawResult = await offlineFetch({
    url: "https://example.com/articles/offline-test",
    format: "raw",
  });
  assert.equal(core.isError(rawResult), false);
  assert.equal(rawResult.content, sampleHtml);

  // Formatting helpers
  assert.equal(
    core.markdownToText("## Heading\n**Bold** and [link](https://example.com)"),
    "Heading\nBold and link",
  );
  assert.equal(
    core.truncateContent("abcdefghij", 4),
    "abcd\n\n[... truncated]",
  );

  // Batch execution helper (offline)
  const defaults = core.resolveFetchToolDefaults();
  const batchResult = await core.executeBatchFetchToolCall(
    {
      requests: [
        { url: "https://example.com/articles/offline-test" },
        { url: "https://example.com/missing" },
      ],
    },
    defaults,
    {
      executeItem: async (req: Record<string, unknown>) =>
        req.url === "https://example.com/missing"
          ? { error: "HTTP 404", code: "http_error", statusCode: 404, statusText: "Not Found" }
          : mdResult,
    },
  );
  assert.equal(batchResult.total, 2);
  assert.equal(batchResult.succeeded, 1);
  assert.equal(batchResult.failed, 1);
  const batchText = core.buildBatchFetchResponseText(batchResult, { verbose: true });
  assert.match(batchText, /> Requests: 2/);
  assert.match(batchText, /> Succeeded: 1/);
  assert.match(batchText, /> Failed: 1/);

  // Settings resolution (project overrides global + legacy webFetch alias)
  const resolvedSettings = settingsMod.resolvePiSmartFetchSettings(
    {
      webFetchVerboseByDefault: true,
      smartFetchDefaultMaxChars: 40000,
      smartFetchDefaultOs: "windows",
    },
    {
      smartFetchDefaultMaxChars: 12000,
      smartFetchDefaultOs: "linux",
    },
  );
  assert.equal(resolvedSettings.verboseByDefault, true);
  assert.equal(resolvedSettings.maxChars, 12000);
  assert.equal(resolvedSettings.os, "linux");
});
