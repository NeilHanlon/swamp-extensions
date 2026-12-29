import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  buildQuestion,
  type ClassifyFn,
  decideGate,
  walkCascade,
} from "./cascade.ts";
import { buildCascadeDescriptor } from "./sink.ts";
import type { CascadeConfig } from "./routing.ts";
import type { NormalizedEvent } from "./index01_webhook.ts";

const GATE = { descend: 0.8, confirm: 0.5 };

const CASCADE: CascadeConfig = {
  root: "domain",
  gate: GATE,
  classifier: { baseUrl: "", model: "", timeoutMs: 1, maxRetries: 0 },
  nodes: {
    domain: {
      kind: "von-choice",
      instructions: "pick the domain",
      options: [
        { id: "baby", description: "infant care", edge: "baby" },
        { id: "home", description: "house devices", edge: "home" },
        {
          id: "dev-task",
          description: "dictated work task",
          capture: "devtask",
        },
      ],
      otherDescription: "noise",
    },
    baby: {
      kind: "von-choice",
      instructions: "which baby action",
      options: [
        {
          id: "log-diaper",
          description: "diaper change",
          extractor: "diaper",
          dispatch: { behavior: "babybuddy", method: "log-diaper" },
        },
        {
          id: "log-feeding",
          description: "a feeding",
          extractor: "feeding",
          dispatch: { behavior: "babybuddy", method: "log-feeding" },
        },
      ],
      otherDescription: "noise",
    },
    home: {
      kind: "von-choice",
      instructions: "which house action",
      // light-set has NO dispatch binding -> classify-only this build (F6).
      options: [{
        id: "light-set",
        description: "a light",
        extractor: "light",
      }],
      otherDescription: "noise",
    },
  },
  defaults: {},
  sink: {
    ntfy: { channel: "ring-feedback", on: "every-dispatch" },
    capture: { store: "router-data" },
    promote: { "dev-task": { to: "sp", project: "INBOX" } },
  },
};

type Script = Record<string, { choice: string; confidence: number }>;
function scripted(script: Script): ClassifyFn {
  return (_state, questions) => {
    const nodeId = Object.keys(questions)[0];
    const a = script[nodeId] ?? { choice: "other", confidence: 0 };
    return Promise.resolve({
      [nodeId]: {
        choice: a.choice,
        confidence: a.confidence,
        probabilities: {},
      },
    });
  };
}

function ev(transcription: string): NormalizedEvent {
  return {
    deliveryId: "d1",
    trigger: "single-click-hold",
    client: "ring",
    test: false,
    contentKind: "voice",
    transcription,
    parseError: false,
  };
}

const OPTS = { babybuddyBehavior: "babybuddy" };

// ── buildQuestion ────────────────────────────────────────────────────────────

Deno.test("buildQuestion always emits an `other` option", () => {
  const q = buildQuestion(CASCADE.nodes.domain);
  assert("other" in q.criteria);
  assertEquals(q.criteria.baby, "infant care");
  assertEquals(q.criteria.other, "noise");
});

Deno.test("buildQuestion falls back `other` text when none supplied", () => {
  const q = buildQuestion({
    kind: "von-choice",
    instructions: "x",
    options: [{ id: "a" }],
  });
  assert(q.criteria.other.length > 0);
  assertEquals(q.criteria.a, "a"); // falls back to the id
});

// ── decideGate boundaries ────────────────────────────────────────────────────

Deno.test("gate: exactly .80 acts, exactly .50 confirms, below .50 sinks", () => {
  assertEquals(decideGate(0.8, GATE), "act");
  assertEquals(decideGate(0.799, GATE), "ntfy-confirm");
  assertEquals(decideGate(0.5, GATE), "ntfy-confirm");
  assertEquals(decideGate(0.499, GATE), "sink");
});

// ── walkCascade ──────────────────────────────────────────────────────────────

Deno.test("descends domain->baby and resolves a dispatch leaf at act", async () => {
  const r = await walkCascade(
    CASCADE,
    "changed a wet diaper",
    scripted({
      domain: { choice: "baby", confidence: 0.93 },
      baby: { choice: "log-diaper", confidence: 0.88 },
    }),
  );
  assertEquals(r.outcome, "resolved");
  assertEquals(r.gate, "act");
  assertEquals(r.choice, "log-diaper");
  assertEquals(r.path, ["domain:baby@0.93", "baby:log-diaper@0.88"]);

  const d = buildCascadeDescriptor(
    ev("changed a wet diaper"),
    r,
    CASCADE,
    OPTS,
    "changed a wet diaper",
  );
  assertEquals(d.action, "dispatch");
  assertEquals(d.targetBehavior, "babybuddy");
  assertEquals(d.method, "log-diaper");
  assertEquals(d.args?.wet, true);
  assertEquals(d.args?.solid, false);
  assert(typeof d.args?.notes === "string");
  // Every fire pings the ring.
  assertEquals(d.sink?.ntfy?.channel, "ring-feedback");
});

