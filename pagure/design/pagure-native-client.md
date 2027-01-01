# @kneel/pagure - a swamp-native Pagure read client (design)

Source of truth for what each `pagure-ext-factory` work item builds. No invented
scope: an item builds exactly the section named here.

## 1. Purpose and scope

A swamp-native, READ-ONLY client for the Pagure forge HTTP API as deployed at
Fedora dist-git (`src.fedoraproject.org`). It speaks Pagure's public JSON API
anonymously - no credential, no session, no writes, ever.

First need (why this exists now): the grpc-1.75.1 rebase fan-out
(`fedora-grpc-rebase-deps-fanout`) must know, authoritatively and BEFORE it
submits anything to koji, whether a package's rebuild PR has actually merged.
Neil's hard rule: NO failing koji tasks - the cascade may only submit a build it
knows will succeed. The uniform pre-submit merge signal that also covers the
`%autorelease` empty-commit case (buildbox) is the Pagure PR `status` field. No
first-class Pagure primitive exists in swamp today, so we build one.

Scope boundary: read-only. This client NEVER opens, merges, comments on, or
closes a PR; it never writes to a repo. Writes (if ever wanted) are a separate,
later design with its own auth story.

## 2. Model shape

- Type `@kneel/pagure`. One instance per Pagure host "scope", mirroring how
  `@kneel/koji` is one instance per Koji profile. The instance carries the host
  coordinates and defaults; a method call carries the per-request coordinates.
- `globalArguments`:
  - `baseUrl` (required) - e.g. `https://src.fedoraproject.org`. Trailing slash
    tolerated (normalized).
  - `namespace` (optional, default `rpms`) - the Pagure project namespace used
    when a method omits its own `namespace`.
  - `userAgent` (optional) - sent as `User-Agent`; defaults to a
    `@kneel/pagure/<version>` string.
- Structural template: `@kneel/koji` / `@kneel/fasjson`. A single injected
  `fetch` seam (`_fetch?: FetchLike`) so every method is unit-tested offline;
  versioned snapshot resources; a per-method injected-fetch `_test.ts`. There is
  NO session layer and NO credential wiring - these reads are anonymous.
- Runtime permissions: `--allow-net` only (plain Deno `fetch` over HTTPS). No
  `--allow-run`, no `--allow-read` of secrets. `--allow-env` only if a leading
  `~/` ever needs `$HOME` expansion (not expected for a URL-only client).

## 3. Work items (phase-ordered, driver-enforced)

1. `pr-status` - `pull_request(namespace, repo, id)` -> one typed PR snapshot.
   THE primitive the fan-out gate needs. (This build.)

Follow-on (not this build; separate items):
- `list-prs` - `list_pull_requests(namespace, repo, status?)` for bulk status
  sweeps (one call per repo instead of one per PR).
- caching / conditional requests; other Pagure instances (CentOS/other forges)
  via additional named instances (no code change expected - just another
  `baseUrl`).

## 4. Interface contract - work item `pr-status`

### Method `pull_request`

Arguments:
- `namespace` (string, optional) - defaults to the instance `namespace`.
- `repo` (string, required) - the Pagure project name, e.g. `ceph`.
- `id` (integer, required, >= 1) - the pull-request number.
- `strict` (boolean, optional, default `false`) - see 404 handling below.

HTTP request (the only network effect):
`GET {baseUrl}/api/0/{namespace}/{repo}/pull-request/{id}`
Headers: `Accept: application/json`, `User-Agent: <userAgent>`. No auth header.
No query string. Idempotent, safe, read-only.

### Response handling

- **200** -> parse JSON, emit a `pull-request` snapshot (section 5) with
  `found: true`.
