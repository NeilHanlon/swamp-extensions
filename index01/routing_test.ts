import { assert, assertEquals } from "jsr:@std/assert@1";
import { resolveStatic } from "./routing.ts";
import type { NormalizedEvent } from "./index01_webhook.ts";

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

function button(
  trigger: string,
  overrides: Partial<NormalizedEvent> = {},
): NormalizedEvent {
  return {
    deliveryId: "b1",
    trigger,
    client: "ring",
    test: false,
    contentKind: "button",
    gesture: trigger,
    clicks: 1,
    parseError: false,
    ...overrides,
  };
}

const OPTS = { babybuddyBehavior: "babybuddy" };

Deno.test("a voice press with a transcription returns null (goes to the cascade)", () => {
  assertEquals(resolveStatic(voice("changed a wet diaper"), OPTS), null);
});

Deno.test("parseError events -> none with the reason preserved", () => {
  const ev: NormalizedEvent = {
    deliveryId: "d3",
    trigger: "single-click-hold",
    client: "ring",
    test: false,
    contentKind: "unparsed",
    parseError: true,
    reason: "body parse failed: boom",
  };
  const d = resolveStatic(ev, OPTS);
  assert(d);
  assertEquals(d.action, "none");
  assertEquals(d.reason, "body parse failed: boom");
});

Deno.test("unconfigured button event (no transcription) -> none", () => {
  const d = resolveStatic(button("click"), OPTS);
  assert(d);
  assertEquals(d.action, "none");
});

Deno.test("configured click gesture dispatches its fixed action (bypasses cascade)", () => {
  const d = resolveStatic(button("double-click"), {
    babybuddyBehavior: "babybuddy",
    gestureRoutes: {
      "double-click": { method: "start-timer", args: { name: "Sleep" } },
    },
  });
  assert(d);
  assertEquals(d.action, "dispatch");
  assertEquals(d.targetBehavior, "babybuddy");
  assertEquals(d.method, "start-timer");
  assertEquals(d.args?.name, "Sleep");
  assertEquals(d.intent, "gesture:double-click");
  assertEquals(d.gate, "act");
});

Deno.test("configured gesture targetBehavior defaults to babybuddyBehavior", () => {
  const d = resolveStatic(button("triple-click"), {
    babybuddyBehavior: "bb-instance",
    gestureRoutes: { "triple-click": { method: "list-timers" } },
  });
  assert(d);
  assertEquals(d.targetBehavior, "bb-instance");
  assertEquals(d.method, "list-timers");
});

Deno.test("configured gesture may target another behavior", () => {
  const d = resolveStatic(button("click"), {
    babybuddyBehavior: "babybuddy",
    gestureRoutes: {
      "click": {
        targetBehavior: "ntfy",
        method: "notify",
        args: { topic: "ring" },
      },
    },
  });
  assert(d);
  assertEquals(d.targetBehavior, "ntfy");
  assertEquals(d.method, "notify");
  assertEquals(d.args?.topic, "ring");
});

Deno.test("a configured trigger wins over voice-intent parsing (path 1)", () => {
  const d = resolveStatic(
    voice("fed bottle", { trigger: "single-click-hold" }),
    {
      babybuddyBehavior: "babybuddy",
      gestureRoutes: { "single-click-hold": { method: "list-timers" } },
    },
  );
  assert(d);
  assertEquals(d.action, "dispatch");
  assertEquals(d.method, "list-timers");
  assertEquals(d.intent, "gesture:single-click-hold");
});

Deno.test("an unconfigured click gesture still resolves to none", () => {
  const d = resolveStatic(button("double-click"), {
    babybuddyBehavior: "babybuddy",
    gestureRoutes: { "click": { method: "list-timers" } },
  });
  assert(d);
  assertEquals(d.action, "none");
});
