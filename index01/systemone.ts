/**
 * `systemone.ts` -- a tiny, dependency-free client for the public
 * `/v1/systemone` forced-choice classification protocol (the protocol a `von`
 * decision-model server, or a hosted TypeSafe endpoint, speaks).
 *
 * This is OUR OWN MIT code, implemented from the public HTTP protocol contract
 * (the request/response JSON shapes documented in design/index01-von-cascade.md
 * sec 4). It is NOT copied from any AGPL-licensed client -- the index01
 * extension is MIT and must stay MIT, so we re-implement the wire contract
 * rather than vendor someone else's source.
 *
 * The protocol: POST `${baseUrl}/v1/systemone` with
 *   { state, model, questions: { <id>: { type:'choice', instructions, criteria:{opt:desc} } } }
 * and receive
 *   { answers: { <id>: { choice, probabilities, confidence } } }.
 *
 * Backend-agnostic: point `baseUrl` at a local von container
 * (http://127.0.0.1:8000), a hosted TypeSafe endpoint (set `apiKey` -> a
 * `Authorization: Bearer` header), or any server speaking the same contract.
 *
 * @module
 */

/** Connection + model settings for the classifier backend. */
export interface ClientConfig {
  /** Base URL of the /v1/systemone server (no trailing /v1/systemone). */
  baseUrl: string;
  /** Model id to classify with (e.g. "von-1.3.0"). */
  model: string;
  /** Per-attempt request timeout in milliseconds. */
  timeoutMs: number;
  /** How many RETRIES to make after the first attempt fails retryably. */
  maxRetries: number;
  /** Optional bearer token for a hosted backend; omitted for local von. */
  apiKey?: string;
}

/** One forced-choice question posed to the classifier. */
export interface ChoiceQuestion {
  type: "choice";
  /** What the classifier is being asked to decide. */
  instructions: string;
  /** option-id -> contrastive description. MUST include an `other` option. */
  criteria: Record<string, string>;
}

/** The classifier's answer to one question. */
export interface ChoiceAnswer {
  /** The chosen option id (one of the question's criteria keys). */
  choice: string;
  /** Per-option probability mass. */
  probabilities: Record<string, number>;
  /** Confidence in the chosen option, 0..1. */
  confidence: number;
}

/**
 * Thrown when the classifier cannot be reached or did not return a usable
 * answer after all attempts. `resolve()` catches this to emit a sink/'none'
 * descriptor (F5) so a von outage pings the ring rather than failing the run.
 */
export class VonUnreachableError extends Error {
  readonly attempts: number;
  constructor(message: string, attempts: number) {
    super(message);
    this.name = "VonUnreachableError";
    this.attempts = attempts;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Parse a `Retry-After` header (delta-seconds or HTTP-date) into ms, or null. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(header);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return null;
}

/** Exponential-ish backoff for attempt N (0-based), capped, Retry-After wins. */
function backoffMs(attempt: number, retryAfter: number | null): number {
  const base = Math.min(100 * Math.pow(2, attempt), 5000);
  const chosen = retryAfter ?? base;
  return Math.min(chosen, 10000);
}

/** Validate + narrow the `{answers:{...}}` body into our typed shape. */
function parseAnswers(body: unknown): Record<string, ChoiceAnswer> {
  if (typeof body !== "object" || body === null || !("answers" in body)) {
    throw new Error("response missing `answers`");
  }
  const answers = (body as { answers: unknown }).answers;
  if (typeof answers !== "object" || answers === null) {
    throw new Error("`answers` is not an object");
  }
  const out: Record<string, ChoiceAnswer> = {};
  for (const [id, raw] of Object.entries(answers as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) {
      throw new Error(`answer '${id}' is not an object`);
    }
    const a = raw as Record<string, unknown>;
    if (typeof a.choice !== "string") {
      throw new Error(`answer '${id}' has no string choice`);
    }
    const confidence = typeof a.confidence === "number" ? a.confidence : 0;
    const probabilities =
      (typeof a.probabilities === "object" && a.probabilities !== null)
        ? a.probabilities as Record<string, number>
        : {};
    out[id] = { choice: a.choice, confidence, probabilities };
  }
  return out;
}

/**
 * Classify `state` against one or more forced-choice `questions` via the
 * backend named in `config`. Resolves to the per-question answers, or throws
 * `VonUnreachableError` when every attempt fails.
 *
 * - Platform `fetch`; a fresh `AbortController` per attempt bounds each call to
 *   `config.timeoutMs`.
 * - Retries up to `config.maxRetries` times on a network error, a 5xx, or a 429
 *   (honoring `Retry-After`). A non-429 4xx, or a 2xx with an unparseable body,
 *   is terminal (no retry) and raised as `VonUnreachableError`.
 * - Sends `Authorization: Bearer <apiKey>` only when `config.apiKey` is set.
 */
export async function classify(
  config: ClientConfig,
  state: string,
  questions: Record<string, ChoiceQuestion>,
): Promise<Record<string, ChoiceAnswer>> {
  const url = `${config.baseUrl.replace(/\/$/, "")}/v1/systemone`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) headers["Authorization"] = `Bearer ${config.apiKey}`;
  const payload = JSON.stringify({
    state,
    model: config.model,
    questions,
  });

  const maxAttempts = config.maxRetries + 1;
  let lastErr = "";
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (resp.ok) {
        let json: unknown;
        try {
          json = await resp.json();
        } catch {
          throw new VonUnreachableError(
            "classifier returned an unparseable body",
            attempt + 1,
          );
        }
        try {
          return parseAnswers(json);
        } catch (e) {
          throw new VonUnreachableError(
            `classifier response invalid: ${(e as Error).message}`,
            attempt + 1,
          );
        }
      }

      // Non-OK response.
      const retryable = resp.status >= 500 || resp.status === 429;
      const ra = retryAfterMs(resp.headers.get("Retry-After"));
      await resp.body?.cancel();
      lastErr = `HTTP ${resp.status}`;
      if (!retryable) {
        throw new VonUnreachableError(
          `classifier HTTP ${resp.status} (non-retryable)`,
          attempt + 1,
        );
      }
      if (attempt < maxAttempts - 1) await sleep(backoffMs(attempt, ra));
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof VonUnreachableError) throw err;
      // Network error or abort (timeout) -> retryable.
      lastErr = (err as Error)?.message ?? String(err);
      if (attempt < maxAttempts - 1) await sleep(backoffMs(attempt, null));
    }
  }
  throw new VonUnreachableError(
    `classifier unreachable after ${maxAttempts} attempt(s): ${lastErr}`,
    maxAttempts,
  );
}
