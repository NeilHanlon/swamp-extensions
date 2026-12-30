# Index 01 ring -- von cascade router design

Status: DESIGN (frame locked 2026-11-12). The design doc behind this extension's
voice-intent cascade; redline here if you fork or extend it.

The router behavior = `@kneel/index01` (voice_router.ts); webhook = `@kneel/index01-webhook`.

## 0. What this is

The ring captures speech -> phone offline STT -> HMAC webhook -> swamp router. The
router classifies intent with a small CASCADE of `von` decision-model nodes (local,
open-weight, /v1/systemone choice protocol, sub-second CPU), extracts params with
REGEX, applies per-user defaults, and dispatches a swamp method (or a workflow).

von classifies (fuzzy routing); regex extracts (closed enums: color, on/off,
lock/unlock). Proven lesson (real held-out ring fires): von is FORCED-CHOICE -- it
CONFIDENTLY misclassifies out-of-scope speech unless every node has an explicit
`other` option, and tightening option descriptions to be mutually-exclusive took
accuracy 79/89% -> 100%. Both levers are load-bearing.

## 1. Invariants (every utterance decomposes into these)

| # | Dimension | Values | Decided by |
|---|-----------|--------|-----------|
| 1 | Path     | voice -> cascade ; gesture -> direct binding | trigger header |
| 2 | Domain   | baby / home / computer / dev-task / (other) | von N0 |
| 3 | Action   | log / start / stop / set-state / arm | von leaf |
| 4 | Target   | diaper / feeding-timer / lights / door / house | von leaf |
| 5 | Slots    | diaper{wet,solid,color,amount} / timer{type} / light{on,off} / lock{lock,unlock} | regex extractor |
| 6 | Defaults | feeding->bottle ; stop->most-recent-active ; per-user | behavior config |
| 7 | Dispatch | single method / workflow (double-tap -> stop+start-sleep) | routing table |
| 8 | Gate     | act / ntfy-confirm / sink, per-node confidence | gate thresholds |

## 2. Cascade tree (3 live von nodes -- deliberately small)

```
 gesture (click/double/triple/..)  --direct-->  gestureRoutes binding  [bypasses von]
                                                 (may target a WORKFLOW)
 voice
   |
   v
 N0  DOMAIN (von choice)
     baby | home | computer | dev-task          other --> sink
      |       |        |          |
      v       v        v          v
   N1 BABY  N2 HOME  N3 COMPUTER  (terminal: capture, no sub-node)
    (7 leaves) (3 leaves) (future)   dev dictation IS the payload -> SP + capture
      |
      v leaf chosen
   REGEX EXTRACTOR -> apply DEFAULTS -> gate -> dispatch
```

## 3. Config schema (globalArguments) -- user-configurable, not dictated

The `von-choice` node is the reusable primitive. A user's whole cascade is just a
different `nodes:` map; the reference instance below is illustrative, not fixed.

```yaml
cascade:
  root: domain
  gate: { descend: 0.80, confirm: 0.50 }   # >=.80 act ; .50-.80 ntfy-confirm ; <.50 sink
  classifier:                              # backend-agnostic /v1/systemone client (OWN MIT systemone.ts)
    baseUrl: http://127.0.0.1:8000         # local von; or hosted TypeSafe, or any /v1/systemone endpoint
    model: von-1.3.0
    timeoutMs: 5000
  nodes:
    domain:
      kind: von-choice
      options:
        - { id: baby,     edge: baby }
        - { id: home,     edge: home }
        - { id: computer, edge: computer }        # future
        - { id: dev-task, capture: devtask }      # terminal, no sub-node
      other: sink
    baby:
      kind: von-choice
      options:
        - { id: log-diaper,     extractor: diaper, dispatch: { behavior: babybuddy, method: log-diaper } }
        - { id: log-feeding,    extractor: feeding, dispatch: { behavior: babybuddy, method: log-feeding } }
        - { id: log-sleep,      dispatch: { behavior: babybuddy, method: log-sleep } }
        - { id: log-pumping,    dispatch: { behavior: babybuddy, method: log-pumping } }
        - { id: log-tummy-time, dispatch: { behavior: babybuddy, method: log-tummy-time } }
        - { id: timer-start,    extractor: timer, dispatch: { behavior: babybuddy, method: start-timer } }
        - { id: timer-stop,     extractor: timer, dispatch: { behavior: babybuddy, method: stop-timer } }
      other: sink
    home:
      kind: von-choice
      options:
        - { id: light-set, extractor: light, dispatch: { behavior: <ha>, method: ... } }
        - { id: lock-set,  extractor: lock,  dispatch: { behavior: <ha>, method: ... } }
        - { id: arm-house, dispatch: { behavior: <ha>, method: ... } }
      other: sink
  defaults:
    feeding:    { method: bottle }
    timer-stop: { strategy: most-recent-active }

sink:                                                # DECIDED 2026-11-12: split
  ntfy:    { channel: my-ring-feed, on: every-dispatch }  # screenless-ring feedback
  capture: { store: router-data }                   # durable record of EVERY fire, retrievable
  promote: { dev-task: { to: sp, project: inbox } } # dev dictations ALSO -> SP Inbox task

# ntfy mechanics:
#   topic = your-ntfy-topic (pick your own). model = @mgreten/ntfy-notify ; a dedicated instance
#   ntfyUrl = https://your-ntfy-host.example.com
#   if your server requires auth, publish via an authed wrapper with a bearer token from a vault
#     (plain unauthenticated publish has no Authorization header).
#   one-time provisioning at deploy time: grant your publishing token write access on the new
#     topic (e.g. `ntfy access <user> <topic> rw` against your ntfy server), store the token in
#     a vault. Per-machine vaults need the secret set on every host that runs this.

gestureRoutes:                                       # path-1: bypasses von
  double-click-hold:
    bind: { workflow: stop-and-sleep }               # EXEMPLAR, not committed
    # future seams: time-of-day conditions ; "knocking" / QMK-layer modes ; debounce window
```

