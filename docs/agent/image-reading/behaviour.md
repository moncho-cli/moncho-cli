# Agent — read_image (an image as inference, never as conversation bytes)

Every other read tool in this harness answers with the **bytes of the thing it read**.
`read_image` deliberately does not, and that one difference is the whole design: what
enters the conversation is a vision model's *description* of a picture, and the picture
itself is never a chunk.

The reason is cost, not taste. A `tool` chunk is re-sent on every following call of the
session and re-read on a resume, so a chunk holding a data URL would be billed for the
rest of the conversation and written into the session file — megabytes of pixels paid
for again and again to say what a paragraph of prose says once. So the base64 lives
inside exactly one request body (`api/ollama.js`), and the model in the conversation
receives prose it can reason about.

## Where a picture is placed, per surface

Two dialects carry the same image, and sending either one the other's shape is a 400 or
a silently ignored picture. `api/image-content.js` owns both, and `applyImages()` takes
the surface as an argument rather than guessing, because the caller already knows it:
`api/ollama.js#buildBody` computes it for the token cap in the same place.

- **OpenAI-compatible** (`…/v1/…`) reads a **content part**:
  `{ type: 'image_url', image_url: { url: 'data:image/png;base64,…' } }`, beside a
  `{ type: 'text' }` part in the same message (`buildImagePart`, `buildTextPart`).
- **Ollama's native `/api/chat`** reads a bare **`images` array** of base64 strings on
  the message, next to a plain string `content`.

The neutral field a caller builds — a message carrying `images: [{ base64, mediaType }]`
— is transport, never content: `applyImages()` consumes it and drops it, so no
provider-specific shape ever reaches the conversation window. A message with **no**
images is returned **by identity**, so a conversation with no picture in it is
byte-for-byte what it was before this capability existed.

## The media type comes from the file, not its name

`sniffImageMediaType()` reads the leading bytes and answers `image/png`, `image/jpeg`,
`image/gif`, `image/webp` or `null`, checking four signatures in a fixed order: the
eight-byte PNG signature, JPEG's `FF D8 FF`, `GIF87a`/`GIF89a`, and `RIFF` … `WEBP`
with the four length bytes skipped.

The magic number is the authority and the extension is not, because the extension is the
user's word while the bytes are the file's — a `.png` that is really a JPEG is refused
by a strict provider, and that refusal is worth nothing if the refusal happened at the
provider. `mediaTypeForPath()` reads the name only to make the refusal **say what the
name claimed**, so an unsupported file reports both what it was called and what it
really was.

## The size bound, checked before the read

`IMAGE_MAX_BYTES` (`config/constants.js`) bounds the **file**, defaulting to
`IMAGE_MAX_BYTES_DEFAULT` (5 MiB). It is normalised like every other bound here: `0`,
`off`, `none` and `unlimited` remove the ceiling, and an unusable value falls back to
the default rather than silently removing it.

`tools/read_image.js` checks the size with `fs.statSync` **before** `readFileSync`, so an
oversized path is refused with a reason instead of being loaded into memory and then
rejected. The bound is on the file even though the request is about a third larger again,
because the file is the thing a user can see and reason about.

## The vision model names itself

The model an install works with is usually a text one, and asking it to look at a picture
is asking for a 400 rather than an answer. So `VISION_MODEL`
(`config/constants.js`) names the model a vision call uses, and it falls back to `MODEL`
when unset — which is right for an install whose default model is itself multimodal, and
which leaves an install whose model cannot see with the provider's own clear refusal
instead of a silently empty description.

The override travels as `callOllama(..., { model })`, so **only the vision call** names
it and the session's own model is untouched (`api/ollama.js#buildBody`).

## The call is an internal call

The vision sub-call is made the way every other internal call is made
(`{ systemPrompt: false }`): the vision model is a **reader**, not Moncho, so it must not
answer as the agent. `buildVisionMessages()` builds the two messages it sends — a neutral
system instruction (`VISION_SYSTEM_PROMPT`) that asks for literal transcription over
paraphrase, and the caller's question carrying the image in the neutral shape. A blank
question falls back to `DEFAULT_IMAGE_QUESTION`, which asks for a full description with
any visible text, UI labels, error messages, diagram structure, chart values and code
transcribed verbatim.

## What it refuses, and how

The sandbox runs **first** (`utils/path-safety.js#resolveProjectPath`), exactly as it does
for every other file tool, so an absolute path, a `..` escape or an escaping symlink is
refused before anything is read. Each refusal is the structured JSON envelope the other
tools answer with — a stable `code` and guidance — never a thrown error:

| code | when |
| ---- | ---- |
| `INVALID_PATH` | the path is absolute, empty, or escapes the project |
| `NOT_FOUND` | there is no file at that path |
| `NOT_A_FILE` | the path is a directory or another non-regular file |
| `IMAGE_TOO_LARGE` | the file is above the configured `IMAGE_MAX_BYTES` |
| `READ_FAILED` | the file exists but could not be read |
| `UNSUPPORTED_IMAGE` | the bytes are not a recognised image |
| `VISION_CALL_FAILED` | the provider refused or could not be reached |
| `EMPTY_DESCRIPTION` | the vision model answered with nothing |

The success result carries `path`, the sniffed `mediaType`, `bytes`, the `model` that
answered, and the `description` — and deliberately **not** the image, which is the point
of the whole module.

## See also

- Implementation: `api/image-content.js`, `tools/read_image.js`, `api/ollama.js`,
  `config/constants.js`, `app/tool-palette.js`
- Proof: `tests/image-content.test.js`, `tests/read-image.test.js`
- Related: `docs/runtime/provider-calls` (the one model entry point this rides),
  `docs/agent/file-safety` (the sandbox), `docs/context/tool-result-cap` (why a `tool`
  chunk must stay small)
