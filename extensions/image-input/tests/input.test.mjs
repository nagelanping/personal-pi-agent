import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { imagePaths } from '../paths.ts';

const root = process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), '.bun'), 'install/global/node_modules');
const parentURL = pathToFileURL(join(root, '_pi.js')).href;
registerHooks({ resolve(name, context, next) {
  return next(name, name.startsWith('@earendil-works/') && !context.parentURL?.includes('/node_modules/') ? { ...context, parentURL } : context);
} });
const { register } = await import('../index.ts');
const { readClipboard, imageFromBytes, maxBytes } = await import('../clipboard.ts');
const { getImageDimensions, visibleWidth } = await import('@earendil-works/pi-tui');
const { formatDimensionNote } = await import('@earendil-works/pi-coding-agent');

function png(width) {
  const chunk = (type, data) => {
    const block = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    block.writeUInt32BE(data.length);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(8, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * 8))), chunk('IEND', Buffer.alloc(0))]);
}
const block = width => ({ type: 'image', mimeType: 'image/png', data: png(width).toString('base64') });
const theme = { borderColor: s => s, fg: (_, s) => s };
function setup({ cwd = process.cwd(), encode, store, clipboard, mode = 'tui', settings = {} } = {}) {
  const handlers = {}, shortcuts = {}, notices = [], entries = [];
  let factory, editor, widget;
  const ctx = { cwd, mode, model: { input: ['image'] }, sessionManager: { buildSessionProjection: () => ({ entries: [] }) }, ui: {
    getEditorComponent: () => factory,
    setEditorComponent(f) {
      factory = f;
      editor = f?.({ requestRender() {}, terminal: { rows: 25 } }, theme, {
        matches: (data, key) => (key === 'app.clipboard.pasteImage' && ['\x16', '\x1bv'].includes(data)) ||
          (key === 'tui.editor.deleteCharBackward' && data === '\x7f') ||
          (key === 'tui.input.submit' && data === '\r') || (key === 'app.message.followUp' && data === '\x1b\r') ||
          (key === 'app.interrupt' && data === '\x1b') || (key === 'app.clear' && data === '\x03'),
      });
      if (editor) editor.focused = true;
    },
    getEditorText: () => editor.getExpandedText(), setEditorText: t => editor.setText(t),
    notify: text => notices.push(text), setWidget: (_, f) => { widget = typeof f === 'function' ? f({}, theme) : f; },
  } };
  register({ on: (name, h) => { handlers[name] = h; }, registerShortcut: (k, v) => { shortcuts[k] = v.handler; },
    appendEntry: (_, data) => entries.push({ data }), registerEntryRenderer: (_, render) => { handlers.render = render; },
    getSettings: () => settings,
  }, clipboard ?? (async () => block(1230)), encode, store ?? { save: () => assert.fail('unexpected cache write'), release() {} });
  handlers.session_start({}, ctx);
  return { handlers, ctx, editor, notices, entries, widget: () => widget,
    key: k => shortcuts[k](ctx), paste: text => editor.handleInput(`\x1b[200~${text}\x1b[201~`),
    async send(extra = {}) {
      const text = editor.getExpandedText();
      editor.setText('');
      return handlers.input({ text, source: 'interactive', ...extra }, ctx);
    },
  };
}

test('whole paths only: quoted Windows drives, URI, shell escapes, reject prose and remote paths', () => {
  assert.deepEqual(imagePaths('"C:\\a b.PNG" D:\\b.jpg', '', false, true), ['C:\\a b.PNG', 'D:\\b.jpg']);
  assert.deepEqual(imagePaths('file:///C:/a%20b.png', '', false, true), ['C:\\a b.png']);
  const path = "C:\\O'Neil\\a.jpg";
  assert.deepEqual(imagePaths(path, '', false, true), [path]);
  for (const s of ["'C:\\a.png", 'file:///C:/a.png?x', 'file:///C:/a.png#x']) assert.equal(imagePaths(s, '', true, true), undefined);
  assert.deepEqual(imagePaths("'/a a.png' /b\\ b.webp", '', false, false), ['/a a.png', '/b b.webp']);
  assert.equal(imagePaths('a.png', '/bad\x1bdir', true, false), undefined);
  assert.equal(imagePaths('bad\x1b/../a.png', '/tmp', true, false), undefined);
  assert.equal(imagePaths('a.png', '\\\\share\\dir', true, true), undefined);
  for (const s of ['see /a.png', '/a.png and /b.png', 'foo.png', 'file://remote/a.png', '//server/foo.png', 'https://a/b.png', '/a.txt']) assert.equal(imagePaths(s, ''), undefined);
});

