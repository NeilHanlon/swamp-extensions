import { assert, assertEquals } from "jsr:@std/assert@1";
import { model, resolveEvent } from "./voice_router.ts";
import type { ClassifyFn } from "./cascade.ts";
import { VonUnreachableError } from "./systemone.ts";
import type { CascadeConfig } from "./routing.ts";
import type { NormalizedEvent } from "./index01_webhook.ts";

interface Written {
  specName: string;
  name: string;
  data: Record<string, unknown>;
}

function fakeContext(globalArgs: Record<string, unknown>) {
  const writes: Written[] = [];
  const context = {
    globalArgs: {
      metadata: {},
      babybuddyBehavior: "babybuddy",
      gestureRoutes: {},
      ...globalArgs,
    },
    logger: { info: () => {} },
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ specName, name, data });
      return Promise.resolve({ specName, name });
    },
    // deno-lint-ignore no-explicit-any
  } as any;
  return { context, writes };
}

const CASCADE: CascadeConfig = {
  root: "domain",
  gate: { descend: 0.8, confirm: 0.5 },
  classifier: {
    baseUrl: "http://127.0.0.1:8000",
    model: "von-1.3.0",
    timeoutMs: 5000,
    maxRetries: 2,
  },
  nodes: {
    domain: {
      kind: "von-choice",
      instructions: "domain",
      options: [{ id: "baby", description: "baby", edge: "baby" }],
      otherDescription: "noise",
      other: "sink",
    },
    baby: {
      kind: "von-choice",
      instructions: "baby",
      options: [{
        id: "log-diaper",
        description: "diaper",
        extractor: "diaper",
        dispatch: { behavior: "babybuddy", method: "log-diaper" },
      }],
      otherDescription: "noise",
      other: "sink",
    },
  },
  defaults: {},
  sink: {
    ntfy: { channel: "ring-feedback", on: "every-dispatch" },
    capture: { store: "router-data" },
    promote: { "dev-task": { to: "sp", project: "INBOX" } },
  },
};

function g(extra: Record<string, unknown> = {}) {
  return {
    babybuddyBehavior: "babybuddy",
    gestureRoutes: {},
    metadata: {},
    cascade: CASCADE,
    ...extra,
    // deno-lint-ignore no-explicit-any
  } as any;
}

function voice(
  transcription: string,
  overrides: Partial<NormalizedEvent> = {},
): NormalizedEvent {
  return {
    deliveryId: "d1",
    trigger: "single-click-hold",
    client: "ring",
    test: false,
    contentKind: "voice",
    transcription,
    parseError: false,
    ...overrides,
  };
}

const okClassify =
  (choice: string, confidence: number): ClassifyFn => (_s, questions) => {
    const nodeId = Object.keys(questions)[0];
    const map: Record<string, { choice: string; confidence: number }> = {
      domain: { choice: "baby", confidence: 0.9 },
      baby: { choice, confidence },
    };
    const a = map[nodeId] ?? { choice: "other", confidence: 0 };
    return Promise.resolve({ [nodeId]: { ...a, probabilities: {} } });
  };

// ── resolveEvent (pure, injected classifyFn) ─────────────────────────────────

Deno.test("resolveEvent resolves a voice diaper to a babybuddy dispatch", async () => {
  const d = await resolveEvent(
    voice("changed a wet diaper"),
    g(),
    okClassify("log-diaper", 0.9),
  );
  assertEquals(d.action, "dispatch");
  assertEquals(d.targetBehavior, "babybuddy");
  assertEquals(d.method, "log-diaper");
  assertEquals(d.args?.wet, true);
  assertEquals(d.sink?.ntfy?.channel, "ring-feedback");
});

Deno.test("resolveEvent von-down fallback: emits sink/'none' with an ntfy note (F5)", async () => {
  const down: ClassifyFn = () => {
    throw new VonUnreachableError(
      "unreachable after 3 attempt(s): HTTP 503",
      3,
    );
  };
  const d = await resolveEvent(voice("changed a wet diaper"), g(), down);
  assertEquals(d.action, "none");
  assert(d.reason?.includes("von-unreachable"));
  assertEquals(d.gate, "sink");
  assert(d.sink?.ntfy?.message.includes("Could not classify"));
  assertEquals(d.sink?.ntfy?.channel, "ring-feedback");
});

Deno.test("resolveEvent gesture bypass wins first (no classification)", async () => {
  let called = false;
  const fn: ClassifyFn = () => {
    called = true;
    return Promise.resolve({});
  };
  const d = await resolveEvent(
    voice("changed a wet diaper", { trigger: "double-click" }),
    g({
      gestureRoutes: {
        "double-click": { method: "start-timer", args: { name: "Sleep" } },
      },
    }),
    fn,
  );
  assertEquals(d.action, "dispatch");
  assertEquals(d.method, "start-timer");
  assertEquals(called, false);
});

// ── resolve.execute (writes route + durable capture) ─────────────────────────

Deno.test("resolve.execute writes a route AND a durable capture for a gesture dispatch", async () => {
  const { context, writes } = fakeContext(
    g({
      gestureRoutes: { "double-click": { method: "list-timers", args: {} } },
    }),
  );
  const result = await model.methods.resolve.execute({
    event: {
      deliveryId: "d-9",
      trigger: "double-click",
      client: "ring",
      test: false,
      contentKind: "button",
      gesture: "double-click",
      parseError: false,
    },
  }, context);

  const route = writes.find((w) => w.specName === "route");
  const capture = writes.find((w) => w.specName === "capture");
  assert(route, "wrote a route resource");
  assert(capture, "wrote a durable capture resource");
  assertEquals(route.name, "d-9");
  assertEquals(capture.name, "capture:d-9");
  assertEquals(capture.data.deliveryId, "d-9");
  assert(typeof capture.data.capturedAt === "string");
  assertEquals(result.dataHandles.length, 2);
});

// ── commit_* methods write ONLY their own marker ─────────────────────────────

Deno.test("commit_dispatch / commit_ntfy / commit_sp each write one per-effect marker", async () => {
  for (
    const [method, effect] of [
      ["commit_dispatch", "dispatch"],
      ["commit_ntfy", "ntfy"],
      ["commit_sp", "sp"],
    ] as const
  ) {
    const { context, writes } = fakeContext(g());
    // deno-lint-ignore no-explicit-any
    const result = await (model.methods as any)[method].execute(
      { deliveryId: "d-42" },
      context,
    );
    assertEquals(writes.length, 1);
    assertEquals(writes[0].specName, "committed");
    assertEquals(writes[0].name, `committed:${effect}:d-42`);
    assertEquals(writes[0].data.effect, effect);
    assertEquals(writes[0].data.deliveryId, "d-42");
    assertEquals(result.dataHandles.length, 1);
  }
});

Deno.test("model.version matches the manifest/typeVersion bump", () => {
  assertEquals(model.version, "2026.11.12.1");
});
