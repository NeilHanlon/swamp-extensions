# Project: swamp-extensions

Neil Hanlon's `@kneel/*` extensions for swamp — models, vaults, datastores,
drivers, reports, webhooks, and workflows. This is the
[`NeilHanlon/swamp-extensions`](https://github.com/NeilHanlon/swamp-extensions)
monorepo.

## Code Style

- TypeScript strict mode, Deno runtime
- Use named exports: `export const model = { ... }`, `export const vault = { ... }`, `export const report = { ... }`, etc.
- All code must pass `deno check`, `deno lint`, and `deno fmt`
- Shell scripts must pass `shellcheck` with no warnings before committing
- Include test coverage for all extensions (`*_test.ts` files)

## Extension Structure

Each extension lives in its own self-contained directory with:
- `.swamp.yaml` - Repo marker (run `swamp repo init` in the directory to create)
- `manifest.yaml` - Extension metadata and entry points
- Implementation files (models/vaults/datastores/reports/webhooks) alongside their tests
- `deno.json` - Dependencies (import `@swamp-club/swamp-testing` for tests, optional for model-only extensions)

**Do not commit per-extension `CLAUDE.md` or `AGENTS.md` files.** Running `swamp repo init` generates a managed `CLAUDE.md` in each extension directory — these are local development aids, not project artifacts. To support multiple AI tools, use `swamp repo init --tool claude --tool opencode` (or `swamp repo upgrade --tool opencode` to add a tool later). Both files are excluded by the root `.gitignore`. The root `CLAUDE.md` (symlinked as `AGENTS.md`) is the single source of project guidance.

## Manifest Format

```yaml
manifestVersion: 1
name: "@kneel/extension-name"
version: "2026.04.13.1"          # CalVer: YYYY.MM.DD.N
license: MIT                     # exact SPDX, directly after name

# At least one extension type required:
models:
  - path/to/model.ts
vaults:
  - path/to/vault.ts
datastores:
  - path/to/datastore.ts
drivers:
  - path/to/driver.ts
reports:
  - path/to/report.ts
webhooks:
  - path/to/webhook.ts
workflows:
  - path/to/workflow.yaml

# Optional metadata:
labels: [voice, ring]
platforms: [linux-x86_64, linux-aarch64, darwin-x86_64, darwin-aarch64]
dependencies:
  - "@kneel/other-ext@2026.04.12.1"
additionalFiles:                 # Additional files to bundle (e.g. README.md, LICENSE.txt)
  - README.md
include: []
```

All paths must be relative, no `..` segments, no absolute paths.

## Extension Types

- **Models** - Typed representations of external systems. Export `model` with `type`, `version`, `methods`, `resources`.
- **Vaults** - Secret storage providers. Implement `VaultProvider`: `get()`, `put()`, `list()`, `getName()`.
- **Datastores** - Storage backends for runtime data. Implement `DatastoreProvider`: `createLock()`, `createVerifier()`, `resolveDatastorePath()`.
- **Drivers** - Custom execution engines. Implement `ExecutionDriver`: `execute(request, callbacks)`.
- **Reports** - Analysis generators scoped to method, model, or workflow. Export `report` with `scope`, `description`, `execute()`.
- **Webhooks** - HTTP entry points that receive external events and route them into swamp models.
- **Workflows** - YAML orchestration of model methods across parallel jobs/steps.

## Naming Conventions

- Extension names: `@kneel/<name>` (e.g., `@kneel/index01`) or `@kneel/<category>/<name>` for grouped extensions
- File names: `snake_case.ts`
- Test files: `<name>_test.ts` next to implementation

## Licensing

This repository is licensed **MIT, repo-wide**. There is exactly one canonical
form:

- **License type:** MIT. No other license. The repository ships a single root
  `LICENSE` (MIT) that covers every extension; an extension may also ship its
  own `LICENSE`/`LICENSE.txt`/`LICENSE.md` copy of the same MIT text at its
  tarball root.
- **Copyright line:** exactly `Copyright (c) 2026 Neil Hanlon`. This is the only
  accepted holder string.
- **Two separate rubric points, both required.** Since swamp
  `20261014.121640.0` (swamp-club#3324, commit `8dd0e86e`) the registry quality
  rubric scores license in two rows: `has-license` needs a valid SPDX
  `license:` in `manifest.yaml`, and `license-file` needs a shipped license
  file at the tarball root. So every manifest declares `license: MIT` (exact
  SPDX case, directly after `name:`) **and** ships a license file at the tarball
  root (list it under `additionalFiles:` or use the `paths.base: manifest`
  opt-in). Omitting `license:` scores 92% and fails the quality gate.

To verify repo-wide uniformity:

```bash
# Every shipped license file must be MIT with the one canonical copyright line:
grep -rhoE "^Copyright .*" --include="LICENSE*" . | grep -v .swamp/ | sort -u
# → exactly: Copyright (c) 2026 Neil Hanlon
# Every manifest declares the SPDX license (count must equal the manifest count):
git ls-files '*manifest.yaml' | xargs grep -L '^license: MIT$'   # → empty
```

A license-file or manifest `license:` change is a shipped-file change: bump the
version, add the `RELEASE_NOTES.md` entry, and — for model extensions with an
`upgrades:` array — append a no-op upgrade entry (identity `upgradeAttributes`)
so the chain's final `toVersion` matches the new `version`.

## Testing Rules

- Never rely on live cloud services in tests
- Use local HTTP servers (`Deno.serve({ port: 0, onListen() {} }, handler)`) or Deno.Command mocking
- Restore all env vars in a `finally` block
- Tests that create SDK clients with connection pooling need `sanitizeResources: false` with a comment explaining why
- Use `@swamp-club/swamp-testing` conformance helpers and test factories

### Test Factories

```typescript
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { createReportTestContext } from "@swamp-club/swamp-testing";
```

- `createModelTestContext({ globalArgs, storedResources })` - Test model methods, inspect via `getWrittenResources()`, `getLogsByLevel()`
- `createVaultTestContext()` - Test vault operations with mock secrets
- `createDatastoreTestContext()` - Test locking, health checks, sync
- `createDriverTestContext()` - Test execution drivers with captured logs
- `createReportTestContext()` - Test report generation with mock repositories

### Conformance Helpers

- `assertVaultExportConformance(module)` - Validate vault provider exports
- `assertDatastoreExportConformance(module)` - Validate datastore provider exports

### Mocking Utilities

- `withMockedFetch(handler)` - Mock HTTP requests (for API-based extensions)
- `withMockedCommand(handler)` - Mock `Deno.Command` executions (for CLI-based extensions)

## API Integration Patterns

When building models that wrap external APIs:

- **Client-side filtering changes pagination semantics.** If you move a filter from server-side (API criterion) to client-side (post-fetch), the pagination loop must over-fetch to compensate. A `limit` applied before client-side filtering produces fewer results than requested. Either keep filtering server-side, or paginate until `filtered.length >= limit`.
- **Zod schemas are the contract.** Add `.min()`, `.max()`, and other constraints that match the API's actual limits. Don't rely on runtime slicing to enforce bounds — fail fast at validation.
- **Null safety on SDK responses.** SDK types are often `T | undefined`. Use `?? defaultValue` (not `|| defaultValue`) to handle both `null` and `undefined` without masking falsy values like `0` or `""`.
- **Deterministic resource instance names.** Use filter parameters or entity IDs, not timestamps. `Date.now()` in instance names causes unbounded data accumulation.
- **Run `swamp extension quality manifest.yaml` before pushing.** Extensions must meet CI's quality pass condition: `status: "passed"`, `allPassed` not `false`, and 100% either directly or once provisional factors are earned (`ifProvisionalEarned.percentage`). A compliant extension reports 87% locally because the `repository-verified` factor stays provisional until publish; any other unearned factor blocks the PR. This is also the ONLY gate that catches bare import specifiers — `from "zod"` instead of `from "npm:zod@4.6.5"` publishes unscored and fails the rubric, yet passes `deno task check`/`lint`/`test`. See "Dependency Import Specifiers (HARD RULE)".
- **Bounded pagination is mandatory.** Never use `Infinity` or unbounded loops for API pagination. Cap fetch limits to a practical multiple (e.g., `limit * 20`) and set a `truncated: boolean` field in the output when results may be incomplete. Unbounded pagination can trigger API throttling and OOM on large accounts.
- **`truncated` must be honest.** If results are sliced, capped, or filtered after fetching, the `truncated` field must reflect whether more data exists. Hardcoding `false` is a data integrity bug.
- **SDK timestamp fields may be `Date` or `string`.** Use `String(field)` or `field?.toISOString?.() ?? String(field)` to normalize. Don't assume the SDK returns strings — some versions return `Date` objects.
- **Instance names must be collision-resistant.** For variable-length ID lists, hash the sorted IDs (e.g., SHA-1 prefix) rather than joining/truncating. Truncated joins produce collisions.
- **Version strings need a single source of truth.** If an external tool or package version appears in both a constant (for provenance metadata) and a call site (CLI arg, import specifier, URL template), derive the call site from the constant — never hardcode the same version in two places. A version bump that updates the constant but misses the invocation is a silent correctness bug that passes all type checks.
- **A version bump is coupled to three other things in the same file tree — miss any and CI fails.** When you bump a model's CalVer version, you must also: (1) **append** a new entry to the model's `upgrades:` array whose `toVersion` equals the new version (never relabel the last existing entry in place — that destroys a historical migration step and mis-attaches its `upgradeAttributes`; append with an identity migration `(old) => old` for dependency/license bumps), and (2) update any **exact-literal test assertion** of the form `assertEquals(model.version, "<old>")` to the new version. Pattern-based assertions (`assertMatch(model.version, /regex/)`) need no change. `deno check`/`lint` pass while these drift — only `swamp extension quality` catches the broken chain, and only `deno test` catches the stale assertion.
- **Schema changes must be additive.** Adding new optional or nullable fields to resource schemas is safe. Adding new required fields, removing fields, or changing field types are breaking changes that require a coordinated version bump, explicit `RELEASE_NOTES.md` **Upgrade note**, and consideration of whether existing stored resources will fail validation on read. When in doubt, make new fields nullable with a sensible default.
- **Every version bump requires `RELEASE_NOTES.md`.** This is not optional. CI passes it to the registry and GitHub release. Without it, users pulling your extension have no idea what changed. See the Release Notes section for format.

## Commands

Run from extension directory (e.g., `cd index01`):

```bash
deno task check    # Type check
deno task lint     # Lint
deno task fmt      # Format
deno task test     # Run tests
```

## Versioning

- CalVer format: `YYYY.MM.DD.N` (e.g., `2026.03.31.1`)
- Bump version in `manifest.yaml` for each release
- **ALWAYS bump `manifest.yaml` version in the first commit of a PR.** Do not defer to a follow-up. The publish workflow keys off version changes — forgetting the bump means the extension won't publish after merge.
- **Exception — test-only changes do not require a version bump or `RELEASE_NOTES.md`.** Test files (`*_test.ts`) are not bundled into the published extension; only the paths in `models`/`vaults`/`datastores`/`drivers`/`reports`/`webhooks`/`workflows` and `additionalFiles` are shipped. A PR that changes only test files produces a byte-identical published artifact, so bumping would republish identical bytes with empty release notes. CI still runs the tests on every PR. If a PR changes both a shipped file and its test, the normal bump rule applies.
- **`deno.json` changes DO require a bump and release notes, even tooling-only ones.** Adding a task, correcting `fmt` semantics, or adjusting a `fmt`/`lint` exclude is not a test-only change. The published version stream is how consumers see that an extension is actively maintained and its infrastructure is being kept current — that signal is the point, so tooling changes ride the same rule as code. Say plainly in the release notes that nothing behavioral changed.
- **`fmt` formats, `fmt:check` verifies.** Every extension defines both. A single `fmt` task running `deno fmt --check` is a bug: it makes `deno task fmt` unable to format anything, and leaves CI with no check task to call. If an extension's `fmt` task is unscoped (`deno fmt` with no path), add `fmt.exclude` for `CLAUDE.md` and `AGENTS.md` — they are gitignored and absent in CI, but `deno fmt` does not read `.gitignore`, so without the exclude `fmt:check` fails locally on files CI never sees.
- Pin all npm dependencies to exact versions in `deno.json` (no ranges)
- Swamp's bundler inlines npm packages at bundle time; `deno.lock` does NOT cover extension deps

## Dependency Import Specifiers (HARD RULE)

**Never use bare import specifiers in extension source. Always use an explicit
`npm:` or `jsr:` prefix with a pinned version, inline in the source file.**

```typescript
// WRONG — bare specifier resolved via a deno.json import map:
import { z } from "zod";

// RIGHT — inline, explicit, pinned:
import { z } from "npm:zod@4.6.5";
```

Why this is non-negotiable:

- **The registry quality scorer cannot resolve bare specifiers.** An extension
  that imports `from "zod"` publishes but scores as **unscored** — it fails the
  quality rubric. `swamp extension quality` reports:
  `Extension uses bare import specifiers that cannot be resolved by the
  server-side scorer: "zod". Use explicit npm: or jsr: prefixes.`
- Local `deno task check`/`lint`/`test` all PASS with bare imports (Deno
  resolves them via the import map). Only the server-side scorer rejects them,
  so this bug is invisible to the standard gates. You MUST run
  `swamp extension quality manifest.yaml` (from inside the extension directory)
  to catch it.
- **The inline specifier is the contract the scorer reads.** Do not "clean this
  up" by moving the version into a `deno.json` import map — that is precisely
  what breaks scoring.

Rules:

1. Every dependency import in a shipped source file uses `npm:<pkg>@<version>`
   or `jsr:<pkg>@<version>` inline. No exceptions for shipped code.
2. **The specifier MUST be identical across every extension.** The whole repo
   pins one version (e.g. `npm:zod@4.6.5`). A bump changes it everywhere in one
   sweep, never piecemeal. Verify with:
   `grep -rho 'from "npm:zod@[^"]*"' --include="*.ts" | sort -u` → exactly one line.
3. Do NOT add a `"zod"` (or any dependency) entry to a `deno.json` import map for
   shipped extensions. The `no-import-prefix` lint exclude in `deno.json` exists
   specifically to allow inline `npm:`/`jsr:` prefixes — keep it.
4. **Run `swamp extension quality manifest.yaml` before pushing any extension.**
   Require CI's pass condition, checked with
   `swamp extension quality manifest.yaml --json | jq -e '.status == "passed" and .allPassed != false and (.percentage == 100 or .ifProvisionalEarned.percentage == 100)'`.
   A local 87% with only `repository-verified` provisional is a pass. This is
   the only gate that catches an unscored-specifier regression.

## Secrets Come From a Vault (HARD RULE)

**Every secret an extension needs reaches it through a swamp vault, referenced
by expression. Docs, examples, describe strings, error messages, and
templates must never show or imply any other path, even in passing.**

```bash
# RIGHT — store once (prompted, never on the command line), reference by expression:
swamp vault create local_encryption myvault      # or any vault extension
swamp vault put myvault API_TOKEN
swamp model create @kneel/some-model inst \
  --global-arg 'apiToken=${{ vault.get("myvault", "API_TOKEN") }}'

# WRONG — every one of these puts a secret in plaintext somewhere:
--global-arg apiToken=SOME_API_TOKEN                 # literal or placeholder value
swamp vault put myvault API_TOKEN "sk-…"             # shell history
export SOME_API_TOKEN=…                              # env, unredacted
swamp workflow run x --input token=…                 # recorded cleartext in run history
token: "glpat-…"                                     # literal in .swamp.yaml
```

Any vault type satisfies the rule: `local_encryption`, or a supported vault
extension (`aws-sm`, `azure-kv`, `1password`, or any installed vault provider).

Rules:

1. **Docs show the vault path, end to end.** Any extension that needs a token,
   key, password, or connection string documents `swamp vault put <vault> <KEY>`
   and the `${{ vault.get("<vault>", "<KEY>") }}` wiring. Quick Starts in
   `manifest.yaml` descriptions follow the same rule.
2. **Only `${{ vault.get(...) }}` is valid.** `vault://…`, `<vault:x/y>`,
   `{{ vault "…" }}`, and `<vault-reference>` are not swamp syntax. Swamp
   rejects them for a sensitive global arg (it refuses literal values there),
   and passes them through as literal strings everywhere else. Either way the
   documented path fails, and users end up pasting the real value.
   `swamp vault set` does not exist.
3. **Store secrets interactively or by pipe.** `swamp vault put v KEY` prompts.
   For automation, pipe from another secret store
   (`op read … | swamp vault put v KEY`). Never put the value on the command
   line, and never `echo "$TOKEN" |` from an environment variable.
4. **Datastore config uses vault expressions too.** `.swamp.yaml` datastore
   `config` and `SWAMP_DATASTORE` resolve `"${{ vault.get(v, KEY) }}"` (but not
   with `managedConfig: true`). Never show a literal token, key, or password in
   a connection string.
5. **Workflow inputs carry vault names, not secrets.** `--input` values are
   recorded in cleartext. Pass the vault name and key, and resolve them with
   `vault.get` inside the step. `${{ env.SECRET }}` resolves but is not
   redacted, so do not recommend it.
6. **Environment-variable fallbacks may exist but are never encouraged.** Code
   such as `apiToken || Deno.env.get("X")` is allowed. Describe strings, errors,
   and READMEs lead with `vault.get` and call the variable a discouraged
   fallback.
7. **Secret arguments are marked sensitive.** Global args and method arguments
   that carry secrets use `.meta({ sensitive: true })`.
8. **Secrets an API returns are stored in a vault, not as data.** Mark the
   resource-schema field `.meta({ sensitive: true })` (or set
   `sensitiveOutput: true` on the spec) and declare the field explicitly. A
   `passthrough` schema does not redact undeclared fields. Swamp stores the
   value in a vault and persists only a reference. Test that the written
   resource holds no plaintext.
9. **No token-shaped literals.** Do not show `sk-ant-api01-…`, `glpat-…`,
   `hvs.…`, `eyJ…`, or `user:pass@` in examples. Describe the key type in words.

Spot-check before pushing. Each command should print nothing. They skip
release notes, which may quote the form a release replaced, and the rule text
itself:

```bash
SKIP=(':!*RELEASE_NOTES.md' ':!*_test.ts' ':!CLAUDE.md' ':!docs/plans/**')
# Invalid reference syntax:
git grep -nE 'vault://|<vault:|\{\{ ?vault[ (]|swamp vault set' \
  -- '*.md' '*manifest.yaml' '*.ts' "${SKIP[@]}"
# A secret-named global arg or input given anything but a vault.get expression:
git grep -inE -- "--(global-arg|input) +['\"]?[a-z_]*(token|api_?key|app_?key|secret|password)=" \
  -- '*.md' '*manifest.yaml' '*.ts' '*.sh' "${SKIP[@]}" | grep -v 'vault\.get'
# A literal secret in YAML or JSON config examples:
git grep -inE '"?(token|password|api_?key|account_?key|client_?secret|connection_?string)"? *[:=] *"[^"$<{]{3,}' \
  -- '*.md' '*manifest.yaml' "${SKIP[@]}" | grep -v 'vault\.get'
```

The greps catch the common shapes, not every one. Reviewing a docs change
still means reading it against the rules above.

## Development Workflow

All changes go through pull requests — no direct pushes to main.

1. **Branch** — Create a branch from main. Name it however you like; `feat/`, `fix/`, `docs/` prefixes are conventional but not required.
2. **Develop** — Make changes, run `deno task check && deno task lint && deno task fmt && deno task test` locally in the extension directory.
3. **Commit** — Use [Conventional Commits](https://www.conventionalcommits.org/). Scope is the extension name or directory.
   - `feat(index01): add gesture accumulator`
   - `fix(index01): handle empty voice payload`
   - `docs: update README with new extension`
   - `test(index01): add edge case for malformed webhook`
4. **Run local adversarial review** — Before pushing, review the branch diff (`git diff origin/main...HEAD`) adversarially yourself, matching the CI adversarial prompt: assume the code is broken and probe for logic errors, edge cases, failure modes, pattern inconsistencies across sibling methods, and unhandled partial failures. Fix findings before pushing to avoid slow review cycles.
5. **Push and open PR** — Push the branch and open a PR against main. CI runs check/lint/fmt/test. The adversarial code review runs automatically on PRs.
6. **Address review** — Fix any issues raised by CI or the adversarial review. Push additional commits (do not force-push over review comments).
7. **Merge** — Comment `/lgtm`, `/approve`, or `/shipit` on the PR. The merge workflow squash-merges after verifying CI passed, then deletes the branch.
8. **Publish** — After merge to main, CI runs again. Only after CI passes does the publish workflow run, auto-publishing any extensions with bumped `manifest.yaml` versions.

**Version bumps**: Bump `version` in `manifest.yaml` (CalVer `YYYY.MM.DD.N`) in the same PR as the code change. Do not bump versions in separate commits or PRs.

**New extensions**: When adding a new extension, update the root `README.md` — add it to the table, the install commands section, and any relevant usage examples.

## Operational Notes

- This repository is **not** a root Swamp repo. Do not run `swamp repo init` at
  the repository root or add a root `.swamp.yaml`; root `.swamp/` state is
  local-only and ignored. Each extension directory is its own self-contained
  swamp repo.
- Deno validation may refresh an extension's `deno.lock` even when its pinned
  source imports are unchanged. Inspect that diff; commit it when it is the
  lockfile's normal resolution update for the validated extension.

## Publishing

CI auto-publishes when `manifest.yaml` changes land on main and CI passes. The publish workflow triggers only after a successful CI run — it will not publish broken code. Do not push extensions locally — always open a PR and let CI handle publishing via `swamp extension push manifest.yaml --yes`. The CI/publish flow: PR → CI → `/lgtm` merge → `publish.yml` pushes to the registry (beta off-main, stable on main); `promote.yml` promotes a beta version to stable.

## Release Notes

Every version bump **must** include a `RELEASE_NOTES.md` in the extension directory. CI passes this to `swamp extension push --release-notes` and to `gh release create --notes`. Without it, the registry and GitHub release get generic placeholder text that tells users nothing.

### Format

```markdown
## <version>

**Fixed:** One-line per fix. Lead with what was broken, not how you fixed it.

**Added:** New methods, resources, or capabilities.

**Changed:** Behavioral changes, even if they're improvements. Users who depend on
the old behavior need to know.

**Upgrade note:** Dependency changes, required co-upgrades, or migration steps.
```

### Rules

1. **Write for the user who runs `swamp extension pull`.** They care about what changed in behavior, not about internal refactoring.
2. **Call out behavioral changes explicitly.** If a method that previously failed silently now returns data, say so. If log output changes, say so.
3. **Include co-upgrade requirements.** If extension A depends on extension B at a specific version, state that both must be pulled together.
4. **Keep it under 5000 characters** (the `--release-notes` flag limit).
5. **Do not include the file in `additionalFiles` in the manifest.** It is consumed by CI only, not bundled into the published extension.
6. **Overwrite per version.** The file always describes the current version being published. Previous notes live in git history and GitHub releases.

## Swamp Skills

Two skills are available for guidance when working on extensions:

- `swamp` — Unified skill covering the full CLI: models, workflows, data, vaults, extensions, publishing, repos, reports, issues, and troubleshooting. Contains a routing table that dispatches to sub-guides by topic (e.g., `references/model/guide.md`, `references/extension/guide.md`, `references/workflow/guide.md`). Load the skill, then follow the routing table to the relevant guide.
- `swamp-getting-started` — Interactive onboarding walkthrough for new swamp users (state-machine checklist with verification at each step).

### Swamp CLI-first investigation

Use the `swamp` CLI as the authoritative interface for swamp state and
operations. Prefer CLI commands over reading generated or declarative files
directly:

- Inspect models with `swamp model list`, `swamp model get`, and
  `swamp model type search`.
- Inspect workflows with `swamp workflow list`, `swamp workflow get`, and
  `swamp workflow validate`.
- Inspect outputs with `swamp data get`, `swamp data list`, and
  `swamp data query`.
- Inspect runs with `swamp run history`, `swamp run doctor`, and workflow
  history commands.
- Inspect extensions with `swamp extension info`, `swamp extension search`,
  `swamp extension quality`, and `swamp extension fmt`.

Do not `cat` a workflow YAML or grep `.swamp/` to determine current swamp
state. Manual YAML inspection is a fallback for implementation context,
discovery, or debugging when the CLI does not expose the needed detail. After
manual inspection or edits, verify the result through the appropriate `swamp`
command. Follow the routing table in the `swamp` skill and load the relevant
guide before using unfamiliar command families.