test('Windows preserves path separators and decodes apostrophes only in PowerShell single quotes', () => {
  const path = String.raw`C:\新 图\ 1.png`;
  assert.deepEqual(imagePaths(`"${path}"`, '', false, true), [path]);
  assert.equal(imagePaths(String.raw`C:\dir\ 1.png`, '', true, true), undefined);
  assert.deepEqual(imagePaths(String.raw`'C:\O''Neil\新 图.png'`, '', false, true), [String.raw`C:\O'Neil\新 图.png`]);
  assert.deepEqual(imagePaths(String.raw`"C:\O''Neil\新 图.png"`, '', false, true), [String.raw`C:\O''Neil\新 图.png`]);
});

test('split bracketed drop, snapshot, mixed sources, order, duplicate, existing blocks, chat preview and expiry', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-image-input-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, '新 图.png');
  writeFileSync(path, png(60));
  const { handlers, editor, widget, key, send, ctx, entries, paste } = setup({ cwd });
  for (const command of ['  !!cat', '/codex', ' /model', '/skill:example']) {
    editor.setText(`${command}\n`);
    paste(`"${path}"`);
    await key('f8');
    assert.equal(editor.getText(), `${command}\n"${path}"`);
  }
  editor.setText('');
  paste('这里讨论 ' + path);
  assert.equal(editor.getText(), '这里讨论 ' + path);
  editor.setText('');
  editor.handleInput('\x1b[200~');
  editor.handleInput(`"${path}"\x1b[201~`);
  const a = editor.getText();
  assert.match(a, /路径/);
  assert.ok(widget().render(80).join('').includes(a));
  for (const command of ['!cat', '/codex']) {
    editor.setText(`${command} ${a}`);
    editor.handleInput('\r');
    editor.handleInput('\x1b\r');
    assert.equal(editor.getText(), `${command} ${a}`);
  }
  writeFileSync(path, png(90));
  editor.setText(`${a}\n"新 图.png"`);
  await key('f8');
  const b = editor.getText().split('\n')[1];
  assert.notEqual(a, b);
  editor.setText(`看${b}和${a}${a}`);
  await key('f7');
  assert.match(editor.getText(), /高清/);
  assert.ok(editor.render(24).every(line => visibleWidth(line) <= 24));
  const result = await send({ images: [block(36)] });
  assert.equal(result.action, 'transform');
  assert.deepEqual(result.images, [block(36), block(90), block(60)]);
  assert.ok(!result.text.includes('.png'));
  handlers.message_end({ message: { role: 'user', content: [{type:'text',text:result.text}, ...result.images] } }, ctx);
  const render = expanded => handlers.render(entries[0], { expanded }, theme);
  assert.match(render(false).render(80)[0], /图片 × 3 · F9 展开/);
  assert.ok(render(true).render(80).length >= 4);
  assert.ok(render(true).render(9).every(line => visibleWidth(line) <= 9));
  assert.equal((await send({ text: result.text })).action, 'handled');
});

function fileFixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-image-file-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, '新 图.png');
  writeFileSync(path, png(40));
  return { cwd, path };
}

