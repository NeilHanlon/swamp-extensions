/**
 * `@kneel/index01-webhook` — verifies and normalizes Pebble Index 01 ring
 * webhooks for `swamp serve`.
 *
 * The companion app signs every delivery with HMAC-SHA256 over
 * `UTF8("v1\n"+ts+"\n"+deliveryId+"\n"+trigger+"\n"+(isTest?"1":"0")+"\n")`
 * concatenated with the raw request body, keyed by a per-gesture secret. We
 * verify that in constant time, enforce `X-Index-Webhook-Version: 1` and a
 * 5-minute timestamp replay window, then parse the body.
 *
 * Why the parse lives in `verify()`: swamp decodes the webhook body through
 * `TextDecoder` before `transform` runs, which corrupts binary audio. `verify()`
 * is the only hook with the raw bytes, so it parses the multipart/JSON payload,
 * archives the m4a (fail-open, see ./audio_store.ts) and stashes a binary-free
 * normalized event in a short-TTL closure cache keyed by the delivery id.
 * `transform()` reads that cache (delete-on-read) and returns the event to the
 * workflow. Parse failures still verify TRUE with `parseError: true` so the
 * workflow can alert instead of the request being silently 401'd/dropped.
 *
 * @module
 */

import { z } from "npm:zod@4";
import { archiveAudio } from "./audio_store.ts";

// ── Normalized event (the webhook -> workflow contract) ──────────────────────

/**
 * The binary-free event `transform()` hands the workflow: the delivery id and
 * gesture, the transcription (voice presses) or button fields (click gestures),
 * the archived `audioRef` if any, and `parseError` when the body could not be
 * understood (so the workflow can alert rather than the request being dropped).
 */
export interface NormalizedEvent {
  deliveryId: string;
  trigger: string;
  client: string;
  test: boolean;
  /** "voice" = transcribed press, "button" = click gesture, "unparsed" = parse failed. */
  contentKind: "voice" | "button" | "unparsed";
  transcription?: string;
  recordedAt?: number;
  gesture?: string;
  clicks?: number;
  audioRef?: string | null;
  parseError: boolean;
  reason?: string;
}

// ── Crypto helpers (constant-time; never `===` on the raw secret) ────────────

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    out[i] = byte;
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length && i < b.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacSha256(
  secret: string,
  message: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", key, message as BufferSource),
  );
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// ── Body parsing ─────────────────────────────────────────────────────────────