## 4. von choice-sets (verified; descriptions are the 79->100% lever)

Each node POSTs `{state, questions:{<id>:{type:choice, instructions, criteria:{opt:desc}}}}`.
Descriptions are written contrastively (what makes THIS option distinct + what belongs
ELSEWHERE). Every node includes `other`.

### N0 domain -- instructions: pick the single domain; if it does not clearly fit, pick other.
- baby: logging/timing an infant-care event (diapers, feedings, sleep, tummy time, pumping, baby timers). NOT house devices, NOT the workstation, NOT work notes.
- home: commanding a physical house device now (lights on/off, lock/unlock a door, arm the alarm / "lock the house"). Imperative device control, NOT logging, NOT the PC, NOT a note.
- computer: commanding the workstation itself (audio scene, unlock the computer). The PC, not house lights/locks, not a dictated task.
- dev-task: dictating a work task/note/reminder to capture for later (software/ops jargon, ticket phrasing, project/system names). Records words for later; does not operate a device; not about the baby.
- other: genuine noise / none of the above (accidental triggers, fragments, side conversation). Do not force-fit.

### N1 baby-intent -- instructions: which single baby-care action; logging = finished event, timers = live tracking; else other.
- log-diaper: recording a diaper change (diaper, wet, dirty, poopy, BM, solid, stool color). Diaper contents only.
- log-feeding: recording a feeding that already happened (bottle/nursing amounts). Completed event; "start/stop a feeding TIMER" is timer-start/stop.
- log-sleep: recording a sleep/nap that already happened. Completed; a sleep TIMER is a timer option.
- log-pumping: recording a completed pumping session (amount, side). Pumping only, not a feeding, not a timer.
- log-tummy-time: recording a completed tummy-time session. Completed; "start tummy time timer" is timer-start.
- timer-start: starting a live timer NOW (start/begin a feeding/sleep/tummy-time/pumping timer).
- timer-stop: stopping/ending a running timer (stop/end/finish).
- other: baby-adjacent but no action matches (questions, fragments, medicine, weight, mood).

### N2 home-intent -- instructions: which house-control action (lights / a named lock / whole-house arm); else other.
- light-set: turning a light/lights on or off (light/lights/lamp). Never a door/lock/alarm.
- lock-set: locking/unlocking ONE named door/lock. A specific entity is named; "lock the house" (no door) is arm-house.
- arm-house: securing the WHOLE house ("lock the house", "arm the alarm/security system", "set the alarm").
- other: home-adjacent, none match (thermostat, TV, garage, questions).

## 5. Regex extractors (arg names verified against a published babybuddy swamp behavior)

Baby Buddy methods are hyphenated; args camelCase; body uses snake_case internally.

