import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';

/**
 * `read_image` — an image as **inference, never conversation bytes**
 * (`docs/agent/image-reading`).
 *
 * The pure halves (the sniffing, the size bound, the per-surface placement) are proved in
 * tests/image-content.test.js. This file proves the *tool*: the sandbox and the format
 * checks refuse before anything is sent, the vision call carries the picture to the
 * configured VISION_MODEL as a content part, and the result that becomes the `tool` chunk
 * is the model's **description** — the base64 is nowhere in it.
 *
 * Node gives each test file its own process, so the provider environment is set here before
 * the modules that read it at import time are loaded.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-read-image-'));
process.chdir(root);

const requests = [];
/** While true, the stub refuses every call — a provider that simply cannot see images. */
let refusing = false;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests.push(JSON.parse(body));
    if (refusing) {
      // `Retry-After: 0` keeps the (correct, by-design) retry from costing the suite a
      // real backoff, while the refusal itself stays persistent.
      res.writeHead(400, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end(JSON.stringify({ error: { message: 'the model cannot see images' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'A red square with the word OK.' } }],
    }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
process.env.OPENAI_API_KEY = 'test-key';
process.env.OPENAI_MODEL = 'stub-model';
process.env.VISION_MODEL = 'stub-vision-model';

const { execute: readImage, buildVisionMessages, DEFAULT_IMAGE_QUESTION } = await import('../tools/read_image.js');
const { VISION_MODEL } = await import('../config/constants.js');

/** The eight PNG signature bytes, then filler — enough for the sniffer. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('a tiny png body', 'utf-8'),
]);
const PNG_BASE64 = PNG.toString('base64');

function write(name, bytes) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), bytes);
}

const call = (args, ctx = {}) => readImage({ intent: 'look at it', ...args }, { intent: 'look at it', ...ctx });

test.after(() => server.close());

test("the vision messages carry the image in the neutral shape and the caller's question", () => {
  const messages = buildVisionMessages({ question: 'what colour is it?', base64: 'QUJD', mediaType: 'image/png' });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /image-reading component/);
  assert.equal(messages[1].role, 'user');
  assert.equal(messages[1].content, 'what colour is it?');
  assert.deepEqual(messages[1].images, [{ base64: 'QUJD', mediaType: 'image/png' }]);

  // A blank question is the default one, never an empty prompt.
  const fallback = buildVisionMessages({ question: '   ', base64: 'QUJD', mediaType: 'image/png' });
  assert.equal(fallback[1].content, DEFAULT_IMAGE_QUESTION);
});

test('read_image sends the image to the vision model and returns its inference', async () => {
  write('shots/board.png', PNG);

  const result = JSON.parse(await call({ path: 'shots/board.png' }));
  assert.equal(result.status, 'success');
  assert.equal(result.path, 'shots/board.png');
  assert.equal(result.mediaType, 'image/png');
  assert.equal(result.bytes, PNG.length);
  assert.equal(result.model, VISION_MODEL);
  assert.match(result.description, /red square/);

  // The request that produced it: the vision model, no agent prompt, and the picture as a
  // content part — the only place the bytes ever exist.
  const sent = requests.at(-1);
  assert.equal(sent.model, 'stub-vision-model');
  assert.ok(!sent.messages.some((m) => /MONCHO-CLI/.test(typeof m.content === 'string' ? m.content : '')), 'the reader is not the agent');
  const user = sent.messages.at(-1);
  assert.deepEqual(user.content, [
    { type: 'text', text: DEFAULT_IMAGE_QUESTION },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
  ]);
});

test('the bytes never reach the result: the chunk is prose, not a data URL', async () => {
  write('photo.png', PNG);
  const result = JSON.parse(await call({ path: 'photo.png' }));

  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /base64/, 'no base64 anywhere in the result');
  assert.equal(text.includes(PNG_BASE64), false, 'and not the image bytes either');
  assert.match(text, /red square/);
});

test('a caller question is what the vision model is asked', async () => {
  write('diagram.png', PNG);
  await call({ path: 'diagram.png', question: 'transcribe every label' });
  const user = requests.at(-1).messages.at(-1);
  assert.equal(user.content[0].text, 'transcribe every label');
});

test('the media type comes from the bytes, so a lying extension does not matter', async () => {
  // A JPEG's own bytes, filed under .png: the sniffer is the authority.
  write('liar.png', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  const result = JSON.parse(await call({ path: 'liar.png' }));
  assert.equal(result.mediaType, 'image/jpeg');
  const user = requests.at(-1).messages.at(-1);
  assert.match(user.content[1].image_url.url, /^data:image\/jpeg;base64,/);
});

test('a non-image file is refused as unsupported, with the name it claimed', async () => {
  write('notes.txt', 'this is text, not a picture\n');
  const before = requests.length;
  const result = JSON.parse(await call({ path: 'notes.txt' }));

  assert.equal(result.status, 'error');
  assert.equal(result.code, 'UNSUPPORTED_IMAGE');
  assert.match(result.message, /notes\.txt/);
  assert.match(result.guidance, /read_file/);
  assert.equal(requests.length, before, 'nothing was sent to the provider');
});

test('a missing file and a directory are refused with their own codes', async () => {
  const missing = JSON.parse(await call({ path: 'nope.png' }));
  assert.equal(missing.code, 'NOT_FOUND');

  fs.mkdirSync(path.join(root, 'a-directory.png'), { recursive: true });
  const directory = JSON.parse(await call({ path: 'a-directory.png' }));
  assert.equal(directory.code, 'NOT_A_FILE');
});

test('a path outside the project is refused by the sandbox, before anything is read', async () => {
  const escaping = JSON.parse(await call({ path: '../../etc/passwd' }));
  assert.equal(escaping.code, 'INVALID_PATH');

  const absolute = JSON.parse(await call({ path: '/etc/passwd' }));
  assert.equal(absolute.code, 'INVALID_PATH');
});

test('a provider failure is a structured refusal, not a thrown error', async () => {
  write('big.png', PNG);
  refusing = true;
  let result;
  try {
    result = JSON.parse(await call({ path: 'big.png' }));
  } finally {
    refusing = false;
  }

  assert.equal(result.status, 'error');
  assert.equal(result.code, 'VISION_CALL_FAILED');
  assert.match(result.message, /stub-vision-model/);
  assert.match(result.guidance, /VISION_MODEL/);
});
