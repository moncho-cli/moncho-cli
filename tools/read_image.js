import fs from 'fs';
import { resolveProjectPath, projectRelativePath } from '../utils/path-safety.js';
import { defineTool } from '../utils/tool-schema.js';
import {
  IMAGE_MEDIA_TYPES,
  sniffImageMediaType,
  mediaTypeForPath,
  checkImageSize,
} from '../api/image-content.js';
import { callOllama } from '../api/ollama.js';
import { VISION_MODEL, IMAGE_MAX_BYTES } from '../config/constants.js';

/**
 * `read_image` — have a vision-capable model **look at** an image
 * (`docs/agent/image-reading`).
 *
 * The tool exists to keep one promise: an image reaches the model as **inference on it,
 * never as conversation bytes**. A picture is read from disk, handed to a vision model by
 * exactly one provider call (`api/ollama.js`, with the image placed where the surface being
 * called reads it, `api/image-content.js#applyImages`), and what becomes the `tool` chunk is
 * that model's *description*. The base64 lives only inside the request body of that one
 * call.
 *
 * That placement is the whole design, and the reason is cost rather than taste. A `tool`
 * chunk is re-sent on every following call of the session and re-read on a resume, so a
 * chunk holding a data URL would be billed for the rest of the conversation and stored in
 * the session file — megabytes of pixels paid for again and again to say what a paragraph
 * of prose says once. So the bytes stop at this tool's own call, and the model in the
 * conversation receives prose it can reason about.
 *
 * Three rules keep the call honest:
 *
 *  - **the media type is sniffed from the bytes**, never trusted from the name: a `.png`
 *    that is really a JPEG is refused by a strict provider, and the extension is the user's
 *    word while the magic number is the file's (`api/image-content.js#sniffImageMediaType`).
 *  - **the size is checked before the file is read**, so an oversized path is refused with a
 *    reason rather than loaded into memory and then rejected.
 *  - **the vision call names its own model** (`config/constants.js#VISION_MODEL`), because
 *    the model a session works with is usually a text one and asking it to see is asking for
 *    a 400. The session's own model is left exactly as it was.
 *
 * The sub-call is made the way an internal call is made everywhere else
 * (`{ systemPrompt: false }`): the vision model is a reader, not Moncho, so it must not
 * answer as the agent.
 */

/** What is asked of the vision model when the caller asks nothing specific. */
export const DEFAULT_IMAGE_QUESTION =
  'Describe this image in full. Report any visible text, UI labels, error messages, '
  + 'diagram structure, chart values and code verbatim, and say what the image shows.';

/** The neutral instruction the vision call runs under. */
export const VISION_SYSTEM_PROMPT =
  'You are an image-reading component of a coding agent. Answer only from what is visible '
  + 'in the image and be literal: transcribe text rather than paraphrasing it, and say when '
  + 'something is unreadable rather than guessing at it.';

/**
 * The messages one vision call sends: the neutral system instruction, then the caller's
 * question carrying the image in the neutral `images` shape
 * (`api/image-content.js#applyImages` renders it per surface).
 *
 * Pure, so the wording and the shape are unit tested without a provider or a file.
 *
 * @param {object} options
 * @param {string} [options.question] what to ask; blank falls back to the default
 * @param {string} options.base64 the image bytes, base64
 * @param {string} options.mediaType the sniffed media type
 * @returns {Array<object>}
 */
export function buildVisionMessages({ question, base64, mediaType }) {
  const asked = typeof question === 'string' && question.trim() !== ''
    ? question.trim()
    : DEFAULT_IMAGE_QUESTION;
  return [
    { role: 'system', content: VISION_SYSTEM_PROMPT },
    { role: 'user', content: asked, images: [{ base64, mediaType }] },
  ];
}

/** A structured refusal, in the JSON envelope the other tools answer with. */
function refusal({ code, message, guidance, path = undefined }) {
  return JSON.stringify({
    status: 'error',
    code,
    ...(path === undefined ? {} : { path }),
    message,
    ...(guidance === undefined ? {} : { guidance }),
  });
}