- diaper (log-diaper): wet `(wet|peed?|urine)`->wet:bool ; solid `(solid|dirty|poop(y)?|bm|bowel movement)`->solid:bool ; color `(black|brown|green|yellow)`->color (omit if absent) ; amount `\d+(\.\d+)?`->amount. NOTE: Baby Buddy defaults wet=TRUE, solid=false -> OPEN: send only-what-heard (inherit wet=true) vs explicit wet=false when unspoken (decision D-wet).
- feeding (log-feeding): method enum = left breast|right breast|both breasts|bottle|parent fed|self fed (default per config = bottle) ; type enum = breast milk|formula|fortified breast milk|solid food (default breast milk) ; amount + amountUnit (default ml).
- timer (start-timer / stop-timer): spoken type -> capitalized Baby Buddy name: feed(ing)|nursing->Feeding ; tummy ?time->Tummy Time ; sleep|nap->Sleep ; pump(ing)->Pumping. stop dispatcher stops the most-recent ACTIVE timer of that type via list-timers.
- light (light-set): state -- test `(off|out)` BEFORE `on` (ordering trap) -> on/off ; entity room->entity_id user map (placeholders).
- lock (lock-set): state -- test `unlock(ed)?` BEFORE `lock` ("unlock" contains "lock") -> lock/unlock ; entity door->entity_id user map. If no specific door matched, do not guess (N2 should have routed "lock the house" to arm-house).

Ordering traps (off-before-on, unlock-before-lock) are LOAD-BEARING -- encode as ordered match lists.

## 6. Eval set (phrasings, incl. ASR-noise rows)

Harvested/generated per leaf; feeds the held-out accuracy measurement. Representative
ASR-noise rows worth keeping in any eval set: "diaper->tiger", "pumping->pumpkin",
"nap->snap", "tummy time->timmy/town", "door->store", "off->of", "lights->lice",
"house->hows". Real out-of-scope dev dictations (must route to dev-task), generalized:
"file a pull request for the login timeout banner"; "update mirror 30 to specify the
machine authentication authorization story".

## 7. Open decisions

- RESOLVED 2026-11-12 D3-sink-split: SPLIT. Every fire -> router capture record + ntfy;
  dev-task ALSO -> SP Inbox task (the real triage surface).
- RESOLVED 2026-11-12 ntfy channel: pick a dedicated topic name (see sink block for auth/provisioning).
- OPEN D-wet: diaper unspoken-slot semantics (inherit Baby Buddy wet=true vs explicit false).
  Build-time; exemplars always say "wet" so not yet biting.
- OPEN gesture bindings: double-tap -> stop+start-sleep is an EXEMPLAR only. Hardware facts
  now in (sec 8): only 5 fixed gestures, misleading trigger names, and "knocking"/QMK-layers
  must be a ROUTER-SIDE state machine over the delivery stream (the ring holds no layer state).
  A later increment, not core-build scope.

## 8. Ring gesture facts (RESOLVED 2026-11-12, from coredevices/mobileapp source)

The INDEX_WEBHOOK_API.md doc is STALE -- trust the code. Ground truth:

- CLOSED SET of 5 gestures; the ring fires NO webhook for any other sequence:
  | RingGesture | sequence     | kind      | trigger string      | clicks |
  | Click       | [Short]      | Music     | click               | 1 |
  | DoubleClick | [Short,Short]| Music     | double-click        | 2 |
  | TripleClick | [S,S,S]      | Music     | triple-click        | 3 |
  | Hold        | [Long]       | Recording | single-click-hold   | 1 |
  | ClickHold   | [Short,Long] | Recording | double-click-hold   | 2 |
  Plus test-event (Send-test-event button).
- LOUD naming gotcha: trigger strings LIE. `single-click-hold` = a PLAIN LONG HOLD
  (no click). `double-click-hold` = one short click THEN hold. The "single/double"
  counts total presses (a hold = one press), NOT clicks. (routing.ts must map the 5
  real trigger strings; voice path today uses single-click-hold = plain hold.)
- One-gesture-per-DELIVERY (ring side) but WE combine them (router side). The ring/app will
  only ever hand us one of the 5 fixed gestures per POST, and holds NO cross-gesture state.
  But everything after the webhook is OURS: the router receives a time-ordered stream of
  single-gesture deliveries, each stamped pressedAt/recordedAt (epoch ms). So WE define our
  OWN debounce window + accumulator that coalesces that stream into higher-order sequences /
  combos, and a layer/mode state machine for port-knock / QMK-style layers. This is a
  capability we build, not a limitation. Design wrinkle to solve: window CLOSE semantics --
  webhook deliveries are discrete events, so a timed window needs either lazy resolution on
  the next delivery (compare pressedAt deltas) or a scheduled sweep to flush; prefix-terminated
  combos (e.g. always ending in a Hold) resolve cleanly without a timeout. Seam: a short-lived
  swamp-data "pending gesture buffer" + "active layer" record, keyed by time. Likely a
  follow-on increment after the classifier, but the router must be designed to accommodate it.
