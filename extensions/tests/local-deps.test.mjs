import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const host = process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), ".bun"), "install/global/node_modules");
const loader = pathToFileURL(resolve(host, "@earendil-works/pi-coding-agent/dist/core/resource-loader.js"));

test("cold start: real offline npm install precedes static imports on the first Pi load", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi deps-"));
  const extensions = join(dir, "extensions");
  const plugin = join(extensions, "test-plugin");
  const fixture = join(dir, "fixture");
  const json = (file, data) => writeFileSync(file, JSON.stringify(data));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(plugin, { recursive: true });
  mkdirSync(fixture);
  copyFileSync(new URL("../00-local-deps.ts", import.meta.url), join(extensions, "00-local-deps.ts"));
  json(join(dir, "settings.json"), { extensions: ["./extensions/00-local-deps.ts"] });
  json(join(fixture, "package.json"), { name: "pi-deps-fixture", version: "1.0.0", type: "module", exports: "./index.js" });
  writeFileSync(join(fixture, "index.js"), 'export const value = "ready";');
  json(join(plugin, "package.json"), {
    name: "test-plugin", private: true, pi: { extensions: ["./index.ts"] },
    dependencies: { "pi-deps-fixture": "file:../../fixture" },
    scripts: { postinstall: "node -e \"process.exit(1)\"" },
  });
  writeFileSync(join(plugin, "index.ts"), `import { value } from "pi-deps-fixture";
    export default function (pi) { pi.registerCommand(value, { handler() {} }); }`);

  // Node isolates test files. npm may only resolve the local file: dependency.
  delete process.env.PI_SKIP_LOCAL_DEPS;
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", npm_config_offline: "true",
    npm_config_cache: join(dir, "cache"), npm_config_userconfig: join(dir, "empty.npmrc"),
  });
  const { DefaultResourceLoader } = await import(loader.href);
  const resources = new DefaultResourceLoader({ cwd: dir, agentDir: dir });
  const installed = join(plugin, "node_modules/pi-deps-fixture/package.json");
  assert.equal(existsSync(installed), false);
  await resources.reload();
  const { extensions: loaded, errors } = resources.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(existsSync(installed), true);
  assert.equal(loaded.length, 2);
  assert.ok(loaded[1].commands.has("ready"));
  assert.equal(existsSync(join(plugin, ".pi-install.lock")), false);
});

test("Pi offline mode forbids registry fallback, including on Windows", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = join(dir, "plugin");
  mkdirSync(plugin);
  const entry = join(dir, "00-local-deps.ts");
  copyFileSync(new URL("../00-local-deps.ts", import.meta.url), entry);
  writeFileSync(join(plugin, "index.ts"), "");
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ dependencies: { fixture: "1" } }));
  const calls = [];
  t.mock.method(childProcess, "execFileSync", (_file, args) => {
    calls.push(args);
    mkdirSync(join(plugin, "node_modules", "fixture"), { recursive: true });
    writeFileSync(join(plugin, "node_modules", "fixture", "package.json"), "{}");
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  delete process.env.PI_SKIP_LOCAL_DEPS;
  process.env.PI_OFFLINE = "1";
  const { default: check } = await import(pathToFileURL(entry).href);
  await check();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("--offline"));
  assert.ok(!calls[0].includes("--prefer-offline"));
});