- **404** with body `{error_code: "ENOREQ", ...}` (Pagure's "Pull-Request not
  found") ->
  - `strict: false` (default): emit a `pull-request` snapshot with
    `found: false` and the request coordinates, so a workflow can gate on
    `found`/`merged` without the step faulting. Mirrors `@kneel/koji`'s
    `get_tag strict:false -> found:false`.
  - `strict: true`: throw.
- **Any other non-2xx**, a network error, or a 200 whose body is not valid JSON
  -> throw, with the HTTP status and the request URL in the message. The URL
  carries only public repo/PR coordinates (no secret).

### THE correctness trap (freeze this for review + tests)

`merged` MUST derive from `status == "Merged"` ONLY.

Pagure returns TWO distinct fields that are easy to conflate:
- `status`: `"Open" | "Merged" | "Closed"` - the PR's lifecycle state. This is
  the authoritative merge signal.
- `cached_merge_status`: `"unknown" | "MERGE" | "CONFLICTS" | "NO_CHANGE"` -
  Pagure's cached *mergeability preview* (can it merge cleanly), NOT whether it
  merged. Observed real case: `buildbox#27` is `status:"Open"` with
  `cached_merge_status:"MERGE"` - mergeable but NOT merged. Deriving `merged`
  from `cached_merge_status` would wrongly green-light an unmerged PR and send a
  doomed build to koji - the exact failure Neil's rule forbids. `merged` is
  `status == "Merged"`, full stop. `cached_merge_status` is surfaced as an
  advisory field named `mergeable`, explicitly documented as not-the-signal.

## 5. Return / resource schema

Resource `pull-request` (lifetime infinite, GC ~20). Snapshot fields:

- `found` (bool) - true for 200, false for a non-strict 404.
- `namespace`, `repo`, `id` - the request coordinates (always present, so a
  `found:false` snapshot still identifies what was asked).
- On `found: true`:
  - `status` (enum: Open | Merged | Closed)
  - `merged` (bool) - `status == "Merged"` (see the trap above)
  - `title` (string)
  - `closedBy` (string|null) - `.closed_by.name` (the FAS login that merged or
    closed it), null while Open
  - `closedAt` (string|null) - `.closed_at` epoch seconds as returned, null
    while Open
  - `branchTo` (string) - `.branch` (the target branch, e.g. `rawhide`)
  - `branchFrom` (string) - `.branch_from`
  - `uid` (string) - Pagure's PR uid
  - `dateCreated` (string|null) - `.date_created`
  - `lastUpdated` (string|null) - `.last_updated`
  - `fullUrl` (string|null) - `.full_url` (human PR URL)
  - `mergeable` (string|null) - raw `.cached_merge_status`, advisory ONLY

Unmapped Pagure fields (comments, project, user, tags, commit_start/stop,
remote_git, assignee, threshold_reached, ...) are intentionally dropped: this
primitive answers "is it merged, and by whom," not "render the whole PR."

## 6. Test plan - work item `pr-status`

Offline, injected-fetch `_test.ts` (no network at test time). Fixtures are
captured real responses (public Fedora PR JSON):

1. **merged** (fixture from `rpms/ceph/pull-request/27`): `status:"Merged"` ->
   `merged:true`, `closedBy:"kkeithle"`, `branchFrom:"grpc-1.75.1-rebuild"`.
2. **open-but-mergeable** (fixture from `rpms/buildbox/pull-request/27`):
   `status:"Open"`, `cached_merge_status:"MERGE"` -> `merged:FALSE`,
   `mergeable:"MERGE"`, `closedBy:null`. This is THE trap test - mergeable must
   not read as merged.
3. **404 ENOREQ**: `strict:false` -> `found:false` snapshot; `strict:true` ->
   throws.
4. **malformed/500**: a 200 with non-JSON body, and a 500 -> both throw with
   status + URL.
5. **URL construction**: namespace defaulting from the instance, explicit
   namespace override, and `baseUrl` trailing-slash normalization all produce
   the correct `GET .../api/0/{ns}/{repo}/pull-request/{id}`.

Live proof (live-verify stage - READ-ONLY, inherently safe): one real
`GET https://src.fedoraproject.org/api/0/rpms/ceph/pull-request/27` through the
instance, asserting `status:"Merged"`, `merged:true`. Because the ENTIRE
extension is read-only, live-verify never performs a write and needs no
write-signoff gate - only the standard verified signoff.

## 7. Security and hygiene

- No credentials, no session, no secrets - anonymous public reads. No field is
  sensitive; nothing is vault-backed. Request URLs and error text carry only
  public repo/PR coordinates.
- Fixtures contain public Fedora PR JSON. `closed_by`/`user` are public Fedora
  Account System logins already published on the live forge; they are public
  record, not personal data to scrub. (Same posture as @kneel/koji's deferred
  SEC-1: Fedora anon reads are low-risk.) Still, trim fixtures to the fields the
  tests assert rather than dumping entire payloads.
- Release/publish is an outward action, gated: push the manifest repo and
  `swamp extension push` only on Neil's explicit go, after a scrub of the exact
  bytes shipped.

## 8. Addendum (2027-01-01): the gated `create_issue` write, and what it supersedes

Commit `b08c2e4` (2026-12-31) extended the shipped scope beyond this document:
alongside the `pull_request` read, the extension now carries ONE write method,
`create_issue` - an authenticated
`POST {baseUrl}/api/0/{namespace?}/{repo}/new_issue` that opens a ticket. The
"read-only, ever" language in sections 1 and 7 therefore no longer describes
the whole extension; it remains accurate for `pull_request` specifically.
The write's containment posture:

- The token is a per-instance global argument (a Pagure API key with the
  "Create a new ticket" ACL), marked sensitive, supplied by vault expression,
  and only ever placed in the `Authorization` header - never in a URL, log, or
  error message (leak-asserted in tests). A read-only instance omits it.
- `dryRun` defaults to `true`: the default behavior performs no API call and
  snapshots a `would-create` plan. The real POST is an explicit opt-in per
  call, and faults without a token.

This addendum also SUPERSEDES the section-6 live-verify rationale ("Because
the ENTIRE extension is read-only, live-verify never performs a write and
needs no write-signoff gate"): the premise is no longer true. Live
verification of `pull_request` remains inherently safe, but any live exercise
of `create_issue` with `dryRun: false` is a real write to a real forge and
needs an explicit write-signoff (target named, explicit go) like any other
mutating surface.

Also since this document was first written: resource snapshots store under
entity-derived instance names (`pr-<namespace>-<repo>-<id>`,
`issue-[<namespace>-]<repo>-<id>`, `issue-plan-[<namespace>-]<repo>`) rather
than fixed literal names, so distinct entities never overwrite each other
(Neil's call, 2027-01-01, resolving the naming advisory; "generalizable" was
the requirement).
