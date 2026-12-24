import assert from 'node:assert/strict';
import { arch, platform, release } from 'node:os';
import { basename } from 'node:path';
import test from 'node:test';
import { codexDiagnosticsLogPath } from '../src/diagnostics/logger.ts';
import { buildSSEHeaders, resolveCodexUrl, resolveCodexWebSocketUrl } from '../src/provider/headers.ts';
import { parseSSE } from '../src/provider/sse.ts';

// Capture synchronously, before any dynamic imports can settle.
const initialHeaders = buildSSEHeaders(undefined, undefined, 'account', 'test');
test('the first request identifies the native runtime', () => {
  assert.equal(initialHeaders.get('user-agent'), `pi (${platform()} ${release()}; ${arch()})`);
});

test('diagnostics use the session stem for drive, UNC and POSIX paths', () => {
  for (const sessionFile of [String.raw`C:\Pi Sessions\一.jsonl`, String.raw`\\server\share\一.jsonl`, '/tmp/一.jsonl']) {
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
