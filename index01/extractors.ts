/**
 * Per-leaf regex extractors. von classifies WHICH leaf an utterance is (fuzzy,
 * forced-choice); these pull the closed-enum SLOTS out of the transcription for
 * that leaf (color, on/off, lock/unlock, amount, ...). Keeping extraction as
 * deterministic regex -- not the classifier -- is deliberate: enums must be
 * exact, and the ordering traps below (off-before-on, unlock-before-lock) are
 * load-bearing (design sec 5).
 *
 * Arg names are VERIFIED against @kneel/babybuddy (babybuddy.ts): log-feeding
 * {method,type,amount,amountUnit}, log-diaper {wet,solid,color,amount},
 * start-timer/stop-timer {name}.
 *
 * @module
 */

/** An extractor turns a leaf's transcription into the target method's args. */
export type Extractor = (text: string) => Record<string, unknown>;

// ── Shared amount parsing ────────────────────────────────────────────────────

const AMOUNT_OZ_RE = /(\d+(?:\.\d+)?)\s*(?:ounces?|oz)\b/i;
const AMOUNT_ML_RE = /(\d+(?:\.\d+)?)\s*ml\b/i;

function extractAmount(
  text: string,
): { amount: number; amountUnit: string } | null {
  const oz = text.match(AMOUNT_OZ_RE);
  if (oz) return { amount: parseFloat(oz[1]), amountUnit: "oz" };
  const ml = text.match(AMOUNT_ML_RE);
  if (ml) return { amount: parseFloat(ml[1]), amountUnit: "ml" };
  return null;
}

/**
 * First matching (regex -> value) pair wins. ORDER IS LOAD-BEARING: list the
 * narrower/negating pattern first (e.g. /unlock/ before /lock/, /off|out/ before
 * /on/), because the broader token is a substring of the narrower phrase.
 */
function firstMatch(
  text: string,
  ordered: Array<[RegExp, string]>,
): string | null {
  for (const [re, value] of ordered) {
    if (re.test(text)) return value;
  }
  return null;
}

// ── baby: diaper (log-diaper) ────────────────────────────────────────────────

const WET_RE = /\b(?:wet|peed?|urine)\b/i;
const SOLID_RE = /\b(?:solid|dirty|poop(?:ed|y)?|bm|bowel\s*movement|stool)\b/i;
const COLOR_RE = /\b(black|brown|green|yellow)\b/i;

/**
 * diaper slots. Decision D-wet (design sec 7): we send ONLY what was heard --
 * when a contents word is present we set that flag true; the opposite flag is
 * sent false only when the other contents word was heard, else left for
 * babybuddy's own defaults (wet=true, solid=false). Both-heard -> both true.
 */
export const diaper: Extractor = (text) => {
  const hasWet = WET_RE.test(text);
  const hasSolid = SOLID_RE.test(text);
  const out: Record<string, unknown> = {};
  if (hasWet || hasSolid) {
    out.wet = hasWet;
    out.solid = hasSolid;
  }
  const color = text.match(COLOR_RE);
  if (color) out.color = color[1].toLowerCase();
  const amt = extractAmount(text);
  if (amt) out.amount = amt.amount;
  return out;
};

// ── baby: feeding (log-feeding) ──────────────────────────────────────────────

// Longest key first so "left breast" wins over "left".
const FEED_METHOD: Array<[RegExp, string]> = [
  [/\bleft\s*breast\b/i, "left breast"],
  [/\bright\s*breast\b/i, "right breast"],
  [/\bboth\s*breasts?\b/i, "both breasts"],
  [/\bboth\s*sides?\b/i, "both breasts"],
  [/\bleft\s*side\b/i, "left breast"],
  [/\bright\s*side\b/i, "right breast"],
  [/\bparent\s*fed\b/i, "parent fed"],
  [/\bself\s*fed\b/i, "self fed"],
  [/\bbottle\b/i, "bottle"],
  [/\bnursed?\b|\bnursing\b/i, "both breasts"],
  [/\bleft\b/i, "left breast"],
  [/\bright\b/i, "right breast"],
  [/\bboth\b/i, "both breasts"],
];

const FEED_TYPE: Array<[RegExp, string]> = [
  [/\bfortified\b/i, "fortified breast milk"],
  [/\bformula\b/i, "formula"],
  [/\bsolids?\b|\bsolid\s*food\b/i, "solid food"],
  [/\bbreast\s*milk\b|\bbreastmilk\b/i, "breast milk"],
];

/** feeding slots; method defaults to bottle per config when unheard (sec 5). */
export const feeding: Extractor = (text) => {
  const out: Record<string, unknown> = {};
  out.method = firstMatch(text, FEED_METHOD) ?? "bottle";
  const type = firstMatch(text, FEED_TYPE);
  if (type) out.type = type;
  const amt = extractAmount(text);
  if (amt) {
    out.amount = amt.amount;
    out.amountUnit = amt.amountUnit;
  }
  return out;
};

// ── baby: timer (start-timer / stop-timer) ───────────────────────────────────

// Spoken type -> the capitalized babybuddy timer name. Longest first.
const TIMER_NAME: Array<[RegExp, string]> = [
  [/\btummy\s*time\b|\btummy\b/i, "Tummy Time"],
  [/\bpump(?:ing)?\b/i, "Pumping"],
  [/\bfeed(?:ing)?\b|\bnursing\b/i, "Feeding"],
  [/\bsleep\b|\bnap\b/i, "Sleep"],
];

/** timer slots. The babybuddy start/stop-timer arg name is `name` (verified). */
export const timer: Extractor = (text) => {
  const name = firstMatch(text, TIMER_NAME);
  return name ? { name } : {};
};

// ── home: light (light-set) ──────────────────────────────────────────────────

/** light state. off-before-on: "on" is a substring of many words; test off first. */
export const light: Extractor = (text) => {
  // Ordering trap (sec 5): /off|out/ BEFORE /on/.
  const state = firstMatch(text, [
    [/\b(?:off|out)\b/i, "off"],
    [/\bon\b/i, "on"],
  ]);
  return state ? { state } : {};
};

// ── home: lock (lock-set) ────────────────────────────────────────────────────

/** lock state. unlock-before-lock: "unlock" contains "lock"; test unlock first. */
export const lock: Extractor = (text) => {
  // Ordering trap (sec 5): /unlock/ BEFORE /lock/.
  const state = firstMatch(text, [
    [/\bunlock(?:ed)?\b/i, "unlock"],
    [/\block(?:ed)?\b/i, "lock"],
  ]);
  return state ? { state } : {};
};

/** Registry: extractor key (as named in the cascade config) -> function. */
export const extractors: Record<string, Extractor> = {
  diaper,
  feeding,
  timer,
  light,
  lock,
};

/** Run a named extractor, returning {} for an unknown/absent key. */
export function runExtractor(
  key: string | undefined,
  text: string,
): Record<string, unknown> {
  if (!key) return {};
  const fn = extractors[key];
  return fn ? fn(text) : {};
}