const { definition, execute } = defineTool({
  name: 'read_image',
  description:
    'Look at an image file and return what a vision-capable model says about it — its '
    + 'inference, never the image bytes. Use it for a screenshot, a diagram, a photo, a '
    + 'mockup or a chart you cannot read as text: the picture is sent to a vision model in '
    + 'one call and what comes back is that model\'s description, which is what enters the '
    + `conversation. Accepted formats: ${IMAGE_MEDIA_TYPES.join(', ')} (the media type is `
    + 'read from the file\'s own bytes, so a wrong extension does not matter). Pass '
    + '"question" to ask something specific about the image; without one the model is asked '
    + 'to describe it in full, transcribing any visible text. The image is read through the '
    + `same project sandbox as read_file, and an image above the configured size limit is `
    + 'refused rather than sent.',
  parameters: {
    properties: {
      path: {
        type: 'string',
        description: 'The relative path of the image file to read (inside the project).'
      },
      question: {
        type: 'string',
        description: 'What to ask the vision model about the image. Omitted means "describe it in full, transcribing visible text".'
      }
    },
    required: ['path']
  },
  async execute(args, ctx = {}) {
    const rawPath = args.path;

    // The sandbox first: an absolute path, a `..` escape or an escaping symlink is refused
    // before anything is read, exactly as every other file tool refuses it.
    let fullPath;
    let relativePath;
    try {
      fullPath = resolveProjectPath(rawPath);
      relativePath = projectRelativePath(rawPath);
    } catch (error) {
      return refusal({
        code: 'INVALID_PATH',
        message: error?.message ?? 'The path is not usable.',
        guidance: 'Name a path relative to the project root, with no ".." and no leading "/".',
      });
    }

    // Stat before read: an oversized file is refused by its size, not after being loaded.
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      return refusal({
        code: 'NOT_FOUND',
        path: relativePath,
        message: `No file at ${relativePath}.`,
        guidance: 'Check the path, or use grep/find to locate the image first.',
      });
    }
    if (!stat.isFile()) {
      return refusal({
        code: 'NOT_A_FILE',
        path: relativePath,
        message: `${relativePath} is not a regular file.`,
      });
    }

    const size = checkImageSize(stat.size, IMAGE_MAX_BYTES);
    if (!size.ok) {
      return refusal({
        code: 'IMAGE_TOO_LARGE',
        path: relativePath,
        message: `${relativePath} cannot be sent: ${size.reason}.`,
        guidance: 'Downscale or crop the image, or raise IMAGE_MAX_BYTES for this install.',
      });
    }

    let buffer;
    try {
      buffer = fs.readFileSync(fullPath);
    } catch (error) {
      return refusal({
        code: 'READ_FAILED',
        path: relativePath,
        message: `Could not read ${relativePath}: ${error?.message ?? 'unknown error'}.`,
      });
    }

    // The file's own bytes decide the type; the extension is only quoted back in the refusal
    // so the model can see what the name claimed.
    const mediaType = sniffImageMediaType(buffer);
    if (!mediaType) {
      const claimed = mediaTypeForPath(relativePath);
      return refusal({
        code: 'UNSUPPORTED_IMAGE',
        path: relativePath,
        message: claimed
          ? `${relativePath} is named as ${claimed} but its bytes are not a recognised image.`
          : `${relativePath} is not a recognised image (${IMAGE_MEDIA_TYPES.join(', ')}).`,
        guidance: 'Point read_image at an image file; read text files with read_file instead.',
      });
    }

    const messages = buildVisionMessages({
      question: args.question,
      base64: buffer.toString('base64'),
      mediaType,
    });

    let payload;
    try {
      payload = await callOllama(messages, [], false, ctx.signal ?? null, {
        // A reader, not the agent: the vision model must not answer as Moncho.
        systemPrompt: false,
        // The vision model, not the session's own — see the module doc.
        model: VISION_MODEL,
      });
    } catch (error) {
      return refusal({
        code: 'VISION_CALL_FAILED',
        path: relativePath,
        message: `The vision model (${VISION_MODEL}) could not read ${relativePath}: ${error?.message ?? 'unknown error'}.`,
        guidance: 'Check the provider and that VISION_MODEL names a model that can see images.',
      });
    }

    const description = typeof payload?.message?.content === 'string'
      ? payload.message.content.trim()
      : '';

    return JSON.stringify({
      status: description ? 'success' : 'error',
      ...(description ? {} : { code: 'EMPTY_DESCRIPTION' }),
      path: relativePath,
      mediaType,
      bytes: buffer.length,
      model: VISION_MODEL,
      // The inference is the result. The image itself is not here, and that is the point:
      // this chunk is re-sent on every later call, and pixels would be paid for each time.
      description: description || `The vision model returned no description of ${relativePath}.`,
    });
  }
});

export { definition, execute };