test('F8 paths stay editable in the queue and reach a text-only model without sending image bytes', async t => {
  const { cwd, path } = fileFixture(t);
  const { editor, handlers, key, send, ctx, entries } = setup({ cwd, settings: { images: { blockImages: true } } });
  ctx.model.input = ['text'];
  editor.setText('看这里\n"新 图.png"');
  await key('f8');
  const text = editor.getText();
  assert.match(text, /^看这里\n\[路径#[a-f0-9]{12}\]$/);
  const end = content => handlers.message_end({ message: { role: 'user', content } }, ctx);
  editor.addToHistory(text);
  assert.equal(end(text), undefined, 'history alone must not expose the local path');
  const queued = await send({ streamingBehavior: 'followUp' });
  assert.match(queued.text, /^看这里\n\[路径#[a-f0-9]{12}\]$/);
  assert.notEqual(queued.text, text);
  assert.equal(queued.images, undefined);
  assert.equal((await send({ text: text.replace('路径', '高清'), streamingBehavior: 'steer' })).action, 'handled');
  assert.equal((await send({ text, streamingBehavior: 'steer' })).action, 'handled');
  assert.equal(end(queued.text).message.content, `看这里\n[本地图片，按需读取：${JSON.stringify(path)}]`);
  assert.equal(end(queued.text), undefined);
  assert.equal(entries.length, 0);
  assert.equal((await send({ text })).action, 'handled');
});

test('file then clipboard share the current mode; switching to attachments avoids a cache write and path disclosure', async t => {
  const { cwd, path } = fileFixture(t);
  const { editor, handlers, paste, key, send, ctx, notices, entries } = setup({ cwd });
  paste(`"${path}"`);
  await editor.handleInput('\x16');
  const paths = editor.getText();
  assert.equal(paths.match(/路径#/g).length, 2);
  assert.match(notices.at(-1), /提交时/);
  await key('f7');
  const result = await send();
  assert.deepEqual(result.images, [block(40), block(1230)]);
  assert.equal(result.text.includes(path), false);
  assert.equal(handlers.message_end({ message: { role: 'user', content: paths } }, ctx), undefined);
  handlers.message_end({ message: { role: 'user', content: [{ type: 'text', text: result.text }, ...result.images] } }, ctx);
  assert.equal(entries.length, 1);
});

test('clipboard path saves once on submission, not on F7; dequeue can switch back without sending the path', async t => {
  const { cwd } = fileFixture(t);
  const path = join(cwd, 'temporary.png');
  let writes = 0;
  const store = { save: async image => { writes++; writeFileSync(path, Buffer.from(image.data, 'base64')); return path; }, release() {} };
  const { editor, handlers, key, send, ctx } = setup({ cwd, store });
  await editor.handleInput('\x16');
  await key('f7');
  assert.match(editor.getText(), /小图#/);
  await key('f7');
  assert.match(editor.getText(), /路径#/);
  assert.equal(writes, 0);
  const queued = await send({ streamingBehavior: 'steer' });
  assert.equal(writes, 1);
  editor.setText(queued.text);
  const retry = await send();
  assert.equal(writes, 1);
  editor.setText(retry.text);
  await key('f7');
  const result = await send();
  assert.deepEqual(result.images, [block(1230)]);
  assert.equal(handlers.message_end({ message: { role: 'user', content: queued.text } }, ctx), undefined);
  assert.match(result.text, /^\[高清#[a-f0-9]{12}\]$/);
});

test('removed paths fail without leaking filesystem errors; the attachment snapshot still works', async t => {
  const { cwd, path } = fileFixture(t);
  const { paste, editor, key, send, notices } = setup({ cwd });
  paste(`"${path}"`);
  rmSync(path);
  assert.equal((await send()).action, 'handled');
  assert.ok(!notices.at(-1).includes(cwd));
  assert.match(editor.getText(), /路径#/);
  await key('f7');
  assert.deepEqual((await send()).images, [block(40)]);
});

test('oversize files remain path-only and preserve pre-existing Pi image blocks; legacy originals cannot be resent', async t => {
  const { cwd, path } = fileFixture(t);
  truncateSync(path, maxBytes + 1);
  const { handlers, ctx, paste, key, send, notices, widget } = setup({ cwd });
  paste(`"${path}"`);
  assert.deepEqual(widget(), [path]);
  await key('f7');
  assert.equal((await send()).action, 'handled');
  assert.match(notices.at(-1), /仅支持路径/);
  await key('f7');
  await key('f7');
  const result = await send({ images: [block(8)] });
  const message = { role: 'user', content: [{ type: 'text', text: result.text }, ...result.images] };
  const { content } = handlers.message_end({ message }, ctx).message;
  assert.ok(content[0].text.includes(JSON.stringify(path)));
  assert.deepEqual(content[1], block(8));
  assert.equal((await send({ text: '[原图#0123456789ab]' })).action, 'handled');
  assert.match(notices.at(-1), /旧版/);
});

test('repeated fallback notices are shown once per batch', async () => {
  const { editor, send, notices } = setup({ encode: async () => ({ ...block(42), warning: 'fallback' }) });
  await editor.handleInput('\x16');
  await editor.handleInput('\x16');
  assert.deepEqual((await send()).images, [block(42), block(42)]);
  assert.deepEqual(notices, ['fallback']);
});

test('model image-count limits include Pi attachments and count repeated markers only once', async () => {
  for (const key of ['maxPerMessage', 'maxPerRequest']) {
    const { editor, ctx, send, notices } = setup();
    await editor.handleInput('\x16');
    const tag = editor.getText();
    ctx.model.inputLimits = { images: { [key]: 1 } };
    assert.equal((await send({ images: [block(123)] })).action, 'handled');
    assert.match(notices.at(-1), /最多可附 1 张/);
    const single = await send({ text: tag + tag });
    assert.deepEqual(single.images, [block(1230)]);
    assert.equal(single.text.slice(0, tag.length), single.text.slice(tag.length));
  }
});

test('compaction queue, dequeue and retry keep the original high-definition snapshots', async () => {
  const { editor, send, ctx, handlers } = setup();
  await editor.handleInput('\x1bv');
  const pending = editor.getText();
  editor.addToHistory(pending);
  editor.setText('');
  await editor.handleInput('\x16');
  const order = [];
  const [queued] = await Promise.all([pending, 'correction'].map(text =>
    handlers.input({ text, source: 'interactive', streamingBehavior: 'followUp' }, ctx)
      .then(result => { order.push(text); return result; })));
  assert.deepEqual(order, [pending, 'correction']);
  assert.equal(queued.action, 'transform');
  assert.match(queued.text, /高清/);
  editor.setText(`${queued.text}\n\n${editor.getText()}`);
  const original = await send();
  assert.deepEqual(original.images, [block(1230), block(1230)]);
  const message = { role: 'user', content: [{ type: 'text', text: original.text }, ...original.images] };
  assert.equal(handlers.message_end({ message }, ctx), undefined);
});

test('high-definition honors stricter model limits and replaces Pi’s intermediate scale hint', async () => {
  const { editor, send, ctx, handlers } = setup();
  await editor.handleInput('\x16');
  ctx.model.inputLimits = { images: { resize: { maxWidth: 800 } } };
  const result = await send({ streamingBehavior: 'steer' });
  const [image] = result.images;
  const { widthPx, heightPx } = getImageDimensions(image.data, image.mimeType);
  assert.equal(widthPx, 800);
  const intermediate = formatDimensionNote({ ...block(640), originalWidth: widthPx, originalHeight: heightPx,
    wasResized: true, width: 640, height: 8 });
  const delivered = { role: 'user', content: [{ type: 'text', text: `${result.text}\n\n${intermediate}` }, block(640)] };
  const final = handlers.message_end({ message: delivered }, ctx);
  assert.match(final.message.content[0].text, /Image 1:.*original 1230x8, displayed at 640x/);
  assert.ok(!final.message.content[0].text.includes(intermediate));
});

test('only the finalized message explains the scale of each resized screenshot', async () => {
  const { editor, handlers, ctx, send } = setup();
  ctx.model.inputLimits = { images: { resize: { maxWidth: 1024 } } };
  await editor.handleInput('\x16');
  const queued = await send({ streamingBehavior: 'steer', images: [block(6)] });
  assert.match(queued.text, /^\[高清#[a-f0-9]{12}\]$/, 'dequeue must restore the editable draft without generated hints');
  const message = { role: 'user', content: [{ type: 'text', text: queued.text }, ...queued.images] };
  const result = handlers.message_end({ message }, ctx);
  assert.match(result.message.content[0].text, /Image 2:.*original 1230x8, displayed at 1024x/);
  assert.deepEqual(result.message.content.slice(1), queued.images);
  assert.equal(handlers.message_end({ message }, ctx), undefined);
});

test('coalesced terminal input keeps the prefix before a paste and respects command mode', () => {
  const { editor } = setup();
  editor.handleInput('a\x1b[200~text\x1b[201~b');
  assert.equal(editor.getText(), 'atextb');
  editor.setText('');
  editor.handleInput('!\x1b[200~/tmp/');
  editor.handleInput('file.png\x1b[201~');
  assert.equal(editor.getText(), '!/tmp/file.png');
});

test('non-interactive input, prose, expired drafts and plain text models', async () => {
  assert.equal(setup({ mode: 'rpc' }).editor, undefined);
  const { editor, handlers, key, send, ctx } = setup();
  await editor.handleInput('\x16');
  await key('f7');
  const text = editor.getText();
  for (const source of ['rpc','extension']) assert.equal((await send({ text, source })).action, 'continue');
  assert.equal((await send({ text: '看 /a.png [#image 1]' })).action, 'continue');
  assert.equal((await send({ text: text + text.replace('小图', '高清'), streamingBehavior: 'followUp' })).action, 'handled');
  ctx.model.input = ['text'];
  assert.equal((await send({ text })).action, 'handled');
  ctx.model.input = ['image'];
  handlers.session_tree({ newLeafId: null }, ctx);
  assert.equal((await send()).action, 'handled');
  handlers.session_shutdown({}, ctx);
  assert.equal(ctx.ui.getEditorComponent(), undefined);
});

test('failed preflight never sends partial input or overwrites a newer draft; shutdown invalidates in-flight work', async () => {
  for (const shutdown of [true, false]) {
    const { editor, handlers, key, send, ctx } = setup({ encode: async () => { throw Error('encode failed'); } });
    await editor.handleInput('\x16');
    await key('f7');
    const result = send();
    await Promise.resolve(); // Allow the queued preflight to start.
    editor.setText('new draft');
    if (shutdown) handlers.session_shutdown({}, ctx);
    assert.equal((await result).action, 'handled');
    assert.equal(editor.getText(), 'new draft');
  }
});

test('normal text, shell commands and clipboard fallback remain Pi editor input', async () => {
  let reads = 0;
  const { editor, paste, send } = setup({ clipboard() { reads++; return undefined; } });
  editor.onPasteImage = () => editor.insertTextAtCursor('普通文字');
  await editor.handleInput('\x16');
  paste('\n代码中的路径 /a.png 不是附件');
  assert.equal(editor.getText(), '普通文字\n代码中的路径 /a.png 不是附件');
  assert.equal((await send()).action, 'continue');
  editor.setText('!ls ');
  paste('/a.png');
  assert.equal(editor.getText(), '!ls /a.png');
  await editor.handleInput('\x16');
  editor.setText('   !!cat ');
  await editor.handleInput('\x1bv');
  assert.equal(editor.getText(), '   !!cat 普通文字');
  assert.equal(reads, 1);
});

test('Backspace at draft end removes just one attachment', async () => {
  const { editor, send, widget } = setup();
  editor.setText('文字');
  await editor.handleInput('\x16');
  editor.handleInput('\x7f');
  assert.equal(editor.getText(), '文字');
  assert.equal(widget(), undefined);
  assert.equal((await send()).action, 'continue');
});

test('content signatures, not paths, determine the image type and size limit', () => {
  for (const [data, format] of [
    [png(5), 'png'], [Buffer.from('ffd8ffe1', 'hex'), 'jpeg'],
    [Buffer.from('GIF87a'), 'gif'], [Buffer.from('GIF89a'), 'gif'], [Buffer.from('RIFF....WEBP'), 'webp'],
  ]) {
    assert.deepEqual(imageFromBytes(data), { type: 'image', mimeType: `image/${format}`, data: data.toString('base64') });
  }
  for (const invalid of ['RIFF....WAVE', 'GIF88a', 'png']) assert.throws(() => imageFromBytes(Buffer.from(invalid)), /PNG/);
  assert.throws(() => imageFromBytes(Buffer.alloc(maxBytes + 1)), /24 MiB/);
});

test('Wayland never falls through to stale X11 data, including on empty, text or failure', async () => {
  const calls = [];
  const read = (types, data) => readClipboard(new AbortController().signal, {
    platform: 'linux', kernel: 'Linux', env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
    native: () => assert.fail('read X11'), command: async (name, args) => {
      assert.equal(name, 'wl-paste');
      calls.push(args);
      if (types instanceof Error) throw types;
      return args.includes('--list-types') ? Buffer.from(types) : data;
    },
  });
  assert.equal(await read(''), null);
  assert.equal(await read('text/plain;charset=utf-8\n', Buffer.from('正文\n')), '正文\n');
  assert.deepEqual(await read('text/plain\nimage/jpeg\nimage/png\n', png(42)), block(42));
  assert.deepEqual(calls.at(-1), ['--no-newline', '--type', 'image/png']);
  await assert.rejects(read(new Error('timeout')), /timeout/);
  await assert.rejects(read('image/png', Buffer.from('corrupt')), /PNG/);
});

test('X11 native reads distinguish no image from unavailable; xclip reads only a listed target', async () => {
  const read = getImage => readClipboard(new AbortController().signal, {
    platform: 'linux', env: { DISPLAY: ':0' }, kernel: 'Linux',
    native: () => ({ getImage, getText: async () => 'text' }),
    command: async (name, args) => {
      assert.equal(name, 'xclip');
      if (args.at(-1) === 'TARGETS') return Buffer.from('image/png\n');
      assert.equal(args.at(-1), 'image/png');
      return png(16);
    },
  });
  assert.deepEqual(await read(async () => png(7)), block(7));
  assert.deepEqual(await read(async () => undefined), block(16));
  assert.equal(await read(async () => null), 'text');
  await assert.rejects(read(async () => { throw Error('transfer'); }), /transfer/);
});

test('Windows native DIB becomes PNG; Windows without a helper and WSL use PowerShell without temp files', async () => {
  const signal = new AbortController().signal;
  const bmp = Buffer.alloc(58); // One 24-bit pixel, with a BITMAPINFOHEADER
  bmp.write('BM'); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  const image = await readClipboard(signal, { platform: 'win32', env: {}, native: () => ({ getImage: async () => bmp }) });
  assert.equal(image.mimeType, 'image/png');
  assert.deepEqual(getImageDimensions(image.data, image.mimeType), { widthPx: 1, heightPx: 1 });
  bmp.writeInt32LE(8000, 18);
  bmp.writeInt32LE(-6000, 22);
  await assert.rejects(readClipboard(signal, { platform: 'win32', env: {}, native: () => ({ getImage: async () => bmp }) }), /4000 万像素/);
  for (const platform of ['linux', 'win32']) {
    const read = bytes => readClipboard(signal, {
      platform, kernel: 'microsoft-standard-WSL2', env: { DISPLAY: ':0' },
      native: () => { assert.equal(platform, 'win32'); },
      command: async (exe, args, sig) => {
        assert.equal(exe, 'powershell.exe');
        assert.ok(args.includes('-NoProfile') && args.includes('-STA'));
        assert.equal(sig, signal);
        return bytes;
      },
    });
    assert.deepEqual(await read(png(22)), block(22));
    assert.equal(await read(Buffer.from('\0中文')), '中文');
    assert.equal(await read(Buffer.from([0])), null);
  }
});

test('slow paste preserves subsequent keys and submits the image before starting the next draft', async () => {
  const clip = Promise.withResolvers();
  const { editor, handlers, ctx } = setup({ clipboard: () => clip.promise });
  let submitted;
  editor.onSubmit = text => { submitted = text; };
  editor.setText('前');
  const pending = editor.handleInput('\x16');
  editor.handleInput('后');
  editor.handleInput('\r');
  editor.handleInput('新');
  assert.equal(submitted, undefined);
  clip.resolve(block(43));
  await pending;
  assert.match(submitted, /^前\[高清#\w+\]后$/);
  assert.equal(editor.getText(), '新');
  assert.deepEqual((await handlers.input({ text: submitted, source: 'interactive' }, ctx)).images, [block(43)]);
});

test('no stale paste or delayed submission after cancellation, draft replacement, branch switch or reload', async () => {
  for (const action of ['escape', 'replace', 'tree', 'shutdown']) {
    const clip = Promise.withResolvers();
    let signal;
    const { editor, ctx, handlers, notices } = setup({ clipboard: s => { signal = s; return clip.promise; } });
    editor.onSubmit = () => assert.fail('delayed submission');
    editor.setText('draft');
    const pending = editor.handleInput('\x16');
    editor.handleInput('\r');
    if (action === 'tree') handlers.session_tree({ newLeafId: null }, ctx);
    if (action === 'replace') editor.setText('new');
    if (action === 'shutdown') handlers.session_shutdown({}, ctx);
    if (action === 'escape') editor.handleInput('\x1b');
    assert.ok(signal.aborted);
    clip.resolve(block(12));
    await pending;
    assert.equal(editor.getText(), action === 'replace' ? 'new' : 'draft');
    assert.deepEqual(notices, []);
  }
});

test('empty, failed and plain-text clipboard reads cannot submit an unintended message', async () => {
  for (const value of [null, Error('failed'), '/tmp/a.png', 'a\x1b[201~\rb']) {
    const { editor, notices } = setup({ clipboard: async () => {
      if (value instanceof Error) throw value;
      return value;
    } });
    editor.onPasteImage = () => assert.fail('duplicate clipboard read');
    editor.onSubmit = () => assert.fail('unseen text sent');
    editor.onAction('app.message.followUp', () => assert.fail('unseen text queued'));
    const read = editor.handleInput('\x16');
    editor.handleInput('\r');
    editor.handleInput('\x1b\r');
    await read;
    assert.match(notices.at(-1), /未发送/);
    if (value instanceof Error) assert.match(notices[0], /failed/);
    assert.equal(editor.getText(), typeof value === 'string' ? value.replace('\x1b', '').replace('\r', '\n') : '');
  }
});

test('Pi preferences and extension shortcuts take precedence over preview, submission and paste', async () => {
  const settings = { terminal: { showImages: false }, images: { blockImages: true } };
  const { editor, send, widget, notices } = setup({ settings });
  editor.onExtensionShortcut = data => data === '\x16';
  await editor.handleInput('\x16');
  assert.equal(editor.getText(), '');
  await editor.handleInput('\x1bv');
  assert.equal(widget().render(80).length, 1);
  assert.equal((await send()).action, 'handled');
  assert.match(notices.at(-1), /禁用图片/);
  assert.match(editor.getText(), /高清/);
});

test('a custom Ctrl+V page binding keeps precedence while autocomplete is open', () => {
  let reads = 0, shortcuts = 0;
  const { editor } = setup({ clipboard: async () => { reads++; return null; } });
  const original = editor.keys.matches;
  editor.keys.matches = (data, key) => (key === 'tui.select.pageDown' && data === '\x16') || original(data, key);
  editor.isShowingAutocomplete = () => true;
  editor.onExtensionShortcut = () => { shortcuts++; return false; };
  editor.handleInput('\x16');
  assert.equal(reads, 0);
  assert.equal(shortcuts, 1);
});

test('fullscreen cursor clicks show and hide the draft preview without changing its contents', async () => {
  const { editor, widget } = setup();
  editor.setText('test ');
  await editor.handleInput('\x16');
  const text = editor.getText();
  editor.render(80);
  const click = x => editor.handleMouse({ button: 'left', type: 'click', x, y: 1, width: 80 });
  click(1);
  assert.equal(widget(), undefined);
  click(10);
  assert.match(widget().render(80)[0], /高清/);
  assert.equal(editor.getText(), text);
});

test('focus loss before or during replay never submits to a hidden editor', async () => {
  for (const before of [true, false]) {
    const { editor } = setup();
    editor.onSubmit = () => assert.fail('submitted off focus');
    editor.onExtensionShortcut = data => {
      if (data !== '\x0c') return false;
      editor.focused = false; // Model selector
      return true;
    };
    const read = editor.handleInput('\x16');
    if (before) editor.focused = false;
    else editor.handleInput('\x0c');
    editor.handleInput('\r');
    await read;
    assert.equal(editor.focused, false);
    assert.equal(!!editor.getText(), !before);
  }
});

test('failed preflight does not erase a second paste or its buffered keys', async () => {
  const clip = Promise.withResolvers();
  let first = true;
  const { editor, send } = setup({
    clipboard() { if (!first) return clip.promise; first = false; return block(8); },
    encode: async () => { throw Error('encode failed'); },
  });
  await editor.handleInput('\x16');
  const old = editor.getText();
  const failed = send();
  const pending = editor.handleInput('\x16');
  editor.handleInput('B');
  assert.equal((await failed).action, 'handled');
  clip.resolve(block(34));
  await pending;
  assert.match(editor.getText(), /^\[高清#\w+\]B$/);
  assert.ok(!editor.getText().includes(old));
});

test('coalesced paste and Enter are replayed as distinct events', async () => {
  const frame = '\x1b[200~正文\x1b[201~\r';
  const { editor } = setup();
  let text;
  editor.onSubmit = value => { text = value; };
  await editor.handleInput('\x16' + frame);
  assert.match(text, /^\[高清#\w+\]正文$/);
  const plain = setup({ clipboard: async () => '文字' });
  plain.editor.onSubmit = () => assert.fail('text submitted without confirmation');
  const pending = plain.editor.handleInput('\x16');
  plain.editor.handleInput(frame);
  await pending;
  assert.equal(plain.editor.getText(), '文字正文');
});

test('F9 operates independently of Ctrl+O and a same-branch /edit keeps the preview', async () => {
  const settings = { terminal: { showImages: true } };
  const { editor, ctx, handlers, entries, send, key } = setup({ settings });
  await editor.handleInput('\x16');
  const queued = await send();
  const message = { role: 'user', content: [{ type: 'text', text: queued.text }, ...queued.images] };
  handlers.message_end({ message }, ctx);
  const render = () => handlers.render(entries[0], { expanded: false }, theme);
  const mounted = render();
  assert.equal(mounted.render(80).length, 1);
  settings.terminal.showImages = false;
  assert.doesNotMatch(mounted.render(80)[0], /F9/);
  settings.terminal.showImages = true;
  assert.match(mounted.render(80)[0], /F9 展开/);
  await key('f9');
  assert.ok(mounted.render(80).length > 1);
  settings.terminal.showImages = false;
  assert.equal(mounted.render(80).length, 1);
  settings.terminal.showImages = true;
  ctx.sessionManager = {
    getEntry: () => ({ type: 'context_edit', parentId: 'base' }),
    buildSessionProjection: () => ({ entries: [
      { sourceEntry: { id: 'key', type: 'custom', customType: 'image-input-preview', data: entries[0].data }, messages: [] },
      { sourceEntry: { type: 'message', parentId: 'key', message }, messages: [message] },
    ] }),
  };
  handlers.session_tree({ newLeafId: 'edit', oldLeafId: 'base' }, ctx);
  assert.ok(render().render(80).length > 1);
  await key('f9');
  assert.equal(mounted.render(80).length, 1);
  handlers.session_shutdown({}, ctx);
  const beforeStart = render();
  assert.deepEqual(beforeStart.render(80), []);
  handlers.session_start({}, ctx);
  assert.match(beforeStart.render(80)[0], /F9 展开/);
  await key('f9');
  assert.match(beforeStart.render(80)[0], /F9 收起/);
  ctx.sessionManager.buildSessionProjection = () => ({ entries: [] });
  handlers.session_compact({}, ctx);
  assert.deepEqual(mounted.render(80), []);
  handlers.session_tree({ newLeafId: 'other', oldLeafId: 'edit' }, ctx);
  assert.equal(render(), undefined);
  assert.deepEqual(mounted.render(80), []);
});

test('scale notes use EXIF-oriented source dimensions and preserve matching prompt text', async () => {
  const { editor, handlers, ctx, send } = setup({
    encode: async () => ({ ...block(512), wasResized: true, originalWidth: 800, originalHeight: 1600, width: 512, height: 1024 }),
  });
  const quote = '[Image: original 512x1024, displayed at 400x8. Multiply coordinates by 1.28 to map to original image.]';
  await editor.handleInput('\x16');
  editor.insertTextAtCursor(`\n\n${quote}`);
  const result = await send();
  const message = { role: 'user', content: [{ type: 'text', text: `${result.text}\n\n${quote}` }, block(400)] };
  const final = handlers.message_end({ message }, ctx).message.content[0].text;
  assert.ok(final.startsWith(result.text + '\n\nImage 1:'));
  assert.match(final, /original 800x1600, displayed at 400x8\. Multiply coordinates by 2\.00/);
});
