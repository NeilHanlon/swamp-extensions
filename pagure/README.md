# `@kneel/pagure`

A swamp-native client for the [Pagure](https://pagure.io/pagure) forge JSON
API as deployed at Fedora dist-git (`src.fedoraproject.org`) and `pagure.io`.
One model instance is bound to each Pagure host "scope" (its `baseUrl`).

Two methods, two very different postures:

- `pull_request` - an **anonymous, read-only** lookup. No credential, no
  session, no query string; one idempotent GET.
- `create_issue` - the **only write**: opens a ticket via an authenticated
  POST. It requires a per-instance API token (supplied from a vault, see
  below) and is gated behind `dryRun`, which defaults to `true` - by default
  it plans the request and never calls the API.

A read-only instance simply omits the token and has no write capability at
all.

See [`design/pagure-native-client.md`](design/pagure-native-client.md) for the
source-of-truth design (including the dated addendum covering the
`create_issue` scope extension).

## Permissions

`--allow-net` only (plain Deno `fetch` over HTTPS) - no `--allow-run`, no
`--allow-read` of secrets, no `--allow-env`. The write's token arrives as an
already-resolved global argument (not read from env or disk), is only ever
placed in the `Authorization` header, and is never logged nor included in any
request URL or error message.

## Instance (`globalArguments`)

- `baseUrl` (required) - the Pagure host, e.g. `https://src.fedoraproject.org`.
  A trailing slash is tolerated (normalized).
- `namespace` (optional, default `rpms`) - the project namespace used when a
  method omits its own `namespace`. Fedora dist-git packages live under `rpms`.
- `userAgent` (optional) - the `User-Agent` sent on every request; defaults to
  `@kneel/pagure/<version>`.
- `token` (optional, **sensitive**) - a Pagure API key with the "Create a new
  ticket" ACL, used only by `create_issue`. Store it in a vault and reference
  it by expression; never pass a literal. Omit entirely for a read-only
  instance.

### Wiring the token from a vault

The token reaches the instance through a swamp vault, end to end:

```bash
# One-time: create a vault (any vault type works) and store the key.
# `swamp vault put` prompts for the value - it never goes on the command line.
swamp vault create local_encryption myvault
swamp vault put myvault PAGURE_TOKEN

# Reference it by expression when creating the instance:
swamp model create @kneel/pagure pagure-io \
  --global-arg baseUrl=https://pagure.io \
  --global-arg 'token=${{ vault.get("myvault", "PAGURE_TOKEN") }}'
```

A read-only instance needs none of this:

```bash
swamp model create @kneel/pagure fedora-dist-git \
  --global-arg baseUrl=https://src.fedoraproject.org
```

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

## Method `create_issue`

Opens ONE Pagure issue - the client's only write.

Arguments: `repo` (required), `title` (required), `content` (required, the
issue body as markdown), `namespace` (optional, defaults to the instance; pass
an empty string for a top-level project such as `fedora-infrastructure`),
`private` (boolean, default `false`), `dryRun` (boolean, **default `true`**).

- `dryRun: true` (the default) performs **no API call**: it snapshots a
  `would-create` plan of the request, so workflows can stage and review a
  ticket before anything leaves the machine.
- `dryRun: false` performs the authenticated POST and snapshots the `created`
  outcome (ticket id, URL, status). It faults if the instance has no `token`.

The one network effect (only on `dryRun: false`):

```
POST {baseUrl}/api/0/{namespace?}/{repo}/new_issue
Authorization: token <API_KEY>
Content-Type: application/x-www-form-urlencoded
```

Errors are fail-loud with the HTTP status and the (secret-free) request URL:
Pagure returns 401 for a missing/insufficient-ACL token and 404 `ENOPROJECT`
for a bad repo coordinate. The token never appears in any error message.

## Resource instance names

Snapshots store one instance per entity, so looking up different PRs (or
creating different tickets) never overwrites earlier data:

- `pull-request` snapshots: `pr-<namespace>-<repo>-<id>`
  (e.g. `pr-rpms-ceph-27`), including `found: false` snapshots.
- created issues: `issue-[<namespace>-]<repo>-<id>`
  (e.g. `issue-fedora-infrastructure-42`).
- dryRun plans (no ticket id yet): `issue-plan-[<namespace>-]<repo>` - the
  latest staged plan for that project.

Name segments are sanitized to ASCII letters, digits, `.`, `_`, `-`.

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
filesystem, or subprocess. The write path is covered by the same injected
seam, including assertions that the token never leaks into a URL or error.

## License

MIT - see [LICENSE.md](LICENSE.md).
