import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerAudio } from '../src/audio.ts';

test('audio is scoped to the original prompt, provider and live session', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-audio-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const wav = Buffer.from('RIFF0000WAVE');
  await writeFile(join(cwd, 'a b.WAV'), wav);
  const hooks = {}, errors = [], prompts = [];
  let active = ['read', 'read_audio'];
  const listen = registerAudio({getActiveTools: () => active, setActiveTools: names => active = names,
    on: (k, fn) => hooks[k] = fn, registerCommand: (k, c) => hooks[k] = c.handler,
    sendUserMessage: text => prompts.push(text)});
  const ctx = {cwd, model: {provider:'openai-codex', id:'gpt-6.3-astra'}, isIdle: () => true,
    ui: {notify: message => errors.push(message)}};
  await hooks.audio('"a b.WAV" Listen', ctx);
  assert.deepEqual(errors, []);
  assert.match(prompts[0], /Listen$/);
  function request(text = prompts[0], context = ctx) {
    const item = {role:'user', content:[{type:'input_text', text}]};
    hooks.before_provider_request({payload:{input:[item]}}, context);
    return item.content[1];
  }
  assert.deepEqual(request(), {type:'input_audio',audio_url:`data:audio/wav;base64,${wav.toString('base64')}`});
  assert.equal(request('Listen'), undefined);
  assert.equal(request(undefined, {...ctx,model:{...ctx.model,provider:'other'}}), undefined);
  await hooks.audio('clip.mp4', ctx);
  assert.equal(errors.length, 1);
  assert.equal(prompts.length, 1);
  const unsupported = {...ctx, model:{provider:'other',id:'text'}};
  hooks.session_start({}, unsupported);
  assert.deepEqual(active, ['read']);
  await assert.rejects(listen(unsupported, 'a b.WAV'), /cannot receive/);
  hooks.model_select({}, ctx);
  assert.deepEqual(active, ['read', 'read_audio']);
  const output = await listen(ctx, '@a b.WAV');
  const item = {type:'function_call_output',output};
  hooks.before_provider_request({payload:{input:[item]}}, ctx);
  assert.deepEqual(item.output, [request()]);
  const pending = listen(ctx, 'a b.WAV');
  hooks.session_shutdown();
  await assert.rejects(pending, /session ended/);
  assert.equal(request(), undefined);
});

test('audio accepts Pi @ references outside quotes and preserves literal @ inside quotes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-audio-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const prompts = [];
  let command;
  registerAudio({on() {}, registerCommand: (_, c) => command = c, sendUserMessage: text => prompts.push(text)});
  const ctx = {cwd, model:{provider:'openai-codex', id:'gpt-6.3-astra'}, isIdle: () => true,
    ui: {notify: message => assert.fail(message)}};
  for (const name of ['录音 a.wav', '@录音 a.wav']) await writeFile(join(cwd, name), 'RIFF0000WAVE');
  await command.handler('@"录音 a.wav" Listen', ctx);
  await command.handler('"@录音 a.wav" Listen', ctx);
  assert.match(prompts[0], /: 录音 a\.wav\]\nListen$/);
  assert.match(prompts[1], /: @录音 a\.wav\]\nListen$/);
});

test('audio resolves local file URLs and Windows shell paths before opening the file', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-audio-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const file = join(cwd, '录音 1#%.WAV');
  await writeFile(file, 'RIFF0000WAVE');
  const listen = registerAudio({on() {}, registerCommand() {}});
  const ctx = {cwd, model:{provider:'openai-codex', id:'gpt-6.3-astra'}};
  const paths = [file, pathToFileURL(file).href];
  if (process.platform === 'win32' && /^[a-z]:/i.test(file)) {
    const path = '/' + file[0].toLowerCase() + file.slice(2).replaceAll('\\', '/');
    paths.push(path, '/mnt' + path, '/cygdrive' + path);
  }
  for (const path of paths) assert.match(await listen(ctx, path), /: 录音 1#%\.WAV\]$/);
});

test('rejects mislabeled, empty and cancelled audio before attachment', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-audio-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const listen = registerAudio({on() {}, registerCommand() {}});
  const ctx = {cwd, model:{provider:'openai-codex', id:'gpt-6.3-astra'}};
  await writeFile(join(cwd, 'fake.mp3'), 'not a recording');
  await writeFile(join(cwd, 'empty.wav'), '');
  await assert.rejects(listen(ctx, 'fake.mp3'), /header/);
  await assert.rejects(listen(ctx, 'empty.wav'), /nonempty/);
  await assert.rejects(listen(ctx, 'missing.wav', AbortSignal.abort()), {name:'AbortError'});
});
