/**
 * `@kneel/index01` -- the voice-intent router behavior.
 *
 * `resolve` takes the normalized ring event the webhook produced and writes a
 * *dispatch descriptor* (a `route` resource) plus a durable `capture` record.
 * Classification is a small CASCADE of `von` decision-model nodes walked
 * IN-PROCESS (./cascade.ts) over an OWN MIT /v1/systemone client (./systemone.ts,
 * no AGPL typesafe-ai dependency); params are pulled by regex (./extractors.ts);
 * the three-way sink (ntfy + capture + dev-task->SP) is assembled by ./sink.ts.
 *
 * It deliberately does NOT invoke a target behavior. The `index01-route`
 * workflow reads the descriptor and performs each external effect (dispatch /
 * ntfy / SP), each gated by its OWN per-effect idempotency marker, so a
 * crash/resume never skips or (beyond the documented at-least-once) double-fires.
 *
 * von-down fallback (F5): a classifier transport failure inside resolve is caught
 * and resolves to a sink/'none' descriptor (the ntfy note still fires a "could
 * not classify" ping) rather than throwing -- the ring has no screen. Note this
 * means a von-down utterance is TERMINALLY handled as "could not classify" (the
 * run completes successfully, nothing to resume); the user simply re-speaks.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  noneDescriptor,
  resolveStatic,
  type RouteDescriptor,
} from "./routing.ts";
import type { CascadeConfig } from "./routing.ts";
import { walkCascade } from "./cascade.ts";
import type { ClassifyFn } from "./cascade.ts";
import { buildCascadeDescriptor } from "./sink.ts";
import { classify, VonUnreachableError } from "./systemone.ts";
import type { NormalizedEvent } from "./index01_webhook.ts";

// ── Global arguments ─────────────────────────────────────────────────────────

const GestureRouteSchema = z.object({
  targetBehavior: z.string().optional().describe(
    "Behavior to dispatch to; defaults to babybuddyBehavior when omitted.",
  ),
  method: z.string().describe("Method key to run (e.g. 'start-timer')."),
  args: z.record(z.string(), z.unknown()).default({}).describe(
    "Arguments passed verbatim to the method.",
  ),
});

const ClassifierSchema = z.object({
  baseUrl: z.string().default("http://127.0.0.1:8000").describe(
    "Base URL of the /v1/systemone backend (local von, hosted TypeSafe, ...).",
  ),
  model: z.string().default("von-1.3.0").describe("Decision-model id."),
  timeoutMs: z.number().default(5000).describe("Per-attempt request timeout."),
  maxRetries: z.number().default(2).describe(
    "Retries after the first attempt (network err / 5xx / 429).",
  ),
  apiKey: z.string().optional().meta({ sensitive: true }).describe(
    "Bearer token for a hosted backend; omit for local von.",
  ),
});

const NodeOptionSchema = z.object({
  id: z.string(),
  description: z.string().optional(),
  edge: z.string().optional(),
  extractor: z.string().optional(),
  dispatch: z.object({ behavior: z.string(), method: z.string() }).optional(),
  capture: z.string().optional(),
});

const VonChoiceNodeSchema = z.object({
  kind: z.literal("von-choice").default("von-choice"),
  instructions: z.string(),
  options: z.array(NodeOptionSchema),
  otherDescription: z.string().optional(),
  other: z.string().default("sink"),
});

const SinkConfigSchema = z.object({
  ntfy: z.object({
    channel: z.string(),
    on: z.string().default("every-dispatch"),
  }),
  capture: z.object({ store: z.string().default("router-data") }).default({
    store: "router-data",
  }),
  promote: z.object({
    "dev-task": z.object({ to: z.string(), project: z.string() }),
  }),
});

const CascadeSchema = z.object({
  root: z.string().default("domain"),
  gate: z.object({
    descend: z.number().default(0.8),
    confirm: z.number().default(0.5),
  }).default({ descend: 0.8, confirm: 0.5 }),
  classifier: ClassifierSchema.default(() => ClassifierSchema.parse({})),
  nodes: z.record(z.string(), VonChoiceNodeSchema).default({}),
  defaults: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  sink: SinkConfigSchema,
}).optional().describe(
  "The von classifier cascade: root node, confidence gate, backend-agnostic " +
    "classifier block, the node map (each a von-choice), per-leaf defaults, and " +
    "the three-way sink. Absent -> voice events resolve to a 'no cascade' note.",
);

const GlobalArgsSchema = z.object({
  babybuddyBehavior: z.string().default("babybuddy").describe(
    "Instance name of the @kneel/babybuddy behavior for baby logging dispatch.",
  ),
  noteSuffix: z.string().optional().describe(
    "Optional extra text appended to the entry notes (after 'via Index 01 ring').",
  ),
  gestureRoutes: z.record(z.string(), GestureRouteSchema).default({}).describe(
    "User-configurable map from a ring trigger ('single-click-hold', " +
      "'double-click-hold', 'click', 'double-click', 'triple-click', ...) to a " +
      "fixed action {targetBehavior?, method, args}. A configured trigger " +
      "BYPASSES the von cascade (path 1), so this routes voiceless click " +
      "gestures and pins a voice gesture to a fixed action.",
  ),
  cascade: CascadeSchema,
  metadata: z.record(z.string(), z.unknown()).default({}),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// ── Input: the normalized event from the webhook ─────────────────────────────

const EventSchema = z.object({
  deliveryId: z.string(),
  trigger: z.string(),
  client: z.string().default("ring"),
  test: z.boolean().default(false),
  contentKind: z.enum(["voice", "button", "unparsed"]),
  transcription: z.string().optional(),
  recordedAt: z.number().optional(),
  gesture: z.string().optional(),
  clicks: z.number().optional(),
  audioRef: z.string().nullable().optional(),
  parseError: z.boolean().default(false),
  reason: z.string().optional(),
});

// ── Resource: the dispatch descriptor ────────────────────────────────────────

const SinkDescriptorSchema = z.object({
  ntfy: z.object({
    channel: z.string(),
    title: z.string(),
    message: z.string(),
    on: z.string(),
  }).optional(),
  promote: z.object({ to: z.string(), project: z.string() }).optional(),
});

const RouteSchema = z.object({
  deliveryId: z.string(),
  trigger: z.string(),
  test: z.boolean(),
  intent: z.string(),
  confidence: z.number(),
  raw: z.string(),
  action: z.enum(["dispatch", "none"]),
  targetBehavior: z.string().optional(),
  method: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().optional(),
  gate: z.enum(["act", "ntfy-confirm", "sink"]).optional(),
  path: z.array(z.string()).optional(),
  sink: SinkDescriptorSchema.optional(),
});

// ── Resource: the durable capture record (one per fire) ──────────────────────

const CaptureSchema = z.object({
  deliveryId: z.string(),
  raw: z.string(),
  intent: z.string(),
  confidence: z.number(),
  gate: z.string().optional(),
  path: z.array(z.string()).optional(),
  descriptor: z.record(z.string(), z.unknown()),
  capturedAt: z.string(),
});

// ── Resource: the per-effect idempotency marker ──────────────────────────────

const CommittedSchema = z.object({
  deliveryId: z.string(),
  effect: z.string(),
  committedAt: z.string(),
});

const CommitArgs = z.object({
  deliveryId: z.string().describe("Delivery id whose effect was committed."),
});

// Minimal shape of the method context swamp passes to execute().
interface Logger {
  info: (msg: string, fields?: Record<string, unknown>) => void;
}
interface MethodContext {
  globalArgs: GlobalArgs;
  logger: Logger;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
}

/** The sink/'none' descriptor emitted when the classifier is unreachable (F5). */
function vonDownDescriptor(
  event: NormalizedEvent,
  cfg: CascadeConfig,
  raw: string,
  detail: string,
): RouteDescriptor {
  return {
    deliveryId: event.deliveryId,
    trigger: event.trigger,
    test: event.test,
    intent: "none",
    confidence: 0,
    raw,
    action: "none",
    reason: `von-unreachable: ${detail}`,
    gate: "sink",
    path: [],
    sink: {
      ntfy: {
        channel: cfg.sink.ntfy.channel,
        title: "Index 01: classifier down",
        message: `Could not classify (von unreachable): "${raw}"`,
        on: cfg.sink.ntfy.on,
      },
    },
  };
}

