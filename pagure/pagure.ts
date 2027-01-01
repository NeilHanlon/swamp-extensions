/**
 * Host-scoped Pagure read client model (`pagure.ts`).
 *
 * The swamp-model integration layer of `@kneel/pagure`: a client for the Pagure
 * forge JSON API as deployed at Fedora (`src.fedoraproject.org`, `pagure.io`).
 * The `pull_request` read is anonymous (no credential); the `create_issue` write
 * opens a ticket and requires a per-instance API token (a Pagure API key with the
 * "Create a new ticket" ACL), supplied via the instance's `token` global argument
 * and gated behind `dryRun` (default true). A read-only instance needs no token.
 *
 * ## Instance = one Pagure host "scope" (design section 2)
 *
 * Every instance is bound to one Pagure host: the instance carries the host
 * coordinates (`baseUrl`) and the per-instance defaults (`namespace`,
 * `userAgent`); a method call carries the per-request coordinates (`repo`,
 * `id`, and an optional `namespace` override). This mirrors how `@kneel/koji`
 * is one instance per Koji profile.
 *
 * ## Structure (design section 2)
 *
 * A single injected `fetch` seam (`_fetch?: FetchLike`) so every method is
 * unit-tested offline. The network primitives are factored into the pure,
 * exported {@link fetchPullRequest} (read) and {@link createIssue} (write) so the
 * `_test.ts` imports and drives them directly. The read is anonymous; the write
 * sends an `Authorization: token <API_KEY>` header built from the instance token.
 *
 * ## Runtime permissions (design section 2)
 *
 * `--allow-net` only (plain Deno `fetch` over HTTPS) for both the read and the
 * write: the write's `token` arrives as an already-resolved global argument, so
 * there is still no `--allow-run`, no `--allow-read` of secrets, no `--allow-env`.
 * The `token` global argument is sensitive (a Pagure API key) and is never logged
 * nor placed in any request URL or error message.
 *
 * @module
 */
import { z } from "npm:zod@4";

/**
 * Manifest/client version, surfaced in the default `User-Agent` and as
 * `model.version` - the single source of truth for both.
 */
export const VERSION = "2027.01.01.1";

/** Default `User-Agent` when the instance does not override it. */
export const DEFAULT_USER_AGENT = `@kneel/pagure/${VERSION}`;

// ---------------------------------------------------------------------------
// Network seam
// ---------------------------------------------------------------------------

/**
 * A `fetch`-compatible function, injected in tests. Mirrors `@kneel/koji`'s
 * `FetchLike`: the `pull_request` read performs a GET (no body); the
 * `create_issue` write performs a POST with a urlencoded body and an auth header.
 */
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text: () => Promise<string>;
}>;

// ---------------------------------------------------------------------------
// Pure PR-fetch primitive (the only network effect)
// ---------------------------------------------------------------------------

/** Request coordinates + knobs for {@link fetchPullRequest}. */
export interface PullRequestOpts {
  /** Pagure host base URL, e.g. `https://src.fedoraproject.org`. */
  baseUrl: string;
  /** Pagure project namespace, e.g. `rpms`. */
  namespace: string;
  /** Pagure project (repo) name, e.g. `ceph`. */
  repo: string;
  /** Pull-request number (>= 1). */
  id: number;
  /** Fault on a missing PR instead of snapshotting found:false. */
  strict?: boolean;
  /** `User-Agent` to send; defaults to {@link DEFAULT_USER_AGENT}. */
  userAgent?: string;
  /**
   * Clock seam for the snapshot's `retrievedAt` provenance stamp; defaults to
   * `() => new Date()`. Injected in tests for a deterministic timestamp.
   */
  now?: () => Date;
}

/**
 * One typed Pagure pull-request snapshot (design section 5). `found`,
 * `namespace`, `repo`, and `id` are always present so a `found:false` snapshot
 * still identifies what was asked; the rest are present only on `found:true`.
 */
