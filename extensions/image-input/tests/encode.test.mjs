import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const root = process.env.PI_TEST_HOST_ROOT || join(process.env.BUN_INSTALL || join(homedir(), '.bun'), 'install/global/node_modules');
const parentURL = pathToFileURL(join(root, '_pi.js')).href;
registerHooks({ resolve(name, context, next) {
  return next(name, name.startsWith('@earendil-works/') && !context.parentURL?.includes('/node_modules/') ? { ...context, parentURL } : context);
} });
const { encodeAttachment } = await import('../encode.ts');
const { resizeImage } = await import('@earendil-works/pi-coding-agent');
const { getImageDimensions } = await import('@earendil-works/pi-tui');

// A solid 16 × 8 WebP, generated locally so the success path needs no executable.
const red = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoQAAgAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=', 'base64');
function png(width, height, length, alpha = false) {
  function chunk(type, data) {
    const block = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    block.writeUInt32BE(data.length);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = alpha ? 6 : 0;
  const stride = width * (alpha ? 4 : 1) + 1;
  const pixels = Buffer.alloc(stride * height);
  if (alpha) {
    let seed = 5;
    for (let i = 0; i < pixels.length; i++) {
      if (i % stride === 0) continue;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels[i] = (i % stride) % 4 === 0 ? 255 : seed >>> 24;
    }
  }
  const parts = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))];
  if (length) parts.splice(2, 0, chunk('paDd', Buffer.alloc(length - Buffer.concat(parts).length - 12)));
  return { type: 'image', mimeType: 'image/png', data: Buffer.concat(parts).toString('base64'), dimensions: { widthPx: width, heightPx: height } };
}

for (const [mode, limit, quality] of [['高清', 3 * 1024 ** 2, 90], ['小图', 64 * 1024, 75]]) {
  test(`${mode} passthrough boundary and same-size transcode`, async () => {
    const calls = [];
    const encode = async (_, ...args) => { calls.push(args); return red; };
    const source = png(16, 8, limit);
    const original = await encodeAttachment(source, mode, undefined, undefined, encode);
    assert.equal(original.data, source.data);
    assert.equal(original.warning, undefined);
    const result = await encodeAttachment(png(16, 8, limit + 1), mode, undefined, undefined, encode);
    assert.equal(result.data, red.toString('base64'));
    assert.equal(result.mimeType, 'image/webp');
    assert.equal(result.wasResized, false);
    assert.equal(result.warning, undefined);
    assert.deepEqual(calls, [[16, 8, quality]]);
  });
}

test('model dimensions may relax or tighten defaults but small still caps both axes', async () => {
  for (const [mode, limits, width] of [['高清', undefined, 2000], ['高清', { maxWidth: 2400 }, 2400],
    ['小图', { maxWidth: 3000 }, 1800], ['小图', { maxHeight: 4 }, 1500]]) {
    let call;
    const result = await encodeAttachment(png(3000, 8), mode, limits, undefined, async (_, ...args) => {
      call = args;
      throw Error('EPIPE');
    });
    assert.deepEqual(call, [width, Math.round(width * 8 / 3000), mode === '高清' ? 90 : 75]);
    assert.match(result.warning, /Pi/);
    assert.equal(result.width, width);
    assert.deepEqual(getImageDimensions(result.data, result.mimeType), { widthPx: width, heightPx: result.height });
  }
});

test('strict Base64 ceiling even on a tiny source; reject invalid or undecodable data', async () => {
  const source = png(16, 8, 100);
  const result = await encodeAttachment(source, '高清', { maxBytes: source.data.length }, undefined, async () => red);
  assert.ok(result.data.length < source.data.length);
  await assert.rejects(encodeAttachment(source, '原图'), /高清和小图/);
  await assert.rejects(encodeAttachment(source, '高清', { maxBytes: 0 }), /限制/);
  await assert.rejects(encodeAttachment({ ...source, data: source.data.slice(0, 40) }, '高清'), /解码/);
});

test('retry from source at a lower resolution to meet the 512 KiB target', async () => {
  const calls = [];
  const result = await encodeAttachment(png(32, 16, 2 * 1024 ** 2), '小图', undefined, undefined, async (bytes, w, h) => {
    calls.push([bytes.length, w, h]);
    return w === 32 ? Buffer.alloc(1650 * 1024) : red;
  });
  assert.deepEqual(calls, [[2097152, 32, 16], [2097152, 16, 8]]);
  assert.equal(result.wasResized, true);
  assert.equal(result.originalWidth, 32);
  assert.equal(result.width, 16);
});

test('larger encoding keeps compliant source; invalid WebP falls back to Photon', async () => {
  const source = png(16, 8, 70000);
  const result = await encodeAttachment(source, '小图', undefined, undefined, async () => Buffer.alloc(70001));
  assert.equal(result.data, source.data);
  assert.equal(result.warning, undefined);
  for (const invalid of [red.subarray(0, 30), Buffer.from('not webp')]) {
    const fallback = await encodeAttachment(source, '小图', undefined, undefined, async () => invalid);
    assert.match(fallback.warning, /WebP/);
    assert.equal(fallback.data, source.data);
  }
});

test('try lossless before shrinking an unusually compressible PNG a second time', async () => {
  const calls = [];
  const result = await encodeAttachment(png(32, 16), '小图', { maxWidth: 16 }, undefined, async (_, w, h, q, lossless = false) => {
    calls.push([w, h, q, lossless]);
    return lossless ? red : Buffer.alloc(600 * 1024);
  });
  assert.deepEqual(calls, [[16, 8, 75, false], [16, 8, 75, true]]);
  assert.equal(result.data, red.toString('base64'));
  assert.equal(result.warning, undefined);
});

test('oversize PNG with EXIF reports the metadata restriction instead of silently dropping orientation', async () => {
  const source = png(32, 16, 120);
  const bytes = Buffer.from(source.data, 'base64');
  bytes.write('eXIf', bytes.indexOf('paDd'));
  source.data = bytes.toString('base64');
  await assert.rejects(encodeAttachment(source, '高清', { maxWidth: 16 }), /EXIF.*路径/);
});

test('real FFmpeg if available, else Photon; both must survive Pi normalization', async () => {
  const result = await encodeAttachment(png(3200, 320), '高清');
  assert.equal(result.width, 2000);
  assert.equal(result.height, 200);
  if (result.warning) assert.match(result.warning, /Pi/);
  else assert.equal(result.mimeType, 'image/webp');
  const check = await resizeImage(Buffer.from(result.data, 'base64'), result.mimeType);
  assert.equal(check?.data, result.data);
});

test('never silently discard possible animation or alpha', async () => {
  const gif = { type: 'image', mimeType: 'image/gif', data: 'R0lGODlhAgABAIAAAAAAAP///ywAAAAAAgABAAACAgwKADs=', dimensions: { widthPx: 2, heightPx: 1 } };
  await assert.rejects(encodeAttachment(gif, '高清', { maxWidth: 1 }), /GIF/);
  const result = await encodeAttachment(png(320, 160, undefined, true), '小图', { maxWidth: 160 }, undefined, async () => { throw Error('ENOENT'); });
  assert.equal(result.mimeType, 'image/jpeg');
  assert.match(result.warning, /FFmpeg/);
  assert.match(result.warning, /透明/);
  const source = { type: 'image', mimeType: result.mimeType, data: result.data, dimensions: { widthPx: 160, heightPx: 80 } };
  const webp = await encodeAttachment(source, '小图', { maxWidth: 16 }, undefined, async () => red);
  assert.equal(webp.mimeType, 'image/webp');
  assert.equal(webp.width, 16);
});
