import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * An image as **inference material, never conversation bytes** (`docs/agent/image-reading`).
 *
 * The pure half is proved directly: the media type comes from the file's own magic number
 * rather than its name, the size bound is a bound and not a suggestion, and a message with
 * no image comes back by identity so a picture-free conversation is byte-for-byte what it
 * was. The wiring half is proved against a local stub provider: the OpenAI-compatible
 * surface receives content *parts*, Ollama's native surface receives a bare `images` array,
 * and a vision call names its own model without disturbing the configured one.
 *
 * Node gives each test file its own process, so the provider environment is set here before
 * the modules that read it at import time are loaded.
 */

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'a small red square' } }] }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
process.env.OPENAI_API_KEY = 'test-key';
process.env.OPENAI_MODEL = 'stub-model';
process.env.VISION_MODEL = 'stub-vision-model';

const {
  IMAGE_MEDIA_TYPES,
  sniffImageMediaType,
  mediaTypeForPath,
  buildImageDataUrl,
  buildImagePart,
  checkImageSize,
  applyImages,
} = await import('../api/image-content.js');
const { callOllama, buildBody } = await import('../api/ollama.js');
const { VISION_MODEL, MODEL } = await import('../config/constants.js');

/** The eight PNG signature bytes, then filler. */
const pngBytes = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest of the file', 'utf-8'),
]);

test('the media type is sniffed from the bytes, not the file name', () => {
  assert.equal(sniffImageMediaType(pngBytes), 'image/png');
  assert.equal(sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), 'image/jpeg');
  assert.equal(sniffImageMediaType(Buffer.from('GIF89a', 'latin1')), 'image/gif');
  assert.equal(sniffImageMediaType(Buffer.from('GIF87a', 'latin1')), 'image/gif');
  assert.equal(
    sniffImageMediaType(Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1')])),
    'image/webp',
  );

  // Not an image this build sends: the caller refuses it rather than handing a provider
  // bytes it will reject.
  assert.equal(sniffImageMediaType(Buffer.from('just text, honestly')), null);
  assert.equal(sniffImageMediaType(Buffer.alloc(0)), null);
  // A truncated header is not a signature.
  assert.equal(sniffImageMediaType(Buffer.from([0x89, 0x50, 0x4e])), null);
});

test('the extension is only a fallback for what the name claims', () => {
  assert.equal(mediaTypeForPath('shots/board.PNG'), 'image/png');
  assert.equal(mediaTypeForPath('photo.jpeg'), 'image/jpeg');
  assert.equal(mediaTypeForPath('diagram.webp'), 'image/webp');
  assert.equal(mediaTypeForPath('notes.txt'), null);
  assert.equal(mediaTypeForPath('no-extension'), null);
  // The extension is never consulted by the sniffer: a .png that is really a JPEG is a JPEG.
  assert.equal(sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff])), 'image/jpeg');
  assert.deepEqual([...IMAGE_MEDIA_TYPES], ['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
});

test('the data URL and the content part carry the media type and the bytes', () => {
  assert.equal(buildImageDataUrl('QUJD', 'image/png'), 'data:image/png;base64,QUJD');
  assert.deepEqual(buildImagePart({ base64: 'QUJD', mediaType: 'image/png' }), {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,QUJD' },
  });
});

test('the size bound refuses an oversized image and never silently drops the ceiling', () => {
  assert.equal(checkImageSize(10, 100).ok, true);
  assert.equal(checkImageSize(100, 100).ok, true, 'the bound is inclusive');

  const refused = checkImageSize(101, 100);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /101 bytes/);
  assert.match(refused.reason, /IMAGE_MAX_BYTES/);

  // `null` is the configured off switch, and it must not refuse anything.
  assert.equal(checkImageSize(10_000_000, null).ok, true);
});

test('a message with no image is returned by identity, so nothing changes for it', () => {
  const plain = { role: 'user', content: 'hello' };
  const messages = [plain, { role: 'assistant', content: 'hi' }];
  const out = applyImages(messages);
  assert.equal(out[0], plain, 'a picture-free message is the very same object');
  assert.equal(out.length, 2);
});

test('an image becomes content parts on the OpenAI-compatible surface', () => {
  const image = { base64: 'QUJD', mediaType: 'image/png' };
  const out = applyImages([{ role: 'user', content: 'what is in this picture?', images: [image] }]);

  assert.deepEqual(out[0].content, [
    { type: 'text', text: 'what is in this picture?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
  ]);
  assert.equal('images' in out[0], false, 'the neutral field is transport and never sent');
});

test("an image becomes a bare base64 array on Ollama's native surface", () => {
  const out = applyImages(
    [{ role: 'user', content: 'describe it', images: [{ base64: 'QUJD', mediaType: 'image/png' }] }],
    { nativeImages: true },
  );

  assert.equal(out[0].content, 'describe it', 'the native surface keeps a string body');
  assert.deepEqual(out[0].images, ['QUJD']);
  assert.equal(typeof out[0].images[0], 'string');
});

test('buildBody places the image where the surface being called reads it', () => {
  const message = { role: 'user', content: 'look', images: [{ base64: 'QUJD', mediaType: 'image/png' }] };

  const openai = buildBody([message], [], false, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(Array.isArray(openai.messages[0].content), true);
  assert.equal(openai.messages[0].content[1].type, 'image_url');
  assert.equal('images' in openai.messages[0], false);

  // Ollama's *OpenAI-compatible* surface takes parts too: `…/v1/…` is the tell.
  const ollamaOpenAi = buildBody([message], [], false, 'http://host:11434/v1/chat/completions');
  assert.equal(Array.isArray(ollamaOpenAi.messages[0].content), true);

  // ...while its native chat path takes the bare array.
  const native = buildBody([message], [], false, 'http://host:11434/api/chat');
  assert.equal(typeof native.messages[0].content, 'string');
  assert.deepEqual(native.messages[0].images, ['QUJD']);
});

test('a vision call names its own model without disturbing the configured one', async () => {
  assert.equal(VISION_MODEL, 'stub-vision-model');
  assert.equal(MODEL, 'stub-model');

  await callOllama(
    [{ role: 'user', content: 'describe this', images: [{ base64: 'QUJD', mediaType: 'image/png' }] }],
    [],
    false,
    null,
    { systemPrompt: false, model: VISION_MODEL },
  );

  const sent = requests.at(-1);
  assert.equal(sent.model, 'stub-vision-model');
  assert.deepEqual(sent.messages.at(-1).content, [
    { type: 'text', text: 'describe this' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
  ]);

  // An ordinary call is unchanged: the configured model, and a string body.
  await callOllama([{ role: 'user', content: 'hello' }], [], false, null, { systemPrompt: false });
  const plain = requests.at(-1);
  assert.equal(plain.model, 'stub-model');
  assert.equal(typeof plain.messages.at(-1).content, 'string');
});

test.after(() => server.close());
