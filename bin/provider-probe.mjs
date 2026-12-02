#!/usr/bin/env node
/**
 * The live provider check the guided setup runs *before* it saves `./.env.moncho`.
 *
 * Saving three values is not the same as having a working provider: the host, the route, the
 * model and the key are each a place to make a typo, and the first thing that would reveal it is
 * a failed turn long after `moncho-cli` has said "done". So the guide sends one real request here
 * and refuses to call the setup finished until something answered.
 *
 * **It runs inside the agent's container on purpose.** The endpoint the guide most recommends is a
 * local Ollama, which publishes on the host; from inside the container the runner creates it is
 * reachable at `host.containers.internal` (the runner adds that host alias), while from the host
 * itself that name does not resolve. A host-side check would therefore fail on exactly the setup
 * the guide tells people to use, so the only honest way to test reachability is from where the
 * agent will run — `bin/lib/provider-guide.sh#provider_probe` mounts this file read-only into a
 * throwaway container and runs it with `node`.
 *
 * The contract with the shell, and the whole of it:
 *
 *   exit 0   the endpoint answered a chat completion — one line on stdout says which model
 *   exit 1   the provider was reached and refused, or owned up to an error — the reason is on stderr
 *
 * Nothing else is read from the environment beyond the four provider knobs, and the key is never
 * printed. The request is the smallest one that still proves the route accepts a chat call, and it
 * is bounded by a timeout so a black-holing endpoint cannot hang the guided setup.
 */

const TIMEOUT_MS = toPositiveInt(process.env.MONCHO_PROBE_TIMEOUT_MS, 20000);

/** One provider reason from an error body: its own message where there is one, else a snippet. */
function providerReason(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    const message = parsed?.error?.message ?? parsed?.error ?? parsed?.message;
    if (typeof message === 'string' && message.trim()) return ` — ${message.trim()}`;
  } catch {
    // Not JSON: a gateway or a proxy answered in prose, so the snippet below is the reason.
  }
  const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 200);
  return snippet ? ` — ${snippet}` : '';
}

function toPositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function fail(reason) {
  process.stderr.write(`${reason}\n`);
  process.exit(1);
}

const baseUrl = (process.env.OPENAI_BASE_URL ?? '').trim();
const model = (process.env.OPENAI_MODEL ?? '').trim();
const apiKey = (process.env.OPENAI_API_KEY ?? '').trim();

if (!baseUrl) fail('OPENAI_BASE_URL is empty');
if (!model) fail('OPENAI_MODEL is empty');

// The same headers the agent sends (api/ollama.js#buildHeaders): a key only when there is one, and
// the `User-Agent` only when it was asked for, so the check presents the agent's own request.
const headers = { 'Content-Type': 'application/json' };
const userAgent = (process.env.MONCHO_USER_AGENT ?? '').trim();
if (userAgent) headers['User-Agent'] = userAgent;
if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

let response;
try {
  response = await fetch(baseUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      stream: false,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
} catch (error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    fail(`no answer within ${Math.round(TIMEOUT_MS / 1000)}s from ${baseUrl}`);
  }
  const reason = error?.cause?.message || error?.message || String(error);
  fail(`could not reach ${baseUrl} — ${reason}`);
}

const text = await response.text().catch(() => '');

if (!response.ok) {
  fail(`the provider answered HTTP ${response.status}${providerReason(text)}`);
}

let payload = null;
try {
  payload = JSON.parse(text);
} catch {
  payload = null;
}
if (payload === null) {
  fail(`the endpoint answered 200 but not with JSON — is ${baseUrl} the chat route?`);
}
if (payload.error) {
  const message = payload.error.message || JSON.stringify(payload.error);
  fail(`the provider answered 200 with an error — ${message}`);
}

// The two shapes the agent normalises (api/provider-response.js): an OpenAI-compatible body with
// `choices`, or an Ollama body with `message` / `response`. A 200 that is neither means the URL
// points at something that is not the chat route — the mistake a "saved" config would hide.
const answered = Array.isArray(payload.choices)
  || payload.message !== undefined
  || payload.response !== undefined;
if (!answered) {
  fail(`the endpoint answered 200 but not with a chat completion — is ${baseUrl} the chat route?`);
}

process.stdout.write(`the provider answered for model '${model}'\n`);
