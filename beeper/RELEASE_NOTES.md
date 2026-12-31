## 2026.12.30.1

**New:** Initial publish of `@kneel/beeper`.

Integrate the Beeper Desktop local API with swamp: probe account health, list
and search chats, inspect chat details, read/search/send/edit/delete
messages, react, triage chats (mark read, archive, reminders), broadcast with
a persistent retry outbox, and introspect tokens -- forked from
[@gklijs/beeper](https://github.com/gklijs/beeper-swamp), with label
(Matrix space) management and chat organization-flag writes added on top:
`createLabel`, `updateLabel`, `deleteLabel`, `addChatToLabel`,
`removeChatFromLabel`, `syncLabels`, `scanTags`, and `setChatFlags`
(archive/pin/low-priority/title/description). Label rename and membership
writes go direct to the Matrix homeserver (`matrixToken`), since the local
Beeper API only exposes room state as read-only.

**Security:** authenticated Bearer requests with a 15-second timeout, 429
retry honoring `Retry-After`, and `api-reachable`/`homeserver-reachable`
pre-flight checks gating every mutating method.
