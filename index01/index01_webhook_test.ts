import { assert, assertEquals } from "jsr:@std/assert@1";
import { webhook } from "./index01_webhook.ts";
import type { NormalizedEvent } from "./index01_webhook.ts";

const SECRET = "test-signing-secret";
const enc = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function sign(
  secret: string,
  meta: { ts: string; deliveryId: string; trigger: string; isTest: boolean },
  body: Uint8Array,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = `v1\n${meta.ts}\n${meta.deliveryId}\n${meta.trigger}\n${
    meta.isTest ? "1" : "0"
  }\n`;
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    concat(enc.encode(prefix), body) as BufferSource,
  );
  return toHex(new Uint8Array(mac));
}

function nowTs(): string {
  return String(Math.floor(Date.now() / 1000));
}

/** Build a signed multipart voice request. Returns body bytes + headers. */
async function multipartRequest(opts: {
  transcription: string;
  deliveryId?: string;
  trigger?: string;
  isTest?: boolean;
  ts?: string;
  audio?: Uint8Array;
  secret?: string;
}): Promise<{ body: Uint8Array; headers: Record<string, string> }> {
  const deliveryId = opts.deliveryId ?? "delivery-abc";
  const trigger = opts.trigger ?? "single-click-hold";
  const isTest = opts.isTest ?? false;
  const ts = opts.ts ?? nowTs();
  const form = new FormData();
  form.set("transcription", opts.transcription);
  form.set("recordedAt", "1731283200000");
  form.set("client", "ring");
  if (opts.audio) {
    form.set(
      "audio",
      new File([opts.audio as BlobPart], "a.m4a", { type: "audio/mp4" }),
    );
  }
  const req = new Request("http://x", { method: "POST", body: form });
  const ct = req.headers.get("content-type")!;
  const body = new Uint8Array(await req.arrayBuffer());
  const sig = await sign(opts.secret ?? SECRET, {
    ts,
    deliveryId,
    trigger,
    isTest,
  }, body);
  const headers: Record<string, string> = {
    "content-type": ct,
    "x-index-webhook-version": "1",
    "x-index-timestamp": ts,
    "x-index-delivery": deliveryId,
    "x-index-trigger": trigger,
    "x-index-signature": sig,
  };
  if (isTest) headers["x-index-test"] = "true";
  return { body, headers };
}

Deno.test("export shape is well-formed", () => {
  assertEquals(webhook.type, "@kneel/index01-webhook");
  assert(/^@[a-z0-9_-]+\/[a-z0-9_-]+$/.test(webhook.type));
  assert(webhook.name.length > 0);
  assert(webhook.description.length > 0);
  assertEquals(webhook.configSchema.safeParse({}).success, true);
});

Deno.test("verify accepts a correctly signed multipart request and transform returns the event", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const handler = webhook.createHandler({ audioArchiveDir: dir });
    const { body, headers } = await multipartRequest({
      transcription: "fed 4 oz bottle",
      audio: new Uint8Array([10, 20, 30]),
    });
    const ok = await handler.verify(body, new Headers(headers), SECRET);
    assertEquals(ok, true);
    // audio archived
    const written = await Deno.readFile(`${dir}/delivery-abc.m4a`);
    assertEquals(written, new Uint8Array([10, 20, 30]));
    // transform reads the stash (delete-on-read)
    const event = handler.transform!(null, headers) as NormalizedEvent;
    assertEquals(event.contentKind, "voice");
    assertEquals(event.transcription, "fed 4 oz bottle");
    assertEquals(event.client, "ring");
    assertEquals(event.recordedAt, 1731283200000);
    assertEquals(event.audioRef, `${dir}/delivery-abc.m4a`);
    assertEquals(event.parseError, false);
    // second transform is a cache miss (consumed) -> parseError, never a throw
    const miss = handler.transform!(null, headers) as NormalizedEvent;
    assertEquals(miss.parseError, true);
    assert(miss.reason!.includes("cache miss"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("respond is a fast 200 that enqueues", async () => {
  const handler = webhook.createHandler({});
  const r = await handler.respond!({});
  assertEquals(r!.status, 200);
  assertEquals(r!.enqueue, true);
});

Deno.test("wrong secret is rejected", async () => {
  const handler = webhook.createHandler({});
  const { body, headers } = await multipartRequest({
    transcription: "fed bottle",
  });
  assertEquals(
    await handler.verify(body, new Headers(headers), "other-secret"),
    false,
  );
});

Deno.test("tampered body is rejected", async () => {
  const handler = webhook.createHandler({});
  const { body, headers } = await multipartRequest({
    transcription: "fed bottle",
  });
  body[body.length - 1] ^= 0xff;
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), false);
});

Deno.test("stale timestamp (outside 5-min window) is rejected", async () => {
  const handler = webhook.createHandler({});
  const staleTs = String(Math.floor(Date.now() / 1000) - 3600);
  const { body, headers } = await multipartRequest({
    transcription: "fed bottle",
    ts: staleTs,
  });
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), false);
});

