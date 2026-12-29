import { assertEquals } from "jsr:@std/assert@1";
import { diaper, feeding, light, lock, timer } from "./extractors.ts";

// ── diaper ───────────────────────────────────────────────────────────────────

Deno.test("diaper: wet only (D-wet: send only what was heard)", () => {
  const a = diaper("changed a wet diaper");
  assertEquals(a.wet, true);
  assertEquals(a.solid, false);
});

Deno.test("diaper: solid + color", () => {
  const a = diaper("dirty diaper, green");
  assertEquals(a.solid, true);
  assertEquals(a.wet, false);
  assertEquals(a.color, "green");
});

Deno.test("diaper: both wet and solid", () => {
  const a = diaper("wet and poopy");
  assertEquals(a.wet, true);
  assertEquals(a.solid, true);
});

Deno.test("diaper: no contents words -> no wet/solid slots (babybuddy defaults apply)", () => {
  const a = diaper("diaper change");
  assertEquals(a.wet, undefined);
  assertEquals(a.solid, undefined);
});

Deno.test("diaper ASR-noise: 'tiger' extracts no slots (von still classified it)", () => {
  assertEquals(diaper("tiger"), {});
});

// ── feeding ──────────────────────────────────────────────────────────────────

Deno.test("feeding: left side -> left breast, oz amount", () => {
  const a = feeding("fed left side 4 oz");
  assertEquals(a.method, "left breast");
  assertEquals(a.amount, 4);
  assertEquals(a.amountUnit, "oz");
});

Deno.test("feeding: unspecified method defaults to bottle", () => {
  const a = feeding("just ate a little");
  assertEquals(a.method, "bottle");
});

Deno.test("feeding: ml amount + formula type", () => {
  const a = feeding("bottle 120 ml formula");
  assertEquals(a.method, "bottle");
  assertEquals(a.type, "formula");
  assertEquals(a.amount, 120);
  assertEquals(a.amountUnit, "ml");
});

// ── timer ────────────────────────────────────────────────────────────────────

Deno.test("timer: spoken types map to capitalized babybuddy names", () => {
  assertEquals(timer("start a sleep timer").name, "Sleep");
  assertEquals(timer("start a nap timer").name, "Sleep");
  assertEquals(timer("feeding timer").name, "Feeding");
  assertEquals(timer("tummy time timer").name, "Tummy Time");
  assertEquals(timer("pumping timer").name, "Pumping");
});

Deno.test("timer ASR-noise: 'snap'/'timmy'/'pumpkin' extract no name", () => {
  assertEquals(timer("snap"), {});
  assertEquals(timer("timmy"), {});
  assertEquals(timer("pumpkin"), {});
});

// ── light (off-before-on ordering trap) ──────────────────────────────────────

Deno.test("light: on and off", () => {
  assertEquals(light("turn the lights on").state, "on");
  assertEquals(light("turn the lights off").state, "off");
});

Deno.test("light: off wins when both tokens appear (ordering trap)", () => {
  assertEquals(light("on off").state, "off");
});

Deno.test("light ASR-noise: 'of' / 'lice' extract no state", () => {
  assertEquals(light("lights of"), {});
  assertEquals(light("lice"), {});
});

// ── lock (unlock-before-lock ordering trap) ──────────────────────────────────

Deno.test("lock: lock and unlock", () => {
  assertEquals(lock("lock the front door").state, "lock");
  assertEquals(lock("please unlock the door").state, "unlock");
});

Deno.test("lock: unlock wins (contains the substring 'lock')", () => {
  assertEquals(lock("unlock").state, "unlock");
});

Deno.test("lock ASR-noise: 'store' extracts no state", () => {
  assertEquals(lock("store"), {});
});
