## 2026.11.06.1

**New:** Initial publish of `@kneel/pagure`.

A swamp-native Pagure forge client. One model instance is bound to each Pagure
host scope (`baseUrl`, e.g. `https://src.fedoraproject.org`, `https://pagure.io`).

- `pull_request`: one anonymous, idempotent GET returning a typed pull-request
  snapshot. `merged` derives from `status == "Merged"` ONLY, never from the
  advisory `cached_merge_status`/`mergeable` preview. A 404 `ENOREQ` snapshots
  `found: false` under `strict: false`, or throws under `strict: true`.
- `create_issue`: opens a ticket via an authenticated POST using a per-instance
  Pagure API token (ACL "Create a new ticket"), gated behind `dryRun` (default
  true). Read-only instances omit the token.

**Security:** `--allow-net` only. The read GET is anonymous. The write's token
arrives as an already-resolved global argument (not read from env or disk), is
the only value placed in the `Authorization: token <API_KEY>` header, and is
never logged nor included in any request URL or error message.