export interface PullRequestSnapshot {
  /** true for a 200, false for a non-strict 404 (Pagure ENOREQ). */
  found: boolean;
  /** Request coordinate: the namespace looked up. */
  namespace: string;
  /** Request coordinate: the repo looked up. */
  repo: string;
  /** Request coordinate: the PR number looked up. */
  id: number;
  /** Provenance: the normalized Pagure host base URL the request went to. */
  host: string;
  /** Provenance: ISO-8601 timestamp of when the fetch happened. */
  retrievedAt: string;
  /** The PR lifecycle state - the authoritative merge signal. */
  status?: "Open" | "Merged" | "Closed";
  /** `status == "Merged"` and NOTHING else (see the trap below). */
  merged?: boolean;
  /** PR title. */
  title?: string;
  /** `.closed_by.name` - FAS login that merged/closed it; null while Open. */
  closedBy?: string | null;
  /** `.closed_at` as returned; null while Open. */
  closedAt?: string | null;
  /** `.branch` - the target branch, e.g. `rawhide`. */
  branchTo?: string;
  /** `.branch_from` - the source branch. */
  branchFrom?: string;
  /** `.uid` - Pagure's PR uid. */
  uid?: string;
  /** `.date_created` as returned. */
  dateCreated?: string | null;
  /** `.last_updated` as returned. */
  lastUpdated?: string | null;
  /** `.full_url` - the human PR URL. */
  fullUrl?: string | null;
  /** `.cached_merge_status` - mergeability preview, ADVISORY ONLY. */
  mergeable?: string | null;
}

/** Normalize a Pagure base URL: strip any trailing slash(es). */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/** The single request URL (public repo/PR coordinates only, no secret). */
export function pullRequestUrl(opts: PullRequestOpts): string {
  return `${normalizeBaseUrl(opts.baseUrl)}/api/0/${opts.namespace}/` +
    `${opts.repo}/pull-request/${opts.id}`;
}

/**
 * The `pull-request` snapshot resource (design section 5). The request
 * coordinates (`found`, `namespace`, `repo`, `id`) and the provenance stamps
 * (`host`, `retrievedAt`) are always present; the PR detail fields are present
 * only on `found:true`. {@link fetchPullRequest} parses every snapshot through
 * this schema before returning, so the pure function - not just the model
 * layer - is the authority on the snapshot's shape and field types.
 */
const PullRequestSnapshotSchema = z.object({
  found: z.boolean().describe("true for a 200, false for a non-strict 404"),
  namespace: z.string().describe("Request coordinate: the namespace"),
  repo: z.string().describe("Request coordinate: the repo"),
  id: z.number().int().describe("Request coordinate: the PR number"),
  host: z
    .string()
    .describe("Provenance: the normalized Pagure host base URL requested"),
  retrievedAt: z
    .string()
    .describe("Provenance: ISO-8601 timestamp of the fetch"),
  status: z
    .enum(["Open", "Merged", "Closed"])
    .optional()
    .describe("PR lifecycle state - the authoritative merge signal"),
  merged: z
    .boolean()
    .optional()
    .describe("status == 'Merged' ONLY (never cached_merge_status)"),
  title: z.string().optional(),
  closedBy: z
    .string()
    .nullable()
    .optional()
    .describe(".closed_by.name - FAS login that merged/closed it"),
  closedAt: z.string().nullable().optional().describe(".closed_at as returned"),
  branchTo: z.string().optional().describe(".branch - the target branch"),
  branchFrom: z.string().optional().describe(
    ".branch_from - the source branch",
  ),
  uid: z.string().optional().describe(".uid - Pagure PR uid"),
  dateCreated: z.string().nullable().optional(),
  lastUpdated: z.string().nullable().optional(),
  fullUrl: z.string().nullable().optional().describe(
    ".full_url - human PR URL",
  ),
  mergeable: z
    .string()
    .nullable()
    .optional()
    .describe("raw .cached_merge_status - ADVISORY ONLY, not the merge signal"),
});

