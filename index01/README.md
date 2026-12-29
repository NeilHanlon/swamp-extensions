# @kneel/index01

Route **Pebble Index 01** smart-ring voice events into swamp.

The Index 01 ring is a button + microphone with no screen. A press records a few
seconds of audio; the open-source companion phone app transcribes it on-device
and POSTs a **signed webhook** carrying the plain-text transcription (and, in
Both mode, the recorded m4a). There is no pre-categorized intent in the webhook,
so intent classification happens here, server-side.

This extension is a generic voice-intent **router**. It classifies an utterance
with a small **cascade of `von` decision-model nodes** (fuzzy, forced-choice,
sub-second CPU), extracts closed-enum slots with **regex**, applies per-user
defaults, and resolves a _dispatch descriptor_. Baby Buddy (`@kneel/babybuddy`)
is the live dispatch target; a dictated dev-task is promoted to Super
Productivity; every fire pings an ntfy topic so the screenless ring has
feedback.

## How classification works

```
gesture (click / double-click / ...)  --direct-->  gestureRoutes binding  [bypasses von]
voice
  |
  v
N0  DOMAIN  (baby | home | computer | dev-task | other)   -- von choice
     |
     v  (descend)
N1  per-domain intent node (baby: 7 leaves; home: 3)      -- von choice
     |
     v  leaf chosen
REGEX EXTRACTOR -> apply DEFAULTS -> confidence GATE -> dispatch / sink
```

- **von classifies** (which domain, which action). It is FORCED-CHOICE, so every
  node carries an explicit `other` option and contrastive option descriptions --
  the two levers that took held-out accuracy 79/89% -> 100%.
- **Regex extracts** the closed enums (diaper wet/solid/color, feeding method,
  light on/off, lock/unlock, timer name). Ordering traps (off-before-on,
  unlock-before-lock) are encoded as ordered match lists.
- **The confidence gate** per node: `>= 0.80` act/descend; `0.50 - 0.80`
  ntfy-confirm (a "did you mean?" ping, no dispatch); `< 0.50` or `other` ->
  sink.

### The classifier client (own MIT, backend-agnostic)

`systemone.ts` is our OWN MIT implementation of the public `/v1/systemone`
forced-choice HTTP protocol -- it is NOT the AGPL `@swamp/typesafe-ai` client
(index01 is MIT and must stay MIT). It POSTs
`{state, model, questions:{<id>:{type:'choice', instructions, criteria}}}` and
parses `{answers:{<id>:{choice, probabilities, confidence}}}`, with a
per-attempt `AbortController` timeout, retry on network error / 5xx / 429
(honoring `Retry-After`), and a typed `VonUnreachableError` when every attempt
fails. The `classifier` config block points it at a local von
(`http://127.0.0.1:8000`), a hosted TypeSafe endpoint (set `apiKey` -> a
`Bearer` header), or any server speaking the contract.

**von-down fallback:** a classifier outage inside `resolve` is caught and
resolves to a sink/'none' descriptor (the ntfy note still fires "could not
classify") rather than failing the run -- the ring has no screen. The utterance
is terminally handled; there is nothing to resume, the user simply re-speaks.

## The three-way sink

Every router fire produces:

1. **ntfy** -- a note to a configured topic (via a `@mgreten/ntfy-notify`
   instance + its authed `send_authed` method) so the screenless ring gets
   feedback. Fires on EVERY resolution, including a von outage.
2. **capture** -- a DURABLE `capture` record (raw utterance, cascade path,
   descriptor) retained long, so every fire is retrievable for audit/eval.
3. **promote** -- a dictated dev-task also becomes a Super Productivity Inbox
   task (`sp.create_task`), the operator's triage surface.

## Pieces

| Artifact             | What it does                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index01_webhook.ts` | Verifies the HMAC signature + replay window, parses the body, archives the m4a, normalizes the event.                                                                   |
| `voice_router.ts`    | behavior `@kneel/index01`: `resolve` (classify -> descriptor + durable capture) + `commit_dispatch`/`commit_ntfy`/`commit_sp` per-effect markers. Never calls a target. |
| `systemone.ts`       | Own MIT `/v1/systemone` client (timeout, retry, `VonUnreachableError`).                                                                                                 |
| `cascade.ts`         | `buildQuestion` (mandatory `other`) + `walkCascade` (gate, descend, resolve).                                                                                           |
| `extractors.ts`      | Per-leaf regex slot extractors with the ordering traps.                                                                                                                 |
| `sink.ts`            | Pure assembly of the RouteDescriptor + the ntfy/promote SinkDescriptor.                                                                                                 |
| `routing.ts`         | Shared types + the static (gesture-bypass / none) resolution paths.                                                                                                     |
| `audio_store.ts`     | Persists the m4a to a configured directory on the serve host. Fail-open.                                                                                                |

## The dispatch workflow (per-effect idempotency)

`index01-route` reads the descriptor and performs up to three external effects,
each via `model.method()` inside a step **guard** (a `task.methodName` resolves
before the descriptor exists, so a guard defers to step time). Each effect has
its OWN committed marker checked FIRST, so a re-delivery/resume never re-fires
it:

- `committed:dispatch:<id>` gates the babybuddy dispatch (only
  `action ==
  "dispatch"`).
- `committed:ntfy:<id>` gates the ring note (keyed off `sink.ntfy`, NOT action
  -- so a sink/'none' or von-down descriptor still pings).
- `committed:sp:<id>` gates the SP Inbox task (only when `sink.promote`
  present).

**At-least-once, by design** (all three effects): a crash between an effect's
`model.method()` and its commit task can re-fire on `swamp workflow resume` -- a
duplicate babybuddy log, ntfy note, or SP task. Bounded and accepted.

## Instantiate

```bash
swamp behavior create @kneel/index01 index01-router \
  --global-arg babybuddyBehavior=babybuddy
```

The cascade (domain/intent nodes, contrastive option descriptions, classifier +
sink config) is supplied by the operator through the behavior's
`globalArguments` -- it is not baked into the extension. A different cascade is
just a different `nodes:` map, so each operator defines their own routing tree.

## Cascade notes

The reference cascade is a starting point, not a fixed contract:

- A domain can be **classify-only** -- if a leaf carries no dispatch binding it
  resolves to the ntfy sink (a feedback ping) rather than a device command.
  Useful for domains (e.g. home automation) whose target behavior does not exist
  yet.
- Add or remove leaves freely; a leaf is a `von` choice option plus its regex
  extractor. Re-add dropped intents as leaves when a route for them exists.

## Tests

```bash
~/.swamp/deno/deno test --no-check --allow-read --allow-write --allow-net *_test.ts
```

Unit tests cover the systemone client (mocked fetch), the cascade walk + gate
boundaries (mocked classifier), the extractors (incl. ASR-noise rows), the
descriptor/sink shape, the von-down fallback, and the commit-marker methods. The
workflow-level per-effect-marker (F3) and live-von smoke run at the factory
check stage.
