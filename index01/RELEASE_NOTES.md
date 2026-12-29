## 2026.11.12.1

**New:** Initial publish of `@kneel/index01` (voice-intent router behavior) and
its companion webhook `@kneel/index01-webhook`.

Route Pebble **Index 01** smart-ring voice events into swamp: a signed webhook
verifies and normalizes the event, the `voice_router` behavior classifies the
utterance with a small cascade of `von` forced-choice decision-model nodes,
extracts closed-enum slots with regex, and resolves a dispatch descriptor. A
companion `index01-route` workflow performs the idempotent dispatch (per-effect
commit markers). Baby Buddy (`@kneel/babybuddy`) is the first dispatch target;
sp / nextcloud / ntfy are added as new routing-table entries.

**Security:** constant-time HMAC-SHA256 webhook verification with a 5-minute
replay window; the signing key is wired to a vault; the classifier client is our
own MIT `/v1/systemone` implementation (backend-agnostic).
