# @kneel/beeper

Integrate the [Beeper Desktop](https://www.beeper.com/) local API with swamp.
Beeper Desktop is a unified chat client that bridges WhatsApp, Signal, Telegram,
Discord, Slack, Instagram, Messenger, iMessage, and more. Its local HTTP API
(default `http://127.0.0.1:23373`) exposes those networks over a single token,
so swamp workflows can monitor, search, triage, react, organize (labels,
pin/archive/low-priority), and deliver alerts across networks that have no
public API of their own.

This extension is a fork of [@gklijs/beeper](https://github.com/gklijs/beeper-swamp)
with label (Matrix space) management and chat organization-flag writes ported
in on top -- the one area the local Beeper API can't reach on its own, so those
writes go direct to the Matrix homeserver instead. See [License](#license).

## Installation

```sh
swamp extension install @kneel/beeper
```

## Configure

Create a behavior instance with an access token from Beeper Desktop (**Settings
-> Developers -> Access token**). The token is marked sensitive, so store the
value in a vault and reference it:

```sh
swamp vault put default BEEPER_ACCESS_TOKEN
```

```yaml
# models/@kneel/beeper.yaml
type: "@kneel/beeper"
name: beeper
globalArguments:
  baseUrl: http://127.0.0.1:23373
  accessToken: ${{ vault.get(default, BEEPER_ACCESS_TOKEN) }}
  defaultChatID: "!room:example.com"
  # Only needed for label rename/membership writes (updateLabel,
  # addChatToLabel, removeChatFromLabel) -- see "Labels" below.
  homeserverURL: https://matrix.beeper.com
  matrixToken: ${{ vault.get(default, BEEPER_MATRIX_TOKEN) }}
```

Verify connectivity and account bridge status:

```sh
swamp behavior run beeper health
```

## Usage

Send an alert from a workflow step (`chatID` falls back to
`globalArguments.defaultChatID` when omitted):

```yaml
# workflows/alert.yaml
steps:
  - name: notify
    type: model_method
    model: beeper
    method: sendMessage
    arguments:
      text: "Integration health check failed"
```

Common CLI operations:

```sh
# Discover unread primary chats or search across networks
swamp behavior run beeper searchChats --inbox primary --unreadOnly true
swamp behavior run beeper searchMessages --query 'incident' --chatType group

# Inspect a chat, read messages, and acknowledge with a reaction
swamp behavior run beeper getChat --chatID '!room:example.com'
swamp behavior run beeper listMessages --chatID '!room:example.com'
swamp behavior run beeper addReaction --messageID 'msg-42' --reactionKey '✅'

# Broadcast and flush transient failures stored in the persistent outbox
swamp behavior run beeper broadcast --chatIDs '["!a:example.com","!b:example.com"]' --text 'deploy done'
swamp behavior run beeper flushQueue

# Organize: pin/archive/low-priority flags, and labels (Matrix spaces)
swamp behavior run beeper setChatFlags --chatID '!room:example.com' --isPinned true
swamp behavior run beeper createLabel --name Work
swamp behavior run beeper addChatToLabel --spaceId '!label:example.com' --chatID '!room:example.com'
```

## Methods

| Method | Kind | Endpoint | Summary |
| --- | --- | --- | --- |
| `health` | `read` | `GET /v1/accounts` | Probe reachability, latency, and connected bridge counts. |
| `listChats` | `list` | `GET /v1/chats` | Page through recent chats across all accounts (forward or backward). |
| `searchChats` | `list` | `GET /v1/chats/search` | Search chats by query, inbox bucket, type, muted/unread state, label, or activity range. |
| `getChat` | `read` | `GET /v1/chats/{chatID}` | Fetch full chat metadata, reminder state, and participants. |
| `listMessages` | `list` | `GET /v1/chats/{chatID}/messages` | Read paginated message history from one chat. |
| `searchMessages` | `list` | `GET /v1/messages/search` | Literal word search across chats with chat, account, `chatType`, sender, and date filters. |
| `sendMessage` | `action` | `POST /v1/chats/{chatID}/messages` | Send a text message, optionally as a reply. |
| `editMessage` | `action` | `PUT /v1/chats/{chatID}/messages/{messageID}` | Edit the text of an existing message. |
| `deleteMessage` | `delete` | `DELETE /v1/chats/{chatID}/messages/{messageID}` | Delete a message by final ID (idempotent on 404). |
| `addReaction` | `action` | `POST /v1/chats/{chatID}/messages/{messageID}/reactions` | Add an emoji or shortcode reaction to a message. |
| `markChatRead` | `action` | `POST /v1/chats/{chatID}/read` | Mark a chat as read, optionally through a specific message ID. |
| `archiveChat` | `action` | `POST /v1/chats/{chatID}/archive` | Archive (`archived: true`) or unarchive (`archived: false`) a chat. |
| `setReminder` | `action` | `POST /v1/chats/{chatID}/reminders` | Set an ISO-8601 reminder on a chat. |
| `clearReminder` | `delete` | `DELETE /v1/chats/{chatID}/reminders` | Clear an active chat reminder (idempotent on 404). |
| `broadcast` | `action` | `POST /v1/chats/{chatID}/messages` | Send the same text to up to 50 chats; transient failures append to `outbox`. |
| `queueMessage` | `action` | local resource | Append a message to the persistent `outbox` resource for later delivery. |
| `flushQueue` | `action` | `POST /v1/chats/{chatID}/messages` | Deliver queued `outbox` entries (reads stored `outbox` when `pending` is omitted). |
| `checkToken` | `read` | `POST /oauth/introspect` | Introspect the access token and report its status and expiry. |
| `setChatFlags` | `action` | mixed, see below | Archive, pin, low-priority (independent -- both may be set together), title, description. |
| `createLabel` | `action` | `POST /_matrix/client/v3/createRoom` | Create a label (a Matrix space flagged `com.beeper.label`). Idempotent on an existing name. |
| `updateLabel` | `action` | homeserver-direct state PUT | Rename and/or re-icon/re-color a label. Needs `matrixToken`. |
| `deleteLabel` | `delete` | `POST .../leave` | Delete a label by leaving its space. Idempotent on 403/404. |
| `addChatToLabel` | `action` | homeserver-direct state PUT | Add a chat to a label (`m.space.child`). Needs `matrixToken`. |
| `removeChatFromLabel` | `delete` | homeserver-direct state PUT | Remove a chat from a label (tombstone `m.space.child`). Needs `matrixToken`. |
| `syncLabels` | `action` | local read + homeserver-direct reads | Refresh the `labels` resource from known/seeded label-space IDs. |
| `scanTags` | `action` | `GET .../account_data/m.tag` | Scan synced chats for Matrix room tags (labels/favourites). |

## Labels

Beeper labels are Matrix spaces (`creation_content.{"com.beeper.label": true}`);
label membership is an `m.space.child` **state event** on the space, and label
name/icon/color are `m.room.name` / `com.beeper.label.icon` /
`com.beeper.label.color` state events. The Beeper Desktop local API exposes
room-state **reads** but no room-state **writes** -- `createLabel` and
`deleteLabel` work through the local API (create/leave a room), but
`updateLabel`, `addChatToLabel`, and `removeChatFromLabel` write Matrix state
directly to the homeserver instead, which needs `matrixToken` (a Matrix access
token, separate from the Beeper Desktop `accessToken`). The Beeper Desktop app
itself performs these the same way, internally. The local API can't enumerate
label spaces either, so `syncLabels` needs its space IDs seeded at least once
(`--spaceIDs '["!label:example.com"]'`); later calls merge new IDs with
previously synced ones.

**Hand-verify before relying on `addChatToLabel`/`removeChatFromLabel` for
real chat organization.** Both are tested against mocked responses only (the
real Matrix state-event shape/encoding is the implementer's own understanding
of the contract); run each once against a disposable test space/room before
trusting them against real labels.

## Known Beeper API issues

Two issues observed against Client API `v5.0.0`, carried forward from manual
testing (room/chat IDs redacted to placeholders):

1. **`PATCH /v1/chats/{chatID}` silently ignores the boolean organization
   flags it advertises.** It accepts `isArchived` and `isPinned` in its
   documented request schema, responds `200 OK`, and returns the chat object
   with the field **unchanged** -- the mutation is never applied and nothing
   signals that it was ignored. Both flags have a working path elsewhere
   (`POST /v1/chats/{id}/archive`, and the `m.tag` account_data endpoint for
   pin/low-priority), which is why `setChatFlags` and `archiveChat` use those
   dedicated paths instead of `PATCH` for them. `setChatFlags` still uses
   `PATCH` for `title`/`description`, since those two flags were not found to
   have the same bug (not exhaustively tested either -- treat as best-effort).
2. **No way to write Matrix room state through the local API** -- see
   [Labels](#labels) above. Writing the same state events directly to the
   homeserver is a confirmed working workaround.

## Workflows

`workflows/workflow-poll-alerts.yaml` (`@gklijs/beeper-poll-alerts`) runs
`listMessages` and `searchMessages` in parallel, forwards a summary via
`sendMessage`, and drains any earlier transient failures from the stored
`outbox` with `flushQueue`.

## How it works

The extension issues authenticated `Bearer` requests to the Beeper Desktop API
with a 15-second timeout wired to the swamp execution signal, storing results in
non-colliding typed swamp resources (`health`, `chats`, `chats-search`,
`chat-detail-<slug>`, `chat-<slug>`, `msg-<id>`, `msg-update-<id>`,
`reaction-<id>`, `chat-action-<action>-<slug>`, `token`, `search`, `broadcast`,
`outbox`, `labels`, `tags`, and `writeResult`).

- Paginated routes (`listChats`, `searchChats`, `listMessages`,
  `searchMessages`) preserve both `"before"` and `"after"` cursor directions up
  to a configurable cap and set `truncated` when capped.
- Throttled read requests (`429`) retry automatically honoring `Retry-After`.
- `queueMessage`, `broadcast` (`queueOnFailure: true`), and `flushQueue` share a
  persistent `outbox` resource via `readResource("outbox")` so queued retries
  accumulate safely instead of overwriting prior failures.
- `createLabel`, `deleteLabel`, `setChatFlags`, `archiveChat`, and
  `markChatRead` are gated by the `api-reachable` check (probes the local
  Beeper API and token before mutating); `updateLabel`, `addChatToLabel`, and
  `removeChatFromLabel` are gated by `homeserver-reachable` (probes the
  Matrix homeserver and `matrixToken`).

Requirements and caveats:

- Beeper Desktop must be running on the same host as the token, and the API is
  bound to loopback only. Under WSL2 the Windows loopback is not reachable from
  Linux; either enable
  [mirrored networking](https://learn.microsoft.com/windows/wsl/networking#mirrored-mode-networking)
  or point `baseUrl` at a Windows port proxy.
- Beeper's API is intended for personal automation. Do not use it for bulk or
  unsolicited messaging.
- The API is local-only; there is no cloud endpoint. `matrixToken` is the one
  exception -- it talks directly to `homeserverURL` for the label writes the
  local API can't do.

## License

MIT -- see [LICENSE.md](LICENSE.md). This extension is a fork of
[@gklijs/beeper](https://github.com/gklijs/beeper-swamp); its original
copyright notice is retained alongside this fork's.