/**
 * Fetch ONE Pagure pull-request and return a typed snapshot. The only network
 * effect of this client: an anonymous, idempotent, read-only
 * `GET {baseUrl}/api/0/{namespace}/{repo}/pull-request/{id}` with
 * `Accept: application/json` and a `User-Agent`. No auth header, no query
 * string.
 *
 * Response handling (design section 4):
 * - 200 -> parse JSON, snapshot `found:true`.
 * - 404 with body `{error_code:"ENOREQ"}` -> non-strict snapshots `found:false`;
 *   strict throws.
 * - any other non-2xx, a network error, or a 200 with a non-JSON body -> throw,
 *   with the HTTP status and the request URL in the message (both public).
 */
export async function fetchPullRequest(
  opts: PullRequestOpts,
  fetchImpl: FetchLike,
): Promise<PullRequestSnapshot> {
  const url = pullRequestUrl(opts);
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  // Provenance stamps (mirror @kneel/koji): the normalized host the request
  // went to, and the fetch time via an injectable clock seam for test
  // determinism (defaults to the wall clock).
  const host = normalizeBaseUrl(opts.baseUrl);
  const retrievedAt = (opts.now ?? (() => new Date()))().toISOString();

  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "Accept": "application/json",
        "User-Agent": userAgent,
      },
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `Pagure request failed (network error) for GET ${url}: ${detail}`,
    );
  }

  const bodyText = await res.text();

  // 404 ENOREQ is Pagure's "Pull-Request not found" - the non-strict found:false
  // case. ONLY a 404 whose JSON body carries error_code "ENOREQ" maps to
  // found:false; any OTHER 404 (e.g. ENOPROJECT for a missing/typo'd repo)
  // falls through to the generic non-2xx throw below and is fail-loud even when
  // strict:false, so a bad repo coordinate is never silently read as "no PR".
  if (res.status === 404) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = undefined;
    }
    const errorCode = (parsed as { error_code?: unknown } | undefined)
      ?.error_code;
    if (errorCode === "ENOREQ") {
      if (opts.strict) {
        throw new Error(
          `Pagure pull-request not found (HTTP 404 ENOREQ) for GET ${url}`,
        );
      }
      return PullRequestSnapshotSchema.parse({
        found: false,
        namespace: opts.namespace,
        repo: opts.repo,
        id: opts.id,
        host,
        retrievedAt,
      }) as PullRequestSnapshot;
    }
  }

  if (!res.ok || res.status < 200 || res.status >= 300) {
    throw new Error(
      `Pagure request failed (HTTP ${res.status}) for GET ${url}`,
    );
  }

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    throw new Error(
      `Pagure returned a non-JSON body (HTTP ${res.status}) for GET ${url}`,
    );
  }

  const status = data.status as "Open" | "Merged" | "Closed";
  const closedBy = (data.closed_by as { name?: string } | null | undefined)
    ?.name ?? null;

  // Validate/parse the assembled snapshot through the resource schema BEFORE
  // returning, so a bad upstream type (e.g. a numeric `date_created`) is
  // rejected at the pure function, not silently passed through as a type-lie.
  return PullRequestSnapshotSchema.parse({
    found: true,
    namespace: opts.namespace,
    repo: opts.repo,
    id: opts.id,
    host,
    retrievedAt,
    status,
    // THE CORRECTNESS TRAP: `merged` derives from status == "Merged" ONLY, and
    // NOTHING else. NEVER derive it from `cached_merge_status` - that field is a
    // mergeability PREVIEW (unknown|MERGE|CONFLICTS|NO_CHANGE), surfaced only as
    // the advisory `mergeable` field below. Real counterexample: buildbox#27 is
    // status "Open" with cached_merge_status "MERGE" - mergeable but NOT merged.
    // Reading mergeable as merged would green-light an unmerged PR and send a
    // doomed build to koji - the exact failure the fan-out gate forbids.
    merged: status === "Merged",
    title: data.title as string,
    closedBy,
    closedAt: (data.closed_at as string | null | undefined) ?? null,
    branchTo: data.branch as string,
    branchFrom: data.branch_from as string,
    uid: data.uid as string,
    dateCreated: (data.date_created as string | null | undefined) ?? null,
    lastUpdated: (data.last_updated as string | null | undefined) ?? null,
    fullUrl: (data.full_url as string | null | undefined) ?? null,
    // ADVISORY ONLY - raw cached_merge_status, explicitly NOT the merge signal.
    mergeable: (data.cached_merge_status as string | null | undefined) ?? null,
  }) as PullRequestSnapshot;
}

