import assert from 'node:assert/strict';
import { arch, platform, release } from 'node:os';
import { basename } from 'node:path';
import test from 'node:test';
import { codexDiagnosticsLogPath } from '../src/diagnostics/logger.ts';
import { expandLocalPath } from '../src/local-path.ts';
import { buildSSEHeaders, resolveCodexUrl, resolveCodexWebSocketUrl } from '../src/provider/headers.ts';
import { parseSSE } from '../src/provider/sse.ts';
import { resolveWebSocketProxyForTarget } from '../src/provider/websocket-connection.ts';

// Capture synchronously, before any dynamic imports can settle.
const initialHeaders = buildSSEHeaders(undefined, undefined, 'account', 'test');
test('the first request identifies the native runtime', () => {
  assert.equal(initialHeaders.get('user-agent'), `pi (${platform()} ${release()}; ${arch()})`);
});

test('only Windows interprets Git Bash, WSL and Cygwin drive prefixes', () => {
  for (const path of ['/d/录音/1.wav', '/mnt/d/录音/1.wav', '/cygdrive/D/录音/1.wav']) {
    assert.equal(expandLocalPath(path, 'win32'), 'D:\\录音\\1.wav');
    assert.equal(expandLocalPath(path, 'linux'), path);
  }
  for (const path of ['//server/share/1.wav', '\\\\server\\share\\1.wav', '/mnt/data/1.wav', 'D:\\dir\\1.wav']) {
    assert.equal(expandLocalPath(path, 'win32'), path);
  }
  assert.equal(expandLocalPath('~\\1.wav', 'linux'), '~\\1.wav');
});

test('scoped WebSocket proxy overrides restore the exact environment names and values', async t => {
  const keys = () => Object.keys(process.env).filter(k => /^(https|all|no)_proxy$/i.test(k));
  const snapshot = () => Object.fromEntries(keys().map(k => [k, process.env[k]]));
  const clear = () => { for (const key of keys()) delete process.env[key]; };
  const saved = snapshot();
  t.after(() => { clear(); Object.assign(process.env, saved); });
  clear();
  if (process.platform === 'win32') process.env.HtTpS_PrOxY = 'http://original.invalid';
  else {
    process.env.HTTPS_PROXY = 'http://upper.invalid';
    process.env.https_proxy = 'http://lower.invalid';
  }
  const expected = snapshot();
  const url = 'wss://example.invalid/';
  const proxy = 'http://scoped.invalid';
  assert.equal(await resolveWebSocketProxyForTarget(url, { HTTPS_PROXY: proxy }), proxy);
  assert.equal(await resolveWebSocketProxyForTarget(url, { https_proxy: '' }), undefined);
  assert.equal(await resolveWebSocketProxyForTarget(url, { NO_PROXY: '*' }), undefined);
  assert.deepEqual(snapshot(), expected);
});

test('diagnostics use the session stem for drive, UNC and POSIX paths', () => {
  for (const sessionFile of ['C:\\Pi Sessions\\一.jsonl', '\\\\server\\share\\一.jsonl', '/tmp/一.jsonl']) {
    assert.equal(basename(codexDiagnosticsLogPath({ agentDir: '.', sessionFile, sessionId: 'fallback' })), '一.log');
  }
});

test('SSE and WebSocket endpoints preserve queries without appending to them', () => {
  for (const suffix of ['', '/codex/', '/codex/responses//']) {
    const base = ` https://example.org/api${suffix}?route=a%2Fb&v=2#fragment `;
    const endpoint = 'example.org/api/codex/responses?route=a%2Fb&v=2';
    assert.equal(resolveCodexUrl(base), `https://${endpoint}`);
    assert.equal(resolveCodexWebSocketUrl(base), `wss://${endpoint}`);
  }
});

test('SSE dispatches a CR-delimited event while the connection remains open', async () => {
  const response = new Response(new ReadableStream({ start(controller) {
    for (const part of ['data: {"type":\r', '\n', 'data: "response.done"}\r', '\r']) {
      controller.enqueue(new TextEncoder().encode(part));
    }
  }}));
  const events = parseSSE(response, undefined, 100);
  try {
    assert.deepEqual((await events.next()).value, { type: 'response.done' });
  } finally {
    await events.return();
  }
  assert.equal(response.body.locked, false);
});