/**
 * Resolve a normalized event to a dispatch descriptor. Pure of resource I/O so
 * tests can inject a mock `classifyFn`; the behavior method binds the real
 * ./systemone.ts client. Precedence: parse error -> gesture bypass -> no-voice
 * none -> von cascade (with the von-down fallback).
 */
export async function resolveEvent(
  event: NormalizedEvent,
  g: GlobalArgs,
  classifyFn: ClassifyFn,
): Promise<RouteDescriptor> {
  const opts = {
    babybuddyBehavior: g.babybuddyBehavior,
    noteSuffix: g.noteSuffix,
    gestureRoutes: g.gestureRoutes,
  };
  const stat = resolveStatic(event, opts);
  if (stat) return stat;

  const cfg = g.cascade as unknown as CascadeConfig | undefined;
  const raw = event.transcription ?? "";
  if (!cfg) {
    return noneDescriptor(event, "none", 0, raw, "no cascade configured");
  }

  try {
    const result = await walkCascade(cfg, raw, classifyFn);
    return buildCascadeDescriptor(event, result, cfg, opts, raw);
  } catch (err) {
    if (err instanceof VonUnreachableError) {
      return vonDownDescriptor(event, cfg, raw, err.message);
    }
    throw err;
  }
}

async function writeCommit(
  context: MethodContext,
  deliveryId: string,
  effect: string,
) {
  const handle = await context.writeResource(
    "committed",
    `committed:${effect}:${deliveryId}`,
    { deliveryId, effect, committedAt: new Date().toISOString() },
  );
  return { dataHandles: [handle] };
}

