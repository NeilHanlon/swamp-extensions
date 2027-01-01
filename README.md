# Swamp Extensions

Neil Hanlon's `@kneel/*` extensions for
[swamp](https://github.com/swamp-club/swamp) — models, webhooks, reports, and
workflows published to the [swamp.club registry](https://swamp.club).

## Layout

Each extension lives in its own self-contained directory at the repo root,
holding its `manifest.yaml`, implementation files, tests, `deno.json`, a
`RELEASE_NOTES.md`, and its own `.swamp.yaml` repo marker. The directory is the
unit of versioning and publishing: a bump to a directory's `manifest.yaml` is
what triggers that extension's publish.

## Using an extension

The **registry**, not git, is the distribution channel. Pull an extension into
your own swamp setup with:

```bash
swamp extension pull @kneel/<name>
```

You do not clone this repo to consume an extension — `swamp extension pull`
fetches the published, versioned artifact from the registry. This repo is where
the extensions are developed and from which CI publishes them.

## CI and publishing

Changes flow through pull requests:

1. **PR** against `main` — CI runs `check`/`lint`/`fmt`/`test` per changed
   extension, the registry quality gate, manifest validation, a reserved
   data-name scan, and an adversarial code review (plus a CI security review on
   workflow changes).
2. **Merge** — comment `/lgtm`, `/approve`, or `/shipit`; the merge workflow
   squash-merges once CI has passed.
3. **Publish** — after merge, `publish.yml` pushes any extension whose
   `manifest.yaml` version changed to the registry. Commits on `main` publish to
   the **stable** channel; off-main builds publish to **beta**.
4. **Promote** — `promote.yml` promotes a specific beta version to stable (or
   rc) on demand.

See [`CLAUDE.md`](CLAUDE.md) (symlinked as `AGENTS.md`) for the full conventions
contract, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for the contribution policy.

## Extensions

| Extension | Description |
|-----------|-------------|
| [`@kneel/index01`](index01/) + webhook [`@kneel/index01-webhook`](index01/) | Route Pebble Index 01 smart-ring voice events into swamp (generic voice-intent router) |
| [`@kneel/beeper`](beeper/) | Integrate the Beeper Desktop local API with swamp: chats, messages, triage, labels, and chat organization flags |
| [`@kneel/pagure`](pagure/) | Pagure forge client (Fedora dist-git, pagure.io): anonymous pull-request status reads (`merged` from `status` only, never the mergeability preview) and a vault-token, dryRun-gated `create_issue` write |

## License

MIT, repo-wide — `Copyright (c) 2026 Neil Hanlon`. See [LICENSE](LICENSE).

## Support and warranty

These are free, open source, best-effort extensions with no SLA and no paid
support tier. See [SUPPORT.md](SUPPORT.md) for how to get help and
[SECURITY.md](SECURITY.md) for reporting a vulnerability.
