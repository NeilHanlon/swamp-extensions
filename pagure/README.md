# `@kneel/pagure`

A swamp-native, **READ-ONLY**, **anonymous** client for the
[Pagure](https://pagure.io/pagure) forge JSON API as deployed at Fedora
dist-git (`src.fedoraproject.org`). One model instance is bound to each Pagure
host "scope" (its `baseUrl`). It speaks Pagure's public JSON API anonymously:
no credential, no session, no write method, ever.

See [`design/pagure-native-client.md`](design/pagure-native-client.md) for the
source-of-truth design.

## Scope

Read-only. This client NEVER opens, merges, comments on, or closes a PR; it
never writes to a repo. It needs `--allow-net` only (plain Deno `fetch` over
HTTPS) - no `--allow-run`, no `--allow-read` of secrets, no `--allow-env`. No
field is sensitive and nothing is vault-backed.

## Instance (`globalArguments`)

- `baseUrl` (required) - the Pagure host, e.g. `https://src.fedoraproject.org`.
  A trailing slash is tolerated (normalized).
- `namespace` (optional, default `rpms`) - the project namespace used when a
  method omits its own `namespace`. Fedora dist-git packages live under `rpms`.
- `userAgent` (optional) - the `User-Agent` sent on every request; defaults to
  `@kneel/pagure/<version>`.

## Method `pull_request`

Looks up ONE pull-request and returns a typed snapshot.

Arguments: `namespace` (optional, defaults to the instance), `repo` (required),
`id` (integer, >= 1, required), `strict` (boolean, default `false`).

The one network effect is a single anonymous, idempotent GET:

```
GET {baseUrl}/api/0/{namespace}/{repo}/pull-request/{id}
Accept: application/json
User-Agent: <userAgent>
```

No auth header, no query string.

### Response handling

- **200** -> a `pull-request` snapshot with `found: true`.
- **404** with body `{error_code: "ENOREQ"}` (Pagure's "Pull-Request not
  found"): `strict: false` snapshots `found: false` (carrying the requested
  `namespace`/`repo`/`id`) so a workflow can gate on `found`/`merged` without
  the step faulting; `strict: true` throws.
- Any other non-2xx, a network error, or a 200 with a non-JSON body throws,
  with the HTTP status and the request URL in the message (both public).

### Snapshot fields

`found`, `namespace`, `repo`, `id` are always present. On `found: true`:
`status` (`Open`/`Merged`/`Closed`), `merged`, `title`, `closedBy`, `closedAt`,
`branchTo`, `branchFrom`, `uid`, `dateCreated`, `lastUpdated`, `fullUrl`,
`mergeable`.

## The `merged` vs `mergeable` trap

`merged` is `status == "Merged"` and **nothing else**. Pagure returns two
fields that are easy to conflate:

- `status` (`Open`/`Merged`/`Closed`) - the PR lifecycle state; the
  authoritative merge signal.
- `cached_merge_status` (`unknown`/`MERGE`/`CONFLICTS`/`NO_CHANGE`) - a cached
  *mergeability preview* (can it merge cleanly), **not** whether it merged.
  This client surfaces it only as the advisory `mergeable` field.

Real counterexample: `rpms/buildbox/pull-request/27` is `status: "Open"` with
`cached_merge_status: "MERGE"` - mergeable but NOT merged. Deriving `merged`
from `cached_merge_status` would wrongly green-light an unmerged PR. `merged`
reads `status` only.

## Tests

```bash
deno test pagure_test.ts
```

Fully offline - the network seam is an injected `fetch`; no network,
filesystem, or subprocess.

## License

MIT - see [LICENSE.md](LICENSE.md).