Deno.test("wrong webhook version is rejected", async () => {
  const handler = webhook.createHandler({});
  const { body, headers } = await multipartRequest({
    transcription: "fed bottle",
  });
  headers["x-index-webhook-version"] = "2";
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), false);
});

Deno.test("missing a required header is rejected by verify", async () => {
  const handler = webhook.createHandler({});
  const { body, headers } = await multipartRequest({
    transcription: "fed bottle",
  });
  delete headers["x-index-delivery"];
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), false);
});

Deno.test("isTest must be bound into the signature (flag flip breaks the MAC)", async () => {
  const handler = webhook.createHandler({});
  // Sign as non-test, then present as test: the prefix changes -> MAC mismatch.
  const { body, headers } = await multipartRequest({
    transcription: "fed bottle",
  });
  headers["x-index-test"] = "true";
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), false);
});

Deno.test("JSON button event verifies and normalizes to contentKind button", async () => {
  const handler = webhook.createHandler({});
  const ts = nowTs();
  const payload = JSON.stringify({
    event: "button",
    gesture: "double-click",
    clicks: 2,
    pressedAt: 1731283200000,
    client: "ring",
  });
  const body = enc.encode(payload);
  const sig = await sign(SECRET, {
    ts,
    deliveryId: "btn-1",
    trigger: "double-click",
    isTest: false,
  }, body);
  const headers = {
    "content-type": "application/json",
    "x-index-webhook-version": "1",
    "x-index-timestamp": ts,
    "x-index-delivery": "btn-1",
    "x-index-trigger": "double-click",
    "x-index-signature": sig,
  };
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), true);
  const event = handler.transform!(null, headers) as NormalizedEvent;
  assertEquals(event.contentKind, "button");
  assertEquals(event.gesture, "double-click");
  assertEquals(event.clicks, 2);
});

Deno.test("verified-but-unparseable body still verifies TRUE with parseError (never a silent 401)", async () => {
  const handler = webhook.createHandler({});
  const ts = nowTs();
  const body = enc.encode("not json and not multipart");
  const sig = await sign(SECRET, {
    ts,
    deliveryId: "bad-1",
    trigger: "single-click-hold",
    isTest: false,
  }, body);
  const headers = {
    "content-type": "text/plain",
    "x-index-webhook-version": "1",
    "x-index-timestamp": ts,
    "x-index-delivery": "bad-1",
    "x-index-trigger": "single-click-hold",
    "x-index-signature": sig,
  };
  assertEquals(await handler.verify(body, new Headers(headers), SECRET), true);
  const event = handler.transform!(null, headers) as NormalizedEvent;
  assertEquals(event.parseError, true);
  assertEquals(event.contentKind, "unparsed");
  assert(event.reason!.includes("unsupported content-type"));
});
