import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ensureWebRun } from "../src/tools/web-run/resolve-binary.ts";

const revision = "dac9040e408c92aae5d375cd3218af31748d8146";

function fixture(t, platform = "linux") {
  const dir = mkdtempSync(join(tmpdir(), "web run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = {
    agentDir: join(dir, "agent"), moduleDir: join(dir, "checkout", "extension", "src"), platform,
    spawn: () => assert.fail("unexpected install"),
  };
  const root = join(runtime.agentDir, "native", "web-run", revision);
  const name = platform === "win32" ? "web-run.exe" : "web-run";
  return { runtime, root, name, managed: join(root, "bin", name), checkout: join(dir, "checkout") };
}

function file(path, mode = 0o700) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "", { mode });
  return path;
}

function fakeCargo(finish) {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  queueMicrotask(() => finish(child));
  return child;
}

const successfulProbe = () => fakeCargo(child => child.emit("close", 0));

test("an explicit override wins and never silently falls back", async (t) => {
  const { runtime, managed } = fixture(t);
  file(managed);
  const override = file(join(runtime.agentDir, "my build"));
  assert.equal(await ensureWebRun({ ...runtime, override: ` ${override} ` }), override);
  await assert.rejects(ensureWebRun({ ...runtime, override: " " }), /PI_CODEX_WEB_RUN_BIN is set but empty/);
  for (const path of [runtime.agentDir, join(runtime.agentDir, "missing")]) {
    await assert.rejects(ensureWebRun({ ...runtime, override: path }), /PI_CODEX_WEB_RUN_BIN is not executable/);
  }
  if (process.platform !== "win32") {
    const path = file(join(runtime.agentDir, "plain"), 0o600);
    await assert.rejects(ensureWebRun({ ...runtime, override: path }), /not executable/);
  }
});

test("Windows overrides support a Pi file URL and Git Bash drive path without installing", async t => {
  const { runtime } = fixture(t, "win32");
  const binary = file(join(runtime.agentDir, "本地 #1", "web-run.exe"));
  assert.equal(await ensureWebRun({ ...runtime, override: pathToFileURL(binary).href }), binary);
  if (process.platform === "win32" && /^[a-z]:/i.test(binary)) {
    const override = "/" + binary[0].toLowerCase() + binary.slice(2).replaceAll("\\", "/");
    assert.equal((await ensureWebRun({ ...runtime, override })).toLowerCase(), binary.toLowerCase());
  }
});

async function loadWebRun(name) {
  const { importPi, piRoot } = await import("./pi-host.mjs");
  const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
  const load = createJiti(import.meta.url, {
    tryNative: false,
    alias: { "@earendil-works/pi-coding-agent": join(piRoot, "dist/config.js") },
  });
  return load.import(`../src/tools/web-run/${name}.ts`);
}

test("web-run gets Pi's resolved agent directory without HOME and respects explicit auth paths", async t => {
  const { runtime } = fixture(t);
  for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PI_AUTH_PATH"]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    delete process.env[key];
  }
  const intercepted = new Error("spawn intercepted");
  const spawn = t.mock.method(childProcess, "spawn", () => { throw intercepted; });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const { runWebRunBinary } = await loadWebRun("native");
  const binary = join(runtime.agentDir, "mock-web-run");
  await assert.rejects(runWebRunBinary(binary, {}), intercepted);
  assert.equal(spawn.mock.calls[0].arguments[2].env.PI_CODING_AGENT_DIR, join(homedir(), ".pi", "agent"));

  const url = pathToFileURL(runtime.agentDir).href;
  process.env.PI_CODING_AGENT_DIR = url;
  process.env.PI_AUTH_PATH = join(runtime.agentDir, "other.json");
  await assert.rejects(runWebRunBinary(binary, {}), intercepted);
  const childEnv = spawn.mock.calls[1].arguments[2].env;
  assert.equal(childEnv.PI_CODING_AGENT_DIR, runtime.agentDir);
  assert.equal(childEnv.PI_AUTH_PATH, process.env.PI_AUTH_PATH);
  assert.equal(process.env.PI_CODING_AGENT_DIR, url);
});

for (const platform of ["linux", "win32"]) {
  test(`${platform}: managed build precedes checkout release and debug; no install in checkout`, async (t) => {
    const { runtime, checkout, name, managed } = fixture(t, platform);
    file(join(checkout, "Cargo.toml"));
    file(join(checkout, "crates", "web-run", "Cargo.toml"));
    await assert.rejects(ensureWebRun(runtime), /cargo build --release -p web-run/);
    for (const path of [join(checkout, "target", "debug", name), join(checkout, "target", "release", name), managed]) {
      file(path);
      assert.equal(await ensureWebRun(runtime), path);
    }
  });
}

async function startupFixture(t, runtime) {
  const { registerWebRunStartup } = await loadWebRun("startup");
  const handlers = {}, notices = [], attempts = [];
  const ctx = { mode: "tui", hasUI: true, ui: { notify: (message, level) => notices.push({ message, level }) } };
  const register = () => registerWebRunStartup({ on(name, fn) { handlers[name] = fn; } }, ({ signal }) => {
    const attempt = ensureWebRun({ ...runtime, signal });
    attempts.push(attempt);
    return attempt;
  });
  register();
  const start = (reason, overrides) => handlers.session_start({ reason }, { ...ctx, ...overrides });
  const stop = reason => handlers.session_shutdown({ reason });
  t.after(() => stop("quit"));
  return { start, stop, register, attempts, notices };
}

