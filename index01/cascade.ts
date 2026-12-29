/**
 * The in-process cascade-walk engine. von classifies intent with a small tree of
 * forced-choice nodes (design sec 2): a DOMAIN node routes to a per-domain
 * intent node, whose leaf names the dispatch. This module poses each node's
 * question to a classifier (injected -- the live path binds ./systemone.ts; tests
 * inject a mock), applies the per-node confidence gate, descends an option's
 * `edge`, and resolves a terminal leaf.
 *
 * Two load-bearing levers from real held-out ring fires (design sec 0): every
 * node carries an explicit `other` option (von is FORCED-CHOICE and will
 * confidently misclassify out-of-scope speech without it), and the option
 * descriptions are contrastive (what makes THIS option distinct). buildQuestion
 * guarantees the `other` option is always present.
 *
 * @module
 */

import type {
  CascadeConfig,
  GateThresholds,
  NodeOption,
  VonChoiceNode,
} from "./routing.ts";
import type { ChoiceAnswer, ChoiceQuestion } from "./systemone.ts";

/** Injected classifier: (state, questions) -> per-question answers. */
export type ClassifyFn = (
  state: string,
  questions: Record<string, ChoiceQuestion>,
) => Promise<Record<string, ChoiceAnswer>>;

/** Gate decision for one classification. */
export type Gate = "act" | "ntfy-confirm" | "sink";

/** The outcome of a cascade walk. */
export interface CascadeResult {
  /**
   * - "resolved": reached a terminal leaf with confidence >= confirm.
   * - "sink":     choice was `other`, or confidence < confirm, at some node.
   */
  outcome: "resolved" | "sink";
  /** Gate decision at the resolving/sinking node. */
  gate: Gate;
  /** Node id where the walk ended. */
  node: string;
  /** Chosen option id at the ending node. */
  choice: string;
  /** Confidence at the ending node. */
  confidence: number;
  /** Descent path, e.g. ["domain:baby@0.93", "baby:log-diaper@0.88"]. */
  path: string[];
  /** The resolved terminal option (only when outcome === "resolved"). */
  option?: NodeOption;
  /** Human reason (only when outcome === "sink"). */
  reason?: string;
}

/**
 * Build the /v1/systemone question for a node: its instructions + one criterion
 * per option (contrastive description, falling back to the option id), ALWAYS
 * including an explicit `other` option. The `other` option is the forced-choice
 * escape hatch that stops von confidently misclassifying out-of-scope speech.
 */
export function buildQuestion(node: VonChoiceNode): ChoiceQuestion {
  const criteria: Record<string, string> = {};
  for (const opt of node.options) {
    criteria[opt.id] = opt.description ?? opt.id;
  }
  // Mandatory `other` (the 79->100% accuracy lever); never overwritten by an
  // option literally named "other" earlier -- we always set it last.
  criteria.other = node.otherDescription ??
    "genuine noise / none of the above; do not force-fit.";
  return { type: "choice", instructions: node.instructions, criteria };
}

/** Decide the gate band for a confidence against the thresholds. */
export function decideGate(confidence: number, gate: GateThresholds): Gate {
  if (confidence >= gate.descend) return "act";
  if (confidence >= gate.confirm) return "ntfy-confirm";
  return "sink";
}

/**
 * Walk the cascade from `config.root`, classifying `text` at each node with
 * `classifyFn`. Per node:
 *   - choice === "other" OR confidence < confirm -> terminate at the sink.
 *   - confidence in [confirm, descend) -> terminate as ntfy-confirm (no descend,
 *     no dispatch: too shaky to act on, worth a "did you mean" ping).
 *   - confidence >= descend -> descend the option's `edge` (if any), else resolve
 *     the terminal leaf.
 * Never throws for a classification outcome; a classifier TRANSPORT failure is
 * surfaced by classifyFn throwing (VonUnreachableError), which the caller
 * (resolve) catches for the F5 fallback.
 */
export async function walkCascade(
  config: CascadeConfig,
  text: string,
  classifyFn: ClassifyFn,
): Promise<CascadeResult> {
  const path: string[] = [];
  let nodeId = config.root;
  // Guard against a mis-configured cyclic cascade.
  for (let hops = 0; hops < 16; hops++) {
    const node: VonChoiceNode | undefined = config.nodes[nodeId];
    if (!node) {
      return {
        outcome: "sink",
        gate: "sink",
        node: nodeId,
        choice: "",
        confidence: 0,
        path,
        reason: `cascade misconfigured: no node '${nodeId}'`,
      };
    }

    const answers = await classifyFn(text, { [nodeId]: buildQuestion(node) });
    const answer = answers[nodeId];
    const choice = answer?.choice ?? "other";
    const confidence = answer?.confidence ?? 0;
    path.push(`${nodeId}:${choice}@${confidence.toFixed(2)}`);
    const gate = decideGate(confidence, config.gate);

    // Forced-choice escape or too-low confidence -> sink.
    if (choice === "other" || gate === "sink") {
      return {
        outcome: "sink",
        gate: "sink",
        node: nodeId,
        choice,
        confidence,
        path,
        reason: choice === "other"
          ? `classified as 'other' at ${nodeId} (out of scope)`
          : `low confidence ${
            confidence.toFixed(2)
          } < ${config.gate.confirm} at ${nodeId}`,
      };
    }

    const option = node.options.find((o) => o.id === choice);
    if (!option) {
      return {
        outcome: "sink",
        gate: "sink",
        node: nodeId,
        choice,
        confidence,
        path,
        reason: `unknown option '${choice}' at ${nodeId}`,
      };
    }

    // Mid confidence: do not descend, do not dispatch -- ntfy-confirm the guess.
    if (gate === "ntfy-confirm") {
      return {
        outcome: "sink",
        gate: "ntfy-confirm",
        node: nodeId,
        choice,
        confidence,
        path,
        option,
        reason: `confidence ${
          confidence.toFixed(2)
        } in confirm band at ${nodeId}`,
      };
    }

    // gate === "act": descend an edge, else resolve the terminal leaf.
    if (option.edge) {
      if (!config.nodes[option.edge]) {
        return {
          outcome: "sink",
          gate: "sink",
          node: nodeId,
          choice,
          confidence,
          path,
          reason:
            `cascade misconfigured: option '${choice}' at ${nodeId} edges to ` +
            `missing node '${option.edge}'`,
        };
      }
      nodeId = option.edge;
      continue;
    }
    return {
      outcome: "resolved",
      gate: "act",
      node: nodeId,
      choice,
      confidence,
      path,
      option,
    };
  }

  return {
    outcome: "sink",
    gate: "sink",
    node: nodeId,
    choice: "",
    confidence: 0,
    path,
    reason: "cascade exceeded max depth (cycle?)",
  };
}