// ---------------------------------------------------------------------------
// Pure new-issue primitive (the only write effect)
// ---------------------------------------------------------------------------

/** Request coordinates + payload for {@link createIssue}. */
export interface CreateIssueOpts {
  /** Pagure host base URL, e.g. `https://pagure.io`. */
  baseUrl: string;
  /**
   * Pagure project namespace, e.g. `rpms`. Omit (or pass undefined) for a
   * top-level project such as `fedora-infrastructure`.
   */
  namespace?: string;
  /** Pagure project (repo) name, e.g. `fedora-infrastructure`. */
  repo: string;
  /** Issue title. */
  title: string;
  /** Issue body (markdown); sent as Pagure's `issue_content` form field. */
  content: string;
  /**
   * Pagure API key with the "Create a new ticket" ACL. SENSITIVE: only ever
   * placed in the `Authorization` header, never in a URL, log, or error.
   */
  token: string;
  /** Open the ticket as private. Defaults to false. */
  isPrivate?: boolean;
  /** `User-Agent` to send; defaults to {@link DEFAULT_USER_AGENT}. */
  userAgent?: string;
  /** Clock seam for the `retrievedAt` provenance stamp; defaults to the wall clock. */
  now?: () => Date;
}

/**
 * One typed snapshot of a `create_issue` outcome (design mirror of the PR
 * snapshot). `status` is `would-create` for a dryRun plan (no API call) or
 * `created` for a real POST; `id`/`url`/`issueStatus` are present only on
 * `created`.
 */
export interface IssueSnapshot {
  /** `would-create` for a dryRun plan, `created` after a real POST. */
  status: "would-create" | "created";
  /** Request coordinate: namespace looked up, or null for a top-level project. */
  namespace: string | null;
  /** Request coordinate: the repo. */
  repo: string;
  /** Provenance: the normalized Pagure host base URL requested. */
  host: string;
  /** Provenance: ISO-8601 timestamp of when the plan/POST happened. */
  retrievedAt: string;
  /** Whether this snapshot is a plan (true) or a real create (false). */
  dryRun: boolean;
  /** The issue title (echoed for the record). */
  title: string;
  /** Whether the ticket was requested private. */
  private: boolean;
  /** `.issue.id` - the new ticket number (created only). */
  id?: number;
  /** `.issue.full_url` - the human ticket URL (created only). */
  url?: string | null;
  /** `.issue.status` as returned, e.g. `Open` (created only). */
  issueStatus?: string;
}

/** The `issue` snapshot resource (planned or created). */
const IssueSnapshotSchema = z.object({
  status: z.enum(["would-create", "created"]),
  namespace: z.string().nullable(),
  repo: z.string(),
  host: z.string(),
  retrievedAt: z.string(),
  dryRun: z.boolean(),
  title: z.string(),
  private: z.boolean(),
  id: z.number().int().optional(),
  url: z.string().nullable().optional(),
  issueStatus: z.string().optional(),
});