test("missing Cargo warns once at interactive startup, never on session switches or headless runs", async t => {
  const { runtime, managed } = fixture(t);
  const { start, stop, register, attempts, notices } = await startupFixture(t, runtime);
  runtime.spawn = () => fakeCargo(child => child.emit("error", Object.assign(new Error(), { code: "ENOENT" })));
  start("startup", { hasUI: false });
  start("startup", { mode: "rpc" });
  for (const reason of ["new", "fork", "resume"]) start(reason);
  assert.equal(attempts.length, 0);
  for (const reason of ["startup", "reload"]) {
    assert.equal(start(reason), undefined);
    await assert.rejects(attempts.at(-1), /cargo was not found/);
    stop("reload");
    register();
  }
  assert.equal(attempts.length, 2);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warning");
  assert.match(notices[0].message, /web__run.*cargo.*rustup\.rs.*PI_CODEX_WEB_RUN_BIN/);
  file(managed);
  runtime.spawn = () => assert.fail("an installed executable needs no toolchain");
  start("reload");
  assert.equal(await attempts.at(-1), managed);
  assert.equal(notices.length, 1);
});

test("a rustup proxy with no compiler warns without attempting a download", async t => {
  const { runtime } = fixture(t);
  const { start, attempts, notices } = await startupFixture(t, runtime);
  runtime.spawn = (cmd, args) => {
    assert.deepEqual(args, ["--version"]);
    if (cmd === "cargo") return successfulProbe();
    return fakeCargo(child => {
      child.stderr.end("\x1b[31mno default toolchain\n\x1b[0m");
      child.emit("close", 1);
    });
  };
  start("startup");
  await assert.rejects(attempts[0], /--version failed/);
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /Rust toolchain.*no default toolchain/);
  assert.doesNotMatch(notices[0].message, /[\r\n\x1b]/);
});

test("startup and first use share a background build; only quitting aborts it", async t => {
  const { runtime } = fixture(t);
  const { start, stop, register, attempts, notices } = await startupFixture(t, runtime);
  const building = Promise.withResolvers();
  let installs = 0;
  runtime.spawn = (_, args, { signal }) => {
    if (args[0] === "--version") return successfulProbe();
    installs++;
    return fakeCargo(child => {
      signal.addEventListener("abort", () => child.emit("close", null, "SIGTERM"), { once: true });
      building.resolve(signal);
    });
  };
  assert.equal(start("startup"), undefined);
  const signal = await building.promise;
  stop("reload");
  register();
  start("reload");
  const firstUse = ensureWebRun(runtime);
  assert.equal(signal.aborted, false);
  stop("quit");
  assert.equal(signal.aborted, true);
  for (const attempt of [...attempts, firstUse]) await assert.rejects(attempt, /SIGTERM/);
  assert.equal(installs, 1);
  assert.deepEqual(notices, []);
});

test("concurrent requests share a pinned install, including across reloads", async (t) => {
  const { runtime, checkout, managed, root } = fixture(t);
  file(join(checkout, "Cargo.toml")); // Unrelated workspace without the crate.
  const reloaded = await import("../src/tools/web-run/resolve-binary.ts?reload");
  const notifications = [];
  const onBuild = message => notifications.push(message);
  let installs = 0;
  const probes = [];
  runtime.spawn = (command, args, options) => {
    assert.equal(options.cwd, root);
    assert.equal(options.windowsHide, true);
    if (args[0] === "--version") {
      probes.push(command);
      return successfulProbe();
    }
    installs++;
    assert.equal(command, "cargo");
    assert.deepEqual(args, ["install", "--git", "https://github.com/luan/agents", "--rev", revision,
      "--root", root, "--locked", "web-run"]);
    return fakeCargo(child => {
      file(managed);
      child.emit("close", 0);
    });
  };
  const paths = await Promise.all([ensureWebRun(runtime, onBuild), reloaded.ensureWebRun(runtime, onBuild)]);
  assert.deepEqual(paths, [managed, managed]);
  assert.equal(await ensureWebRun(runtime, onBuild), managed);
  assert.deepEqual(probes, ["cargo", process.env.RUSTC || "rustc"]);
  assert.equal(installs, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /web-run/);
});

test("failed installs can retry, bound diagnostics, and require the output file", async (t) => {
  const { runtime } = fixture(t);
  runtime.spawn = () => fakeCargo(child => child.emit("error", Object.assign(new Error(), { code: "ENOENT" })));
  await assert.rejects(ensureWebRun(runtime), /cargo was not found/);
  runtime.spawn = (_, args) => args[0] === "--version" ? successfulProbe() : fakeCargo(child => {
    child.stderr.end("old" + "x".repeat(10000) + "last error");
    child.emit("close", 101);
  });
  await assert.rejects(ensureWebRun(runtime), error => {
    assert.match(error.message, /101.*last error/);
    assert.ok(error.message.length < 8200);
    return true;
  });
  runtime.spawn = () => fakeCargo(child => child.emit("close", 0));
  await assert.rejects(ensureWebRun(runtime), /did not produce/);
});
