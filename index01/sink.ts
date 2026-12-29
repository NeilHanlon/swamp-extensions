/**
 * The three-way sink: EVERY router fire produces (1) an ntfy note to the
 * configured topic so the screenless ring gives feedback, (2) a durable capture
 * record (written by the router behavior), and (3) for a dictated dev-task, a
 * promote to a Super Productivity Inbox (the operator's triage surface).
 *
 * This module is pure: from a cascade result it assembles the full
 * RouteDescriptor -- the dispatch target/args (via the regex extractor + config
 * defaults), the gate decision, and the SinkDescriptor (ntfy title+message +
 * optional SP promote). The router writes the descriptor; the index01-route
 * workflow performs the ntfy/dispatch/SP effects from it.
 *
 * @module
 */

import type { CascadeResult } from "./cascade.ts";
import type { NormalizedEvent } from "./index01_webhook.ts";
import type {
  CascadeConfig,
  RouteDescriptor,
  SinkConfig,
  SinkDescriptor,
} from "./routing.ts";
import { runExtractor } from "./extractors.ts";

/** babybuddy methods that accept a free-text `notes` arg (verified). */
const NOTE_METHODS = new Set([
  "log-feeding",
  "log-diaper",
  "log-pumping",
  "log-sleep",
]);

/** Build the note string for a dispatch (mirrors the pre-cascade behavior). */
function noteFor(event: NormalizedEvent, noteSuffix?: string): string {
  const parts = ["via Index 01 ring"];
  if (noteSuffix) parts.push(noteSuffix);
  if (event.test) parts.push("(test)");
  return parts.join(" ");
}

/**
 * Build the ntfy note + optional SP promote for a cascade result. ntfy fires on
 * EVERY resolution (classify success, ntfy-confirm, or a sink) -- the message
 * text is what differs.
 */
export function buildSinkDescriptor(
  result: CascadeResult,
  sink: SinkConfig,
  raw: string,
): SinkDescriptor {
  const channel = sink.ntfy.channel;
  const on = sink.ntfy.on;
  const leaf = `${result.node}/${result.choice}`;
  let title = "Index 01 ring";
  let message: string;

  if (result.outcome === "resolved" && result.option?.capture === "devtask") {
    title = "Index 01: dev task";
    message = `Captured: ${raw}`;
  } else if (result.outcome === "resolved" && result.option?.dispatch) {
    title = "Index 01: logged";
    message =
      `${leaf} -> ${result.option.dispatch.behavior}.${result.option.dispatch.method}`;
  } else if (result.outcome === "resolved") {
    // Resolved to a leaf with no dispatch binding (home classify-only this build).
    title = "Index 01: classified";
    message = `${leaf} (no device dispatch this build)`;
  } else if (result.gate === "ntfy-confirm") {
    title = "Index 01: confirm?";
    message = `Did you mean ${leaf}? (confidence ${
      result.confidence.toFixed(2)
    }) -- re-speak to confirm.`;
  } else {
    title = "Index 01: not classified";
    message = `Could not classify: "${raw}"`;
  }

  const descriptor: SinkDescriptor = { ntfy: { channel, title, message, on } };

  if (result.outcome === "resolved" && result.option?.capture === "devtask") {
    const p = sink.promote["dev-task"];
    descriptor.promote = { to: p.to, project: p.project };
  }
  return descriptor;
}

/**
 * Assemble the full RouteDescriptor from a cascade result. Pure + testable: the
 * router just writes what this returns.
 *
 * - A resolved leaf with a dispatch binding at the `act` gate -> action
 *   "dispatch" (args from the extractor + config defaults + a note where the
 *   method supports one).
 * - Everything else (ntfy-confirm, a sink, a dev-task capture, a classify-only
 *   home leaf) -> action "none"; the ntfy note (and SP promote, for a dev-task)
 *   still fire from the SinkDescriptor.
 */
export function buildCascadeDescriptor(
  event: NormalizedEvent,
  result: CascadeResult,
  cfg: CascadeConfig,
  opts: { babybuddyBehavior: string; noteSuffix?: string },
  raw: string,
): RouteDescriptor {
  const sink = buildSinkDescriptor(result, cfg.sink, raw);
  const intent = result.choice ? `${result.node}/${result.choice}` : "none";

  const base: RouteDescriptor = {
    deliveryId: event.deliveryId,
    trigger: event.trigger,
    test: event.test,
    intent,
    confidence: result.confidence,
    raw,
    action: "none",
    gate: result.gate,
    path: result.path,
    sink,
    reason: result.reason,
  };

  // Only a resolved, act-gated leaf with a dispatch binding actually dispatches.
  if (
    result.outcome === "resolved" &&
    result.gate === "act" &&
    result.option?.dispatch
  ) {
    const d = result.option.dispatch;
    const target = d.behavior === "babybuddy"
      ? opts.babybuddyBehavior
      : d.behavior;
    const args: Record<string, unknown> = {
      ...(cfg.defaults[result.choice] ?? {}),
      ...runExtractor(result.option.extractor, raw),
    };
    if (NOTE_METHODS.has(d.method)) {
      args.notes = noteFor(event, opts.noteSuffix);
    }
    return {
      ...base,
      action: "dispatch",
      targetBehavior: target,
      method: d.method,
      args,
      reason: undefined,
    };
  }

  // Resolved to a classify-only leaf (e.g. a dev-task capture, or a home leaf
  // with no dispatch binding this build): no dispatch, but ntfy/promote stand.
  if (result.outcome === "resolved" && !base.reason) {
    base.reason = result.option?.capture
      ? `captured (${result.option.capture})`
      : "classify-only leaf (no dispatch binding)";
  }
  return base;
}
