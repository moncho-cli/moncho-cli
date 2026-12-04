import { IMAGE_MAX_BYTES } from '../config/constants.js';

/**
 * How an image reaches a provider, and where each surface reads it
 * (`docs/agent/image-reading`).
 *
 * The whole point of this module is that an image is **inference material, never
 * conversation bytes**. A picture is carried by exactly one request — the vision call
 * that looks at it — and what the session keeps is the model's description of it. So the
 * base64 lives here, in the request body, and nowhere near the window: a `tool` chunk
 * holding a data URL would be re-sent on every following call of the session and billed
 * for the rest of the conversation.
 *
 * Two dialects carry the same picture, and the placement is not a detail:
 *
 *  - **OpenAI-compatible** (`…/v1/…`) reads a *content part*:
 *    `{ type: 'image_url', image_url: { url: 'data:image/png;base64,…' } }`, beside a
 *    `{ type: 'text' }` part in the same message.
 *  - **Ollama's native `/api/chat`** reads a bare `images` array of base64 strings on the
 *    message, next to a plain string `content`.
 *
 * Sending either dialect the other's shape is a 400 or a silently ignored picture, which
 * is why `applyImages()` takes the surface as an argument rather than guessing: the caller
 * already knows it (`api/ollama.js#buildBody` computes it for the token cap).
 *
 * The media type is **sniffed from the bytes**, not trusted from the filename: a `.png`
 * that is really a JPEG is refused by a strict provider, and the extension is the user's
 * word while the magic number is the file's. Pure and filesystem-free — the caller reads
 * the bytes — so the rules are unit tested on buffers without a fixture file.
 *
 * @see docs/agent/image-reading
 */

/** The image media types this project will send, in the order the sniffing checks them. */
export const IMAGE_MEDIA_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

/** The extension each accepted media type is usually filed under. */
const EXTENSION_MEDIA_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
});

/**
 * The media type of a buffer, read from its own magic number, or `null`.
 *
 * Four signatures, checked in a fixed order so a container that could match two is
 * decided by the first:
 *
 *  - **PNG** — `89 50 4E 47 0D 0A 1A 0A`, the eight-byte signature;
 *  - **JPEG** — `FF D8 FF`, the start-of-image marker every JPEG begins with;
 *  - **GIF** — `GIF87a` / `GIF89a`;
 *  - **WEBP** — `RIFF` …. `WEBP`, where the four length bytes between them are skipped.
 *
 * Anything else answers `null`, and the caller reports an unsupported image rather than
 * sending bytes a provider will reject.
 *
 * @param {Buffer|Uint8Array} bytes the file's leading bytes (eight are enough)
 * @returns {string|null} e.g. `image/png`
 */
export function sniffImageMediaType(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6 && buffer.toString('latin1', 0, 6).match(/^GIF8[79]a$/)) {
    return 'image/gif';
  }
  if (buffer.length >= 12
    && buffer.toString('latin1', 0, 4) === 'RIFF'
    && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

/**
 * The media type a path's extension suggests, or `null`.
 *
 * Only a **fallback**, and deliberately a weak one: `sniffImageMediaType()` is the
 * authority because it reads the file, while this reads the name. It exists for the one
 * case the magic number cannot cover — an image whose bytes this build does not recognise
 * — so the refusal can say what the name claimed instead of only what it was not.
 *
 * @param {string} filePath
 * @returns {string|null}
 */
export function mediaTypeForPath(filePath) {
  const name = String(filePath ?? '');
  const dot = name.lastIndexOf('.');
  if (dot === -1) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return EXTENSION_MEDIA_TYPES[extension] ?? null;
}

/** The `data:` URL a base64 image and its media type make. */
export function buildImageDataUrl(base64, mediaType) {
  return `data:${mediaType};base64,${base64}`;
}

/**
 * One OpenAI-compatible image content part.
 * @param {{base64: string, mediaType: string}} image
 */
export function buildImagePart({ base64, mediaType }) {
  return { type: 'image_url', image_url: { url: buildImageDataUrl(base64, mediaType) } };
}

/** One OpenAI-compatible text content part. */
export function buildTextPart(text) {
  return { type: 'text', text: String(text ?? '') };
}

/**
 * Whether a file is small enough to send, and why not when it is not.
 *
 * `maxBytes` of `null` means no ceiling (the configured `0`/`off`/`none`/`unlimited`), so
 * the check is one comparison and an unusable knob cannot silently refuse every image.
 *
 * @param {number} bytes the file's size
 * @param {number|null} [maxBytes]
 * @returns {{ok: boolean, reason?: string}}
 */
export function checkImageSize(bytes, maxBytes = IMAGE_MAX_BYTES) {
  if (maxBytes === null) return { ok: true };
  const size = Number(bytes) || 0;
  if (size <= maxBytes) return { ok: true };
  return {
    ok: false,
    reason: `the image is ${size} bytes, above the configured IMAGE_MAX_BYTES limit of ${maxBytes}`,
  };
}

/**
 * Render the messages a provider request sends, with every image placed where the surface
 * being called reads it.
 *
 * A message carries its images as `images: [{ base64, mediaType }]`, which is the shape the
 * caller builds (`tools/read_image.js`); this function turns that into the surface's own
 * dialect and drops the neutral field, so nothing provider-specific ever reaches the
 * conversation window. A message with no images is returned **by identity**, so a
 * conversation with no picture in it is byte-for-byte what it was before this module
 * existed.
 *
 * @param {Array<object>} messages
 * @param {object} [options]
 * @param {boolean} [options.nativeImages] `true` for Ollama's native `images` array;
 *   `false` (the default) for OpenAI-compatible content parts
 * @returns {Array<object>} a new array; messages are copied only when they carry an image
 */
export function applyImages(messages, { nativeImages = false } = {}) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const images = Array.isArray(message.images) ? message.images.filter((image) => image?.base64) : [];
    if (images.length === 0) return message;

    // The neutral field is transport, never content: it is consumed here and never sent.
    const { images: _dropped, ...rest } = message;

    if (nativeImages) {
      // Ollama's native surface: a plain string body and a bare base64 array beside it.
      return { ...rest, images: images.map((image) => image.base64) };
    }

    const existing = Array.isArray(message.content)
      ? message.content
      : [buildTextPart(typeof message.content === 'string' ? message.content : '')];
    return { ...rest, content: [...existing, ...images.map(buildImagePart)] };
  });
}