- Timing/debounce constants (short-vs-long threshold, multi-click window, max recording
  length) are FIRMWARE/external (coredevices.haversine binary dep) -- NOT in source, NOT
  user-settable. No timing knobs exposed at all.
- Per-gesture config IS rich: each gesture independently routable; per-gesture webhook with
  own url/headers(for auth)/signRequests+secret/payloadMode(RecordingOnly|TranscriptionOnly|
  Both for recording gestures)/clickPayload(free JSON for click gestures). A recording gesture
  can BOTH drive an agent AND fire its webhook. Alt binding path: AgentCommand destination runs
  a stored free-text command "as if spoken" (goes through the ring agent, not our webhook).
- Delivery-id idempotency subtlety: RECORDING deliveries reuse a stable X-Index-Delivery
  (keyed on recordingId -> retries dedupe). BUTTON/test events get a FRESH random UUID per
  event. Our dedup discipline already keys on X-Index-Delivery; fine for voice, confirm for
  click events.

Still open, non-blocking:
- von hosting on a durable always-on host (CPU/RAM for the container) if it leaves a
  workstation-class box.

## 9. Code-review follow-up (resolved 2026-12-29)

Sec 3's `other: sink` per-node knob (CASCADE config example, sec 2-4 YAML) was
built but never consulted -- `walkCascade` always hardcodes the `other` choice
to the sink regardless of any configured value (CR-2). Since sec 7's D3 decision
already locked "other always -> sink" as the real design (not per-node
configurable), the dead field was REMOVED from the type, schema and config
(`VonChoiceNode.other`) rather than wired up -- there was never a second value
for it to carry. Also fixed: an option's `edge` pointing at a node absent from
the cascade's `nodes` map silently fell through to leaf-resolution instead of
failing loud (CR-1); it now sinks with an explicit "cascade misconfigured"
reason, same as a bad `root`.

## 9b. Build-time verification flags

- start-timer type arg name = `name` -- VERIFIED (routing.ts, reviewer-confirmed).
- feeding method/type/amountUnit arg names -- VERIFIED against a published babybuddy swamp behavior.
- diaper wet/solid/color -- VERIFIED against the same.
- von dispatch idempotency: model.method() in a guard re-evaluates on resume/retry ->
  check committed marker BEFORE invoking (carry the existing index01 guard discipline).

## 10. Resolved architecture (post plan-review cycle 1, 2026-11-12)

Plan-review found 3 HIGH; resolved by these decisions (all verified against source):

- von integration -- OWN MIT CLIENT, in-process, backend-agnostic. NOT a third-party
  AGPL-licensed client: vendoring would force this extension to AGPL and break the
  publish-later path. AND verified a behavior CANNOT invoke another behavior from
  execute() (MethodContext = globalArgs/logger/writeResource only; model.method() is
  workflow-guard-only). So resolve() walks the config cascade IN-PROCESS, calling a
  small OWN `systemone.ts` (MIT) that POSTs the PUBLIC /v1/systemone protocol (an HTTP
  contract, not copyrightable). Config `classifier` block {baseUrl default local von,
  model, timeoutMs, maxRetries}; point it at local von, a hosted provider, or any
  /v1/systemone endpoint. No third-party dependency, no license conflict.
- Idempotency -- PER-EFFECT markers: committed:dispatch:<id> / committed:ntfy:<id> /
  committed:sp:<id>, each gating its own workflow step. NOT one shared marker (would skip/
  lose the other effects, or re-fire all on resume).
- von-down fallback -- a von connection failure in resolve() emits a sink/'none'
  descriptor (ntfy still fires a "could not classify" note), never a silent throw/fail
  (ring has no screen).
- home = classify-only THIS build -- no Home Assistant behavior exists; home leaves route
  to sink/ntfy, not a real HA dispatch. HA dispatch is future/out-of-scope.
- version bump -- all relevant files: manifest.yaml, the consuming instance config
  (typeVersion), voice_router.ts (model.version).
- retire intent_test.ts + stale routing assertions when intent.ts loses its
  routing role; its extractor regex moves to extractors_test.ts.