/** The new-issue POST URL (public repo coordinates only; the token is a header). */
export function newIssueUrl(
  opts: { baseUrl: string; namespace?: string; repo: string },
): string {
  const ns = opts.namespace && opts.namespace.length > 0
    ? `${opts.namespace}/`
    : "";
  return `${normalizeBaseUrl(opts.baseUrl)}/api/0/${ns}${opts.repo}/new_issue`;
}

/**
 * Open ONE Pagure issue and return a typed `created` snapshot. The only write
 * effect of this client: an authenticated
 * `POST {baseUrl}/api/0/{namespace?}/{repo}/new_issue` with an
 * `Authorization: token <API_KEY>` header and a urlencoded `title` +
 * `issue_content` body.
 *
 * Errors are fail-loud with the HTTP status and the (secret-free) request URL in
 * the message - Pagure returns 401 for a missing/insufficient-ACL token and a
 * 404 `ENOPROJECT` for a bad repo coordinate. The token is NEVER included in any
 * error message or URL.
 */
export async function createIssue(
  opts: CreateIssueOpts,
  fetchImpl: FetchLike,
): Promise<IssueSnapshot> {
  const url = newIssueUrl(opts);
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  const host = normalizeBaseUrl(opts.baseUrl);
  const retrievedAt = (opts.now ?? (() => new Date()))().toISOString();
  const isPrivate = opts.isPrivate ?? false;

  const form = new URLSearchParams();
  form.set("title", opts.title);
  form.set("issue_content", opts.content);
  if (isPrivate) form.set("private", "true");

  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: {
        // The ONLY place the token appears. Never logged, never in the URL.
        "Authorization": `token ${opts.token}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        "User-Agent": userAgent,
      },
      body: form.toString(),
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `Pagure request failed (network error) for POST ${url}: ${detail}`,
    );
  }

  const bodyText = await res.text();

  if (!res.ok || res.status < 200 || res.status >= 300) {
    // Surface Pagure's error body (its JSON carries an `error_code` like
    // ENOPROJECT / EISSUESTRACKERDISABLED); it never contains the token.
    const detail = bodyText.slice(0, 300).replace(/\s+/g, " ").trim();
    throw new Error(
      `Pagure new-issue failed (HTTP ${res.status}) for POST ${url}` +
        (detail ? `: ${detail}` : ""),
    );
  }

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    throw new Error(
      `Pagure returned a non-JSON body (HTTP ${res.status}) for POST ${url}`,
    );
  }

  const issue = (data.issue ?? {}) as Record<string, unknown>;
  // Fail-loud on a contract-violating success: without a numeric ticket id a
  // "created" snapshot cannot carry its entity identity (it would store under
  // the rolling plan name, where the next dryRun plan silently overwrites the
  // only record of a real write). The body excerpt carries no secret.
  if (typeof issue.id !== "number") {
    throw new Error(
      `Pagure new-issue returned HTTP ${res.status} without a numeric ` +
        `issue.id for POST ${url}`,
    );
  }
  return IssueSnapshotSchema.parse({
    status: "created",
    namespace: opts.namespace && opts.namespace.length > 0
      ? opts.namespace
      : null,
    repo: opts.repo,
    host,
    retrievedAt,
    dryRun: false,
    title: opts.title,
    private: isPrivate,
    id: issue.id,
    url: (issue.full_url as string | null | undefined) ?? null,
    issueStatus: issue.status as string | undefined,
  }) as IssueSnapshot;
}

// ---------------------------------------------------------------------------
// Global arguments (one instance per Pagure host "scope")
// ---------------------------------------------------------------------------

const GlobalArgsSchema = z.object({
  baseUrl: z
    .string()
    .describe(
      "Pagure host base URL, e.g. `https://src.fedoraproject.org`. A trailing " +
        "slash is tolerated (normalized).",
    ),
  namespace: z
    .string()
    .default("rpms")
    .describe(
      "Default Pagure project namespace, used when a method omits its own " +
        "`namespace`. Fedora dist-git packages live under `rpms`.",
    ),
  userAgent: z
    .string()
    .default(DEFAULT_USER_AGENT)
    .describe(
      "The `User-Agent` sent on every request; defaults to " +
        "`@kneel/pagure/<version>`.",
    ),
  token: z
    .string()
    .optional()
    .describe(
      'Pagure API key used ONLY by the `create_issue` write (ACL: "Create a ' +
        'new ticket"); supply via `${{ vault.get(...) }}`. SENSITIVE - never ' +
        "logged, never placed in a URL. Omit entirely for a read-only instance; " +
        "`create_issue` faults if it is missing.",
    )
    .meta({ sensitive: true }),
});

