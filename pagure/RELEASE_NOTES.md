## 2027.01.01.1

Update to the published `2026.11.06.1` (live on the registry since
2026-12-31). No method or resource-schema changes; `pull_request` and
`create_issue` behave exactly as before.

**Fixed:** `manifest.yaml` did not declare an SPDX `license:` identifier, so
the extension could not meet the repository CI's quality pass condition (100%
once provisional factors are earned); it now declares `license: MIT`. The
README and design doc still described the client as read-only with "no write
method, ever" - stale against the shipped `create_issue`; docs now document
the write, its `dryRun` (default true) gate, and the vault wiring for its
token. `create_issue` now fails loud if Pagure reports success without a
numeric issue id (previously it stored a `created` snapshot that could not
carry its ticket identity).

**Changed:**

- The `token` global argument is now marked sensitive, so swamp handles it as
  a secret end to end. Supply it by vault expression as before.
- Resource snapshots now store under entity-derived instance names:
  `pr-<namespace>-<repo>-<id>` for `pull-request` snapshots (including
  `found: false`), `issue-[<namespace>-]<repo>-<id>` for created tickets, and
  `issue-plan-[<namespace>-]<repo>` for dryRun plans. Previously every call
  overwrote a single fixed instance (`pull-request` / `issue`), so looking up
  a second PR replaced the first. Workflows or CEL expressions that referenced
  the old fixed names must switch to the entity-derived names.
- `model.version` now derives from the exported `VERSION` constant (they were
  two independent literals; both said `2026.11.06.1`, so no published metadata
  was ever wrong - this removes the drift risk, locked by a test).

**Added:** an `upgrades` chain (identity upgrade from `2026.11.06.1`: stored
attributes are unchanged); README documentation for `create_issue` and the
end-to-end vault setup; tests covering the instance naming and the
version single-sourcing.

**Upgrade note:** no `globalArguments` or resource-schema changes; the
identity upgrade rewrites nothing. The only consumer-visible change is the
resource instance naming above - update any reference to the old fixed
instance names when you pull this version.
