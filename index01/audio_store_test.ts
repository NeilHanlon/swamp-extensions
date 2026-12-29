import { assert, assertEquals } from "jsr:@std/assert@1";
import { archiveAudio, sanitizeId } from "./audio_store.ts";

Deno.test("sanitizeId strips unsafe chars and path traversal", () => {
  assertEquals(sanitizeId("abc-123_X.y"), "abc-123_X.y");
  assertEquals(sanitizeId("../../etc/passwd"), "__.._etc_passwd");
  assertEquals(sanitizeId("..hidden"), "_hidden");
  assertEquals(sanitizeId(""), "unknown");
  assertEquals(sanitizeId("a/b\\c:d"), "a_b_c_d");
});

Deno.test("sanitizeId caps length", () => {
  assertEquals(sanitizeId("a".repeat(500)).length, 200);
});

Deno.test("archiveAudio writes the m4a and returns its path", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const { audioRef } = await archiveAudio(dir, "delivery-1", bytes);
    assert(audioRef !== null);
    assertEquals(audioRef, `${dir}/delivery-1.m4a`);
    const written = await Deno.readFile(audioRef!);
    assertEquals(written, bytes);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("archiveAudio is idempotent (overwrite)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await archiveAudio(dir, "d", new Uint8Array([1]));
    const { audioRef } = await archiveAudio(dir, "d", new Uint8Array([9, 9]));
    assertEquals(await Deno.readFile(audioRef!), new Uint8Array([9, 9]));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("archiveAudio skips when dir unset or bytes empty", async () => {
  assertEquals(
    (await archiveAudio(undefined, "d", new Uint8Array([1]))).audioRef,
    null,
  );
  const dir = await Deno.makeTempDir();
  try {
    assertEquals(
      (await archiveAudio(dir, "d", new Uint8Array())).audioRef,
      null,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("archiveAudio is fail-open: never throws, logs, returns null", async () => {
  // A path whose parent is a file, not a directory -> mkdir/write fails.
  const tmp = await Deno.makeTempFile();
  try {
    const logs: string[] = [];
    const { audioRef } = await archiveAudio(
      `${tmp}/nested`,
      "d",
      new Uint8Array([1]),
      (m) => logs.push(m),
    );
    assertEquals(audioRef, null);
    assertEquals(logs.length, 1);
    assert(logs[0].includes("audio archive failed"));
  } finally {
    await Deno.remove(tmp);
  }
});
