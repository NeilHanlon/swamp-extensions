/**
 * Routing types + the static (non-cascade) resolution paths for the Index 01
 * router. The voice path is now classified by a `von` decision-model CASCADE
 * (see ./cascade.ts) rather than the old flat regex table; this module holds the
 * shared descriptor/config TYPES, the gesture-bypass (path 1) resolution, and
 * the small pure builders the router uses to turn a cascade result into a
 * dispatch descriptor.
 *
 * It never calls a target behavior. The `index01-route` workflow performs the
 * actual, idempotent dispatch from the descriptor produced here.
 *
 * @module
 */

import type { NormalizedEvent } from "./index01_webhook.ts";
import type { ClientConfig } from "./systemone.ts";

// ── Cascade + classifier config (mirrors globalArguments; see design sec 3) ──

/** Confidence gate: >=descend act/descend ; confirm..descend ntfy-confirm ; <confirm sink. */
export interface GateThresholds {
  descend: number;
  confirm: number;
}

/** Backend-agnostic /v1/systemone client settings (the `classifier` block). */
export type ClassifierConfig = ClientConfig;

/** One option in a von-choice node. */
export interface NodeOption {
  /** Option id the classifier returns as its `choice`. */
  id: string;
  /** Contrastive description (what makes THIS option distinct; sec 4). */
  description?: string;
  /** Descend into this sub-node id instead of terminating here. */
  edge?: string;
  /** Regex extractor key (./extractors.ts) applied at a terminal leaf. */
  extractor?: string;
  /** Target behavior + method dispatched at a terminal leaf (omit = classify-only). */
  dispatch?: { behavior: string; method: string };
  /** Terminal capture label (e.g. "devtask") -- records the utterance, no dispatch. */
  capture?: string;
}

/** A von forced-choice node: pose the options, classify, gate, descend/resolve. */
export interface VonChoiceNode {
  kind: "von-choice";
  /** The question posed to the classifier. */
  instructions: string;
  options: NodeOption[];
  /** Description for the mandatory `other` option (the 79->100% accuracy lever). */
  otherDescription?: string;
  /** Where `other` routes (currently always the sink). */
  other: string;
}

/** Sink config: screenless-ring ntfy + durable capture + dev-task promotion. */
export interface SinkConfig {
  ntfy: { channel: string; on: string };
  capture: { store: string };
  promote: { "dev-task": { to: string; project: string } };
}

/** The whole cascade: root node, gate, classifier, node map, defaults, sink. */
export interface CascadeConfig {
  root: string;
  gate: GateThresholds;
  classifier: ClassifierConfig;
  nodes: Record<string, VonChoiceNode>;
  defaults: Record<string, Record<string, unknown>>;
  sink: SinkConfig;
}

// ── Descriptor ───────────────────────────────────────────────────────────────

/** The ntfy + promote decisions carried alongside a route descriptor. */
export interface SinkDescriptor {
  /** Screenless-ring feedback: fires on EVERY resolution (classify or outage). */
  ntfy?: { channel: string; title: string; message: string; on: string };
  /** Promote a dev-task capture to SP (the triage surface). */
  promote?: { to: string; project: string };
}

export interface RouteDescriptor {
  deliveryId: string;
  trigger: string;
  test: boolean;
  intent: string;
  confidence: number;
  raw: string;
  /** "dispatch" = run targetBehavior.method(args); "none" = nothing to dispatch. */
  action: "dispatch" | "none";
  targetBehavior?: string;
  method?: string;
  args?: Record<string, unknown>;
  /** Why, when action is "none". */
  reason?: string;
  /** Gate decision for this fire. */
  gate?: "act" | "ntfy-confirm" | "sink";
  /** Cascade descent path, e.g. ["domain:baby@0.93", "baby:log-diaper@0.88"]. */
  path?: string[];
  /** The three-way sink: ntfy note (+ optional SP promote). */
  sink?: SinkDescriptor;
}

/**
 * A fixed action a ring trigger maps to, independent of any transcription. This
 * is how non-voice click gestures (click / double-click / triple-click) are
 * routed, and it lets a user pin any trigger to a fixed action (path 1 -- it
 * BYPASSES the von cascade). Supplied from the router's globalArguments.
 */
export interface GestureRoute {
  targetBehavior?: string;
  method: string;
  args?: Record<string, unknown>;
}

export interface RouteOptions {
  /** Instance name of the Baby Buddy behavior (fallback dispatch target). */
  babybuddyBehavior: string;
  /** Appended to a note where the method supports one. */
  noteSuffix?: string;
  /** User-configurable trigger -> fixed action map (path 1, wins over the cascade). */
  gestureRoutes?: Record<string, GestureRoute>;
}

/** Build an action="none" descriptor. */
export function noneDescriptor(
  event: NormalizedEvent,
  intent: string,
  confidence: number,
  raw: string,
  reason: string,
): RouteDescriptor {
  return {
    deliveryId: event.deliveryId,
    trigger: event.trigger,
    test: event.test,
    intent,
    confidence,
    raw,
    action: "none",
    reason,
  };
}

/**
 * Resolve the STATIC (non-cascade) paths of a ring event:
 *   1. parse error            -> none descriptor.
 *   2. a configured gesture    -> that fixed action (path 1, bypasses the cascade).
 *   3. a voiceless/unparsed press without a transcription -> none descriptor.
 * Returns `null` when the event is a voice press that must go through the von
 * cascade -- the router then calls walkCascade() and builds the descriptor.
 */
export function resolveStatic(
  event: NormalizedEvent,
  opts: RouteOptions,
): RouteDescriptor | null {
  if (event.parseError) {
    return noneDescriptor(
      event,
      "unknown",
      0,
      "",
      event.reason ?? "parse error",
    );
  }

  // Path 1: a user-configured trigger -> fixed action (wins over the cascade).
  const configured = opts.gestureRoutes?.[event.trigger];
  if (configured) {
    return {
      deliveryId: event.deliveryId,
      trigger: event.trigger,
      test: event.test,
      intent: `gesture:${event.trigger}`,
      confidence: 1,
      raw: event.transcription ?? "",
      action: "dispatch",
      targetBehavior: configured.targetBehavior ?? opts.babybuddyBehavior,
      method: configured.method,
      args: { ...(configured.args ?? {}) },
      gate: "act",
    };
  }

  // No transcription and no gesture route -> nothing to classify.
  if (event.contentKind !== "voice" || !event.transcription) {
    return noneDescriptor(
      event,
      "unknown",
      0,
      "",
      `no transcription and no gestureRoute for trigger '${event.trigger}' ` +
        `(contentKind=${event.contentKind})`,
    );
  }

  // A voice press with a transcription: hand off to the cascade.
  return null;
}