Deno.test("an `other` choice at the domain node sinks (forced-choice escape)", async () => {
  const r = await walkCascade(
    CASCADE,
    "what's the weather",
    scripted({ domain: { choice: "other", confidence: 0.95 } }),
  );
  assertEquals(r.outcome, "sink");
  assertEquals(r.gate, "sink");
  assert(r.reason?.includes("other"));

  const d = buildCascadeDescriptor(
    ev("what's the weather"),
    r,
    CASCADE,
    OPTS,
    "what's the weather",
  );
  assertEquals(d.action, "none");
  assert(d.sink?.ntfy?.message.includes("Could not classify"));
});

Deno.test("a low-confidence domain classification sinks", async () => {
  const r = await walkCascade(
    CASCADE,
    "mumble",
    scripted({ domain: { choice: "baby", confidence: 0.4 } }),
  );
  assertEquals(r.outcome, "sink");
  assertEquals(r.gate, "sink");
});

Deno.test("a mid-confidence classification ntfy-confirms (no descend, no dispatch)", async () => {
  const r = await walkCascade(
    CASCADE,
    "maybe a diaper",
    scripted({ domain: { choice: "baby", confidence: 0.62 } }),
  );
  assertEquals(r.gate, "ntfy-confirm");
  // Did NOT descend into the baby node.
  assertEquals(r.node, "domain");

  const d = buildCascadeDescriptor(
    ev("maybe a diaper"),
    r,
    CASCADE,
    OPTS,
    "maybe a diaper",
  );
  assertEquals(d.action, "none");
  assert(d.sink?.ntfy?.message.includes("Did you mean"));
});

Deno.test("a dev-task capture resolves to no-dispatch + an SP promote", async () => {
  const raw = "file a pull request for the login timeout banner";
  const r = await walkCascade(
    CASCADE,
    raw,
    scripted({ domain: { choice: "dev-task", confidence: 0.95 } }),
  );
  assertEquals(r.outcome, "resolved");
  assertEquals(r.choice, "dev-task");

  const d = buildCascadeDescriptor(ev(raw), r, CASCADE, OPTS, raw);
  assertEquals(d.action, "none");
  assertEquals(d.sink?.promote?.to, "sp");
  assertEquals(d.sink?.promote?.project, "INBOX");
  assert(d.sink?.ntfy?.message.includes("Captured"));
});

Deno.test("a home leaf resolves classify-only (no dispatch binding this build)", async () => {
  const r = await walkCascade(
    CASCADE,
    "turn the lights off",
    scripted({
      domain: { choice: "home", confidence: 0.9 },
      home: { choice: "light-set", confidence: 0.9 },
    }),
  );
  assertEquals(r.outcome, "resolved");
  const d = buildCascadeDescriptor(
    ev("turn the lights off"),
    r,
    CASCADE,
    OPTS,
    "turn the lights off",
  );
  // Classify-only: no device dispatch, but ntfy still fires.
  assertEquals(d.action, "none");
  assert(d.reason?.includes("classify-only"));
  assertEquals(d.sink?.ntfy?.channel, "ring-feedback");
});

Deno.test("a misconfigured root node sinks cleanly", async () => {
  const bad = { ...CASCADE, root: "nope" };
  const r = await walkCascade(bad, "x", scripted({}));
  assertEquals(r.outcome, "sink");
  assert(r.reason?.includes("misconfigured"));
});

Deno.test("an option edging to a missing node sinks cleanly (CR-1: must not silently resolve as a leaf)", async () => {
  const bad: CascadeConfig = {
    ...CASCADE,
    nodes: {
      ...CASCADE.nodes,
      domain: {
        ...CASCADE.nodes.domain,
        options: [
          { id: "baby", description: "infant care", edge: "nonexistent" },
        ],
      },
    },
  };
  const r = await walkCascade(
    bad,
    "changed a wet diaper",
    scripted({ domain: { choice: "baby", confidence: 0.93 } }),
  );
  assertEquals(r.outcome, "sink");
  assertEquals(r.gate, "sink");
  assert(r.reason?.includes("misconfigured"));
  assert(r.reason?.includes("nonexistent"));
});