/** Resolved connection settings for one Pagure host scope. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// ---------------------------------------------------------------------------
// Resource instance naming (entity-ID derived, never a fixed literal)
// ---------------------------------------------------------------------------

/**
 * Sanitize an arbitrary identifier into a portable swamp resource slug
 * (mirrors `@kneel/beeper`'s `safeSlug`): ASCII letters, digits, `.`, `_`,
 * `-` only; anything else collapses to `_`; trimmed and capped at 80 chars.
 */
function safeSlug(value: string): string {
  const slug = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(
    /^[_.-]+|[_.-]+$/g,
    "",
  ).slice(0, 80);
  return slug || "unknown";
}

/**
 * Instance name for a `pull-request` snapshot, derived from the request
 * coordinates so different PRs never overwrite each other:
 * `pr-<namespace>-<repo>-<id>` (valid for `found:false` snapshots too, since
 * the coordinates are always known).
 */
export function prInstanceName(
  namespace: string,
  repo: string,
  id: number,
): string {
  return `pr-${safeSlug(namespace)}-${safeSlug(repo)}-${id}`;
}

/**
 * Instance name for an `issue` snapshot. A created ticket gets an entity-ID
 * name, `issue-[<namespace>-]<repo>-<id>`; a dryRun plan has no ticket id yet,
 * so it stores deterministically per project as `issue-plan-[<namespace>-]<repo>`
 * (the latest plan for that project; plans are intent, not records, and
 * timestamped names are forbidden). The namespace segment is omitted for
 * top-level projects.
 */
export function issueInstanceName(
  namespace: string | undefined,
  repo: string,
  createdId?: number,
): string {
  const ns = namespace ? `${safeSlug(namespace)}-` : "";
  return createdId === undefined
    ? `issue-plan-${ns}${safeSlug(repo)}`
    : `issue-${ns}${safeSlug(repo)}-${createdId}`;
}

// ---------------------------------------------------------------------------
// Model plumbing (minimal shape this model relies on)
// ---------------------------------------------------------------------------

/** Minimal structured logger the method uses. */
interface MethodLogger {
  info(message: string, properties?: Record<string, unknown>): void;
}