function fieldString(v: FormDataEntryValue | null, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function fieldNumber(v: FormDataEntryValue | null): number | undefined {
  if (typeof v !== "string") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

interface ParseConfig {
  audioArchiveDir?: string;
  log: (msg: string) => void;
}

async function parseBody(
  body: Uint8Array,
  headers: Headers,
  base: Pick<NormalizedEvent, "deliveryId" | "trigger" | "test">,
  cfg: ParseConfig,
): Promise<NormalizedEvent> {
  const contentType = headers.get("content-type") ?? "";
  const ct = contentType.toLowerCase();
  try {
    if (ct.includes("multipart/form-data")) {
      const form = await new Response(body as BodyInit, {
        headers: { "content-type": contentType },
      }).formData();
      const audio = form.get("audio");
      let audioRef: string | null = null;
      if (audio && typeof (audio as Blob).arrayBuffer === "function") {
        const bytes = new Uint8Array(await (audio as Blob).arrayBuffer());
        audioRef = (await archiveAudio(
          cfg.audioArchiveDir,
          base.deliveryId,
          bytes,
          cfg.log,
        ))
          .audioRef;
      }
      return {
        ...base,
        client: fieldString(form.get("client"), "ring"),
        contentKind: "voice",
        transcription: fieldString(form.get("transcription")),
        recordedAt: fieldNumber(form.get("recordedAt")),
        audioRef,
        parseError: false,
      };
    }
    if (ct.includes("application/json")) {
      const obj = JSON.parse(new TextDecoder().decode(body)) as Record<
        string,
        unknown
      >;
      return {
        ...base,
        client: typeof obj.client === "string" ? obj.client : "ring",
        contentKind: "button",
        gesture: typeof obj.gesture === "string" ? obj.gesture : undefined,
        clicks: typeof obj.clicks === "number" ? obj.clicks : undefined,
        recordedAt: typeof obj.pressedAt === "number"
          ? obj.pressedAt
          : undefined,
        parseError: false,
      };
    }
    return {
      ...base,
      client: "ring",
      contentKind: "unparsed",
      parseError: true,
      reason: `unsupported content-type: ${ct || "(none)"}`,
    };
  } catch (err) {
    return {
      ...base,
      client: "ring",
      contentKind: "unparsed",
      parseError: true,
      reason: `body parse failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

// ── Config ───────────────────────────────────────────────────────────────────

const ConfigSchema = z.object({
  audioArchiveDir: z.string().optional().describe(
    "Directory on the serve host to archive the ring's m4a audio into. " +
      "Unset = skip archival (transcription still drives everything).",
  ),
  timestampWindowSeconds: z.number().int().positive().default(300).describe(
    "Replay window: reject deliveries whose X-Index-Timestamp is more than this " +
      "many seconds from now. Default 300 (5 minutes).",
  ),
  cacheTtlMs: z.number().int().positive().default(60_000).describe(
    "How long a verify()->transform() normalized event may linger in the " +
      "in-process cache before it is swept. Default 60s.",
  ),
});

// ── Webhook export ───────────────────────────────────────────────────────────

const SIGNATURE_HEADER = "x-index-signature";

interface CacheEntry {
  event: NormalizedEvent;
  insertedAt: number;
}

/**
 * The `@kneel/index01-webhook` scheme for `swamp serve`: constant-time HMAC
 * verification + version/replay enforcement in `verify()` (which also parses the
 * body and archives audio), a `transform()` that returns the normalized event,
 * and a fast 200 `respond()` that enqueues the router workflow.
 */
export const webhook = {
  type: "@kneel/index01-webhook",
  name: "Index 01 ring",
  description:
    "Verifies Pebble Index 01 ring webhooks (HMAC-SHA256 + version + replay " +
    "window) and normalizes the multipart/JSON payload for the router workflow.",
  configSchema: ConfigSchema,
  createHandler: (config: Record<string, unknown>) => {
    const cfg = ConfigSchema.parse(config ?? {});
    // verify() -> transform() hand-off cache. Delete-on-read, plus a TTL sweep
    // so a verified request whose transform never ran cannot leak an entry.
    // Never size-evict: an unconsumed entry may be about to be read.
    const cache = new Map<string, CacheEntry>();
    const log = (msg: string) => console.warn(msg);

    const sweep = (now: number) => {
      for (const [id, entry] of cache) {
        if (now - entry.insertedAt > cfg.cacheTtlMs) cache.delete(id);
      }
    };

    return {
      signatureHeader: SIGNATURE_HEADER,
      requiredHeaders: [
        "x-index-webhook-version",
        "x-index-timestamp",
        "x-index-delivery",
        "x-index-trigger",
        SIGNATURE_HEADER,
      ],
      verify: async (
        body: Uint8Array,
        headers: Headers,
        secret: string,
      ): Promise<boolean> => {
        if (headers.get("x-index-webhook-version") !== "1") return false;
        const ts = headers.get("x-index-timestamp");
        const deliveryId = headers.get("x-index-delivery");
        const trigger = headers.get("x-index-trigger");
        const sigHex = headers.get(SIGNATURE_HEADER);
        if (!ts || !deliveryId || !trigger || !sigHex) return false;

        const tsNum = Number(ts);
        if (!Number.isFinite(tsNum)) return false;
        const nowSeconds = Date.now() / 1000;
        if (Math.abs(nowSeconds - tsNum) > cfg.timestampWindowSeconds) {
          return false;
        }

        const isTest = (headers.get("x-index-test") ?? "").toLowerCase() ===
          "true";
        const prefix = `v1\n${ts}\n${deliveryId}\n${trigger}\n${
          isTest ? "1" : "0"
        }\n`;
        const mac = await hmacSha256(
          secret,
          concat(encoder.encode(prefix), body),
        );
        const provided = hexToBytes(sigHex.trim().toLowerCase());
        if (!provided || !constantTimeEqual(mac, provided)) return false;

        // Verified. Parse (fail-open), archive audio, stash for transform().
        const event = await parseBody(body, headers, {
          deliveryId,
          trigger,
          test: isTest,
        }, { audioArchiveDir: cfg.audioArchiveDir, log });
        const now = Date.now();
        sweep(now);
        cache.set(deliveryId, { event, insertedAt: now });
        return true;
      },
      transform: (
        _body: unknown,
        headers: Record<string, string>,
      ): NormalizedEvent => {
        const deliveryId = headers["x-index-delivery"] ?? "";
        const entry = cache.get(deliveryId);
        if (entry) {
          cache.delete(deliveryId);
          return entry.event;
        }
        // Should not happen within a single request, but never drop the event.
        return {
          deliveryId,
          trigger: headers["x-index-trigger"] ?? "",
          client: "ring",
          test: (headers["x-index-test"] ?? "").toLowerCase() === "true",
          contentKind: "unparsed",
          parseError: true,
          reason: "verify/transform cache miss",
        };
      },
      respond: (_payload?: unknown) => ({
        status: 200,
        body: { status: "accepted" },
        enqueue: true,
      }),
    };
  },
};