/**
 * The `@kneel/index01` router behavior. `resolve` turns a normalized ring event
 * into a dispatch descriptor (`route`) + a durable `capture` record for the
 * `index01-route` workflow. The three `commit_*` methods each write ONE
 * per-effect idempotency marker (dispatch / ntfy / sp). It never calls a target.
 */
export const model = {
  type: "@kneel/index01",
  version: "2026.11.12.1",
  globalArguments: GlobalArgsSchema,

  resources: {
    route: {
      description:
        "A dispatch descriptor resolved from one ring event: the target " +
        "behavior + method + mapped args (or action 'none'), the gate decision, " +
        "and the three-way sink. Instanced by delivery id.",
      schema: RouteSchema,
      lifetime: "1h",
      garbageCollection: 50,
    },
    capture: {
      description:
        "A DURABLE record of EVERY router fire (design sec 3): the raw " +
        "utterance, the cascade path, the resolved descriptor. Retained long " +
        "(not short-lifetime/GC) so every fire stays retrievable for audit/eval. " +
        "Instanced as 'capture:<deliveryId>'.",
      schema: CaptureSchema,
      lifetime: "365d",
      garbageCollection: 10000,
    },
    committed: {
      description:
        "Per-effect idempotency marker: '<effect>' in {dispatch, ntfy, sp} for a " +
        "delivery id. The index01-route workflow guards each effect's step on " +
        "its OWN marker, so a re-delivery/resume never re-fires that effect " +
        "(beyond the documented at-least-once). Instanced 'committed:<effect>:<deliveryId>'.",
      schema: CommittedSchema,
      lifetime: "24h",
      garbageCollection: 600,
    },
  },

  methods: {
    resolve: {
      description:
        "Classify a ring event through the von cascade and write the dispatch " +
        "descriptor (route) + the durable capture record the index01-route " +
        "workflow executes. A classifier outage resolves to a sink/'none' note.",
      arguments: z.object({ event: EventSchema }),
      execute: async (
        args: { event: z.infer<typeof EventSchema> },
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const event = args.event as NormalizedEvent;
        const classifyFn: ClassifyFn = (state, questions) =>
          classify(
            (g.cascade as unknown as CascadeConfig).classifier,
            state,
            questions,
          );

        const descriptor = await resolveEvent(event, g, classifyFn);
        context.logger.info(
          "Resolved delivery {id}: intent={intent} action={action} gate={gate} -> {target} {method}",
          {
            id: descriptor.deliveryId,
            intent: descriptor.intent,
            action: descriptor.action,
            gate: descriptor.gate ?? "-",
            target: descriptor.targetBehavior ?? "-",
            method: descriptor.method ?? "-",
          },
        );

        const routeHandle = await context.writeResource(
          "route",
          descriptor.deliveryId,
          descriptor as unknown as Record<string, unknown>,
        );
        // Durable capture of every fire (router-owned, idempotent, no effect).
        const captureHandle = await context.writeResource(
          "capture",
          `capture:${descriptor.deliveryId}`,
          {
            deliveryId: descriptor.deliveryId,
            raw: descriptor.raw,
            intent: descriptor.intent,
            confidence: descriptor.confidence,
            gate: descriptor.gate,
            path: descriptor.path,
            descriptor: descriptor as unknown as Record<string, unknown>,
            capturedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [routeHandle, captureHandle] };
      },
    },

    commit_dispatch: {
      description:
        "Record that the babybuddy DISPATCH effect fired for a delivery id " +
        "(writes only committed:dispatch:<id>).",
      arguments: CommitArgs,
      execute: (args: z.infer<typeof CommitArgs>, context: MethodContext) =>
        writeCommit(context, args.deliveryId, "dispatch"),
    },

    commit_ntfy: {
      description:
        "Record that the NTFY effect fired for a delivery id (writes only " +
        "committed:ntfy:<id>).",
      arguments: CommitArgs,
      execute: (args: z.infer<typeof CommitArgs>, context: MethodContext) =>
        writeCommit(context, args.deliveryId, "ntfy"),
    },

    commit_sp: {
      description:
        "Record that the SP create_task effect fired for a delivery id (writes " +
        "only committed:sp:<id>).",
      arguments: CommitArgs,
      execute: (args: z.infer<typeof CommitArgs>, context: MethodContext) =>
        writeCommit(context, args.deliveryId, "sp"),
    },
  },
};