/** Minimal shape of the execute context this model relies on. */
interface ExecuteContext {
  globalArgs: GlobalArgs;
  logger: MethodLogger;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** Return shape for the method's execute function. */
interface ExecuteResult {
  dataHandles: Array<{ name: string }>;
}

/** Test/determinism seam (kept out of the CLI schema). */
interface Seams {
  /** Injected `fetch` for the single read; real one is `globalThis.fetch`. */
  _fetch?: FetchLike;
  /** Injected clock for the snapshot `retrievedAt` stamp; real one is `new Date`. */
  _now?: () => Date;
}

// ---------------------------------------------------------------------------
// Model definition
// ---------------------------------------------------------------------------

/** Host-scoped Pagure read client model. */
export const model = {
  type: "@kneel/pagure",
  version: VERSION,
  description:
    "Host-scoped Pagure forge client: one instance per Pagure host `baseUrl` " +
    "(e.g. `https://src.fedoraproject.org`, `https://pagure.io`). The " +
    "`pull_request` method performs one anonymous GET and returns a typed PR " +
    "snapshot whose `merged` flag derives from `status == 'Merged'` ONLY (never " +
    "the advisory `cached_merge_status`/`mergeable` preview). The `create_issue` " +
    "method opens a ticket via an authenticated POST using the instance `token` " +
    '(a Pagure API key with the "Create a new ticket" ACL), gated behind ' +
    "`dryRun` (default true). Needs `--allow-net` only; a read-only instance " +
    "needs no token.",
  globalArguments: GlobalArgsSchema,
  resources: {
    "pull-request": {
      description:
        "A `pull_request` snapshot (one typed PR: found/merged/status + " +
        "coordinates, or found:false for a non-strict 404). One instance per " +
        "PR, named `pr-<namespace>-<repo>-<id>`.",
      schema: PullRequestSnapshotSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    "issue": {
      description:
        "A `create_issue` outcome snapshot: status `would-create` (dryRun plan) " +
        "or `created` (real POST, with the new ticket id + full_url). Created " +
        "tickets store one instance per entity, `issue-[<namespace>-]<repo>-<id>`; " +
        "dryRun plans store per project as `issue-plan-[<namespace>-]<repo>`.",
      schema: IssueSnapshotSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    pull_request: {
      description: "Look up ONE Pagure pull-request (anonymous, read-only): " +
        "`GET {baseUrl}/api/0/{namespace}/{repo}/pull-request/{id}`. Returns a " +
        "typed snapshot; `merged` is `status == 'Merged'` ONLY. A missing PR " +
        "(404 ENOREQ) snapshots found:false unless `strict` is set (then it " +
        "faults).",
      arguments: z.object({
        namespace: z
          .string()
          .optional()
          .describe(
            "Pagure namespace; defaults to the instance `namespace` (`rpms`)",
          ),
        repo: z
          .string()
          .describe("Pagure project (repo) name, e.g. `ceph`"),
        id: z
          .number()
          .int()
          .min(1)
          .describe("Pull-request number (>= 1)"),
        strict: z
          .boolean()
          .default(false)
          .describe(
            "Fault on a missing PR (404 ENOREQ) instead of snapshotting " +
              "found:false",
          ),
      }),
      execute: async (
        args: {
          namespace?: string;
          repo: string;
          id: number;
          strict?: boolean;
        } & Seams,
        context: ExecuteContext,
      ): Promise<ExecuteResult> => {
        const cfg = context.globalArgs;
        const namespace = args.namespace ?? cfg.namespace;
        context.logger.info(
          "Getting pull-request {ns}/{repo}#{id} on {host}",
          {
            ns: namespace,
            repo: args.repo,
            id: args.id,
            host: cfg.baseUrl,
          },
        );
        const snapshot = await fetchPullRequest(
          {
            baseUrl: cfg.baseUrl,
            namespace,
            repo: args.repo,
            id: args.id,
            strict: args.strict,
            userAgent: cfg.userAgent,
            now: args._now,
          },
          args._fetch ?? (globalThis.fetch as unknown as FetchLike),
        );
        context.logger.info(
          "PR {ns}/{repo}#{id}: found={found} merged={merged}",
          {
            ns: namespace,
            repo: args.repo,
            id: args.id,
            found: snapshot.found,
            merged: snapshot.merged ?? false,
          },
        );
        const handle = await context.writeResource(
          "pull-request",
          prInstanceName(namespace, args.repo, args.id),
          snapshot as unknown as Record<string, unknown>,
        );
        return { dataHandles: [handle] };
      },
    },
    create_issue: {
      description: "Open ONE Pagure issue (authenticated write): " +
        "`POST {baseUrl}/api/0/{namespace?}/{repo}/new_issue` with an " +
        "`Authorization: token <API_KEY>` header. dryRun=true (default) returns " +
        "the planned request WITHOUT calling the API; dryRun=false opens the " +
        "ticket and snapshots the created issue (id + full_url). Requires the " +
        "instance `token`; faults if it is absent. Captures the outcome as an " +
        "`issue` resource.",
      arguments: z.object({
        repo: z
          .string()
          .describe("Pagure project (repo) name, e.g. `fedora-infrastructure`"),
        title: z.string().min(1).describe("Issue title"),
        content: z
          .string()
          .min(1)
          .describe("Issue body (markdown); sent as Pagure's `issue_content`"),
        namespace: z
          .string()
          .optional()
          .describe(
            "Pagure namespace; defaults to the instance `namespace`. Pass an " +
              "empty string for a top-level project like `fedora-infrastructure`.",
          ),
        private: z
          .boolean()
          .default(false)
          .describe("Open the ticket as private"),
        dryRun: z
          .boolean()
          .default(true)
          .describe(
            "true (default): plan only, no API call (snapshots `would-create`). " +
              "false: actually open the ticket (snapshots `created`).",
          ),
      }),
      execute: async (
        args: {
          repo: string;
          title: string;
          content: string;
          namespace?: string;
          private?: boolean;
          dryRun?: boolean;
        } & Seams,
        context: ExecuteContext,
      ): Promise<ExecuteResult> => {
        const cfg = context.globalArgs;
        const rawNs = args.namespace ?? cfg.namespace;
        const namespace = rawNs && rawNs.length > 0 ? rawNs : undefined;
        const isPrivate = args.private ?? false;
        const dryRun = args.dryRun ?? true;

        context.logger.info(
          "create_issue {ns}/{repo} on {host} (dryRun={dryRun})",
          {
            ns: namespace ?? "(none)",
            repo: args.repo,
            host: cfg.baseUrl,
            dryRun,
          },
        );

        let snapshot: IssueSnapshot;
        if (dryRun) {
          snapshot = IssueSnapshotSchema.parse({
            status: "would-create",
            namespace: namespace ?? null,
            repo: args.repo,
            host: normalizeBaseUrl(cfg.baseUrl),
            retrievedAt: (args._now ?? (() => new Date()))().toISOString(),
            dryRun: true,
            title: args.title,
            private: isPrivate,
          }) as IssueSnapshot;
          context.logger.info(
            "create_issue planned (dryRun) for {repo}: would open a ticket " +
              "titled {title}",
            { repo: args.repo, title: args.title },
          );
        } else {
          if (!cfg.token) {
            throw new Error(
              "create_issue (dryRun=false) requires a `token` global argument " +
                '(a Pagure API key with the "Create a new ticket" ACL); this ' +
                "instance has none.",
            );
          }
          snapshot = await createIssue(
            {
              baseUrl: cfg.baseUrl,
              namespace,
              repo: args.repo,
              title: args.title,
              content: args.content,
              token: cfg.token,
              isPrivate,
              userAgent: cfg.userAgent,
              now: args._now,
            },
            args._fetch ?? (globalThis.fetch as unknown as FetchLike),
          );
          context.logger.info(
            "create_issue opened {repo} ticket #{id}: {url}",
            {
              repo: args.repo,
              id: snapshot.id ?? -1,
              url: snapshot.url ?? "(none)",
            },
          );
        }

        const handle = await context.writeResource(
          "issue",
          issueInstanceName(namespace, args.repo, snapshot.id),
          snapshot as unknown as Record<string, unknown>,
        );
        return { dataHandles: [handle] };
      },
    },
  },
  upgrades: [
    {
      toVersion: "2027.01.01.1",
      description:
        "License/docs/packaging update; `token` global argument now marked " +
        "sensitive; resource instance names are now entity-derived " +
        "(`pr-<namespace>-<repo>-<id>`, `issue-[<namespace>-]<repo>-<id>`, " +
        "`issue-plan-[<namespace>-]<repo>`) instead of the fixed literals " +
        '"pull-request"/"issue". No globalArguments or resource-schema ' +
        "changes; stored attributes are unchanged.",
      upgradeAttributes: (
        old: Record<string, unknown>,
      ): Record<string, unknown> => old,
    },
  ],
};
