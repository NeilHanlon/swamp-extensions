/**
 * Audio archival for the Index 01 webhook.
 *
 * In "Both" payload mode the ring's companion app POSTs the recorded m4a
 * (AAC-LC, 16 kHz, mono) alongside the transcription. Swamp decodes a webhook
 * body through `TextDecoder` before `transform` ever runs, so the binary audio
 * is reachable ONLY from `verify()`, which sees the raw `Uint8Array`. This
 * module is what `verify()` calls to persist those bytes.
 *
 * Swamp has no first-class binary/blob datastore, so archival is a plain write
 * to a configured directory on the serve host. It is deliberately **fail-open**:
 * the transcription — not the audio — drives every downstream action, so a
 * failed archive must never block verification, the 2xx, or the Baby Buddy log.
 *
 * @module
 */

/**
 * Reduce an attacker-influenced delivery id to a safe single-path-segment file
 * stem. The id arrives in a signed header, but defense in depth: strip anything
 * outside `[A-Za-z0-9._-]` and collapse to avoid empties / traversal.
 */
export function sanitizeId(deliveryId: string): string {
  const cleaned = deliveryId.replace(/[^A-Za-z0-9._-]/g, "_").replace(
    /^\.+/,
    "_",
  );
  return cleaned.length > 0 ? cleaned.slice(0, 200) : "unknown";
}

export interface ArchiveResult {
  /** Absolute path the audio was written to, or null when archival was skipped/failed. */
  audioRef: string | null;
}

/**
 * Persist `bytes` as `<dir>/<sanitized deliveryId>.m4a`, idempotently
 * (overwrite). Never throws: returns `{ audioRef: null }` and logs on any
 * failure (including a missing/unset directory). `log` defaults to `console`.
 */
export async function archiveAudio(
  dir: string | undefined,
  deliveryId: string,
  bytes: Uint8Array,
  log: (msg: string) => void = (m) => console.warn(m),
): Promise<ArchiveResult> {
  if (!dir || bytes.length === 0) return { audioRef: null };
  const stem = sanitizeId(deliveryId);
  const path = `${dir.replace(/\/+$/, "")}/${stem}.m4a`;
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeFile(path, bytes);
    return { audioRef: path };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log(`index01: audio archive failed for delivery ${stem}: ${reason}`);
    return { audioRef: null };
  }
}
