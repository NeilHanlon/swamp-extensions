/**
 * Unit tests for the `@kneel/pagure` pull-request read primitive
 * (`pagure.ts`).
 *
 * Offline and dependency-free: the network seam is an injected {@link FetchLike}
 * that records the outgoing request and returns a canned Response. No network at
 * test time - run with `deno test pagure_test.ts` (no net
 * permission needed).
 *
 * Fixtures are trimmed public Fedora PR JSON (only the fields the tests assert).
 * FAS logins like `kkeithle` are public Fedora Account System record, already
 * published on the live forge - not personal data to scrub (design section 7).
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  createIssue,
  type CreateIssueOpts,
  type FetchLike,
  fetchPullRequest,
  issueInstanceName,
  model,
  newIssueUrl,
  prInstanceName,
  type PullRequestOpts,
  VERSION,
} from "./pagure.ts";

const BASE = "https://src.fedoraproject.org";

/** Fixed clock seam so `retrievedAt` is deterministic in tests. */
const FIXED_AT = "2026-11-06T12:00:00.000Z";
const FIXED_CLOCK = () => new Date(FIXED_AT);

// --------------------------------------------------------------------------
// Fixtures (trimmed to asserted fields; public Fedora PR JSON)
// --------------------------------------------------------------------------

/** A merged PR (rpms/ceph/pull-request/27): status "Merged". */
const MERGED_PR = {
  id: 27,
  uid: "merged-uid-ceph-27",
  title: "grpc 1.75.1 rebuild",
  status: "Merged",
  branch: "rawhide",
  branch_from: "grpc-1.75.1-rebuild",
  closed_by: { name: "kkeithle" },
  closed_at: "1730800000",
  date_created: "1730700000",
  last_updated: "1730800000",
  full_url: "https://src.fedoraproject.org/rpms/ceph/pull-request/27",
  // Mergeability preview - must NOT be read as the merge signal.
  cached_merge_status: "NO_CHANGE",
};

/**
 * THE TRAP fixture (rpms/buildbox/pull-request/27): status "Open" with
 * cached_merge_status "MERGE" - mergeable but NOT merged.
 */
const OPEN_MERGEABLE_PR = {
  id: 27,
  uid: "open-uid-buildbox-27",
  title: "buildbox autorelease bump",
  status: "Open",
  branch: "rawhide",
  branch_from: "grpc-1.75.1-rebuild",
  closed_by: null,
  closed_at: null,
  date_created: "1730700000",
  last_updated: "1730700500",
  full_url: "https://src.fedoraproject.org/rpms/buildbox/pull-request/27",
  cached_merge_status: "MERGE",
};

/** Pagure's "Pull-Request not found" 404 body. */
const ENOREQ_BODY = {
  error: "Pull-Request not found",
  error_code: "ENOREQ",
};

// --------------------------------------------------------------------------
// Injected-fetch harness (records the request, returns a canned Response)
// --------------------------------------------------------------------------

interface CapturedReq {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body?: string;
}

interface CannedResponse {
  status?: number;
  statusText?: string;
  body: string;
}

/** A recording {@link FetchLike} driven by a per-request handler. */
function recordingFetch(
  handler: (req: CapturedReq, n: number) => CannedResponse,
): { fetch: FetchLike; calls: CapturedReq[] } {
  const calls: CapturedReq[] = [];
  const f: FetchLike = (input, init) => {
    const req: CapturedReq = {
      url: input,
      method: init?.method,
      headers: init?.headers ?? {},
      body: init?.body,
    };
    calls.push(req);
    const r = handler(req, calls.length - 1);
    const status = r.status ?? 200;
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      statusText: r.statusText ?? "OK",
      text: () => Promise.resolve(r.body),
    });
  };
  return { fetch: f, calls };
}

function baseOpts(over: Partial<PullRequestOpts> = {}): PullRequestOpts {
  return {
    baseUrl: BASE,
    namespace: "rpms",
    repo: "ceph",
    id: 27,
    ...over,
  };
}

// --------------------------------------------------------------------------
// 200 - merged
// --------------------------------------------------------------------------

Deno.test("merged PR: status Merged -> merged:true, closedBy, branchFrom", async () => {
  const { fetch } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  const snap = await fetchPullRequest(baseOpts({ now: FIXED_CLOCK }), fetch);
  assertEquals(snap.found, true);
  assertEquals(snap.status, "Merged");
  assertEquals(snap.merged, true);
  assertEquals(snap.closedBy, "kkeithle");
  assertEquals(snap.branchTo, "rawhide");
  assertEquals(snap.branchFrom, "grpc-1.75.1-rebuild");
  assertEquals(snap.namespace, "rpms");
  assertEquals(snap.repo, "ceph");
  assertEquals(snap.id, 27);
  // Provenance stamped on a found:true snapshot.
  assertEquals(snap.host, BASE);
  assertEquals(snap.retrievedAt, FIXED_AT);
});

// --------------------------------------------------------------------------
// THE TRAP - open but mergeable
// --------------------------------------------------------------------------

Deno.test("THE TRAP: Open + cached_merge_status MERGE -> merged:FALSE, mergeable MERGE", async () => {
  const { fetch } = recordingFetch(() => ({
    body: JSON.stringify(OPEN_MERGEABLE_PR),
  }));
  const snap = await fetchPullRequest(
    baseOpts({ repo: "buildbox" }),
    fetch,
  );
  assertEquals(snap.found, true);
  assertEquals(snap.status, "Open");
  // mergeable must NOT read as merged.
  assertEquals(snap.merged, false);
  assertEquals(snap.mergeable, "MERGE");
  assertEquals(snap.closedBy, null);
  assertEquals(snap.closedAt, null);
});

// --------------------------------------------------------------------------
// 404 ENOREQ - non-strict found:false vs strict throw
// --------------------------------------------------------------------------

Deno.test("404 ENOREQ, strict:false -> found:false snapshot with coordinates", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 404,
    statusText: "NOT FOUND",
    body: JSON.stringify(ENOREQ_BODY),
  }));
  const snap = await fetchPullRequest(
    baseOpts({ repo: "nope", id: 9999, strict: false, now: FIXED_CLOCK }),
    fetch,
  );
  assertEquals(snap.found, false);
  assertEquals(snap.namespace, "rpms");
  assertEquals(snap.repo, "nope");
  assertEquals(snap.id, 9999);
  // No PR detail on a found:false snapshot.
  assertEquals(snap.status, undefined);
  assertEquals(snap.merged, undefined);
  // A found:false snapshot still parses cleanly AND carries provenance.
  assertEquals(snap.host, BASE);
  assertEquals(snap.retrievedAt, FIXED_AT);
});

Deno.test("404 ENOREQ, strict:true -> throws with status + URL", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 404,
    statusText: "NOT FOUND",
    body: JSON.stringify(ENOREQ_BODY),
  }));
  const err = await assertRejects(
    () =>
      fetchPullRequest(
        baseOpts({ repo: "nope", id: 9999, strict: true }),
        fetch,
      ),
    Error,
    "404",
  );
  assertStringIncludes(
    err.message,
    `${BASE}/api/0/rpms/nope/pull-request/9999`,
  );
});

// --------------------------------------------------------------------------
// Malformed / 500 - both throw with status + URL
// --------------------------------------------------------------------------

Deno.test("200 with non-JSON body -> throws with status + URL", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 200,
    body: "<html>proxy error, not json</html>",
  }));
  const err = await assertRejects(
    () => fetchPullRequest(baseOpts(), fetch),
    Error,
    "200",
  );
  assertStringIncludes(err.message, `${BASE}/api/0/rpms/ceph/pull-request/27`);
});

Deno.test("500 -> throws with status + URL", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 500,
    statusText: "INTERNAL SERVER ERROR",
    body: "upstream exploded",
  }));
  const err = await assertRejects(
    () => fetchPullRequest(baseOpts(), fetch),
    Error,
    "500",
  );
  assertStringIncludes(err.message, `${BASE}/api/0/rpms/ceph/pull-request/27`);
});

// --------------------------------------------------------------------------
// URL construction + headers (no Authorization ever)
// --------------------------------------------------------------------------

Deno.test("URL: namespace default from instance, Accept + User-Agent, no Authorization", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  await fetchPullRequest(
    baseOpts({ namespace: "rpms", userAgent: "@kneel/pagure/test" }),
    fetch,
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "GET");
  assertEquals(calls[0].url, `${BASE}/api/0/rpms/ceph/pull-request/27`);
  assertEquals(calls[0].headers["Accept"], "application/json");
  assertEquals(calls[0].headers["User-Agent"], "@kneel/pagure/test");
  // No auth header is ever set - these reads are anonymous.
  assert(
    !("Authorization" in calls[0].headers),
    "no Authorization header on an anonymous read",
  );
});

Deno.test("URL: explicit namespace override is used", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  await fetchPullRequest(
    baseOpts({ namespace: "forks", repo: "ceph", id: 27 }),
    fetch,
  );
  assertEquals(calls[0].url, `${BASE}/api/0/forks/ceph/pull-request/27`);
});

Deno.test("URL: baseUrl trailing slash is normalized", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  await fetchPullRequest(
    baseOpts({ baseUrl: `${BASE}/` }),
    fetch,
  );
  assertEquals(calls[0].url, `${BASE}/api/0/rpms/ceph/pull-request/27`);
});

// --------------------------------------------------------------------------
// retrievedAt default clock (ISO-8601) when no clock seam is injected
// --------------------------------------------------------------------------

Deno.test("provenance: default clock stamps an ISO-8601 retrievedAt", async () => {
  const { fetch } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  const snap = await fetchPullRequest(baseOpts(), fetch);
  assertEquals(snap.host, BASE);
  // No injected clock -> real `new Date()`, assert ISO-8601 shape.
  assert(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(snap.retrievedAt),
    `retrievedAt should be ISO-8601, got: ${snap.retrievedAt}`,
  );
});

// --------------------------------------------------------------------------
// Pure fn is authoritative: a bad upstream type is rejected by the schema
// --------------------------------------------------------------------------

Deno.test("200 with a NUMERIC date_created -> fetchPullRequest throws (zod), not a type-lie", async () => {
  // A faithful-looking 200 body, except date_created is a NUMBER (epoch int)
  // rather than the string the schema promises. The pure fn must reject it.
  const BAD = { ...MERGED_PR, date_created: 1730700000 };
  const { fetch } = recordingFetch(() => ({ body: JSON.stringify(BAD) }));
  await assertRejects(
    () => fetchPullRequest(baseOpts(), fetch),
    Error,
  );
});

// --------------------------------------------------------------------------
// Network-error branch: a rejecting FetchLike -> throw with the URL
// --------------------------------------------------------------------------

Deno.test("network error (fetch rejects) -> throws with the request URL", async () => {
  const failing: FetchLike = () => Promise.reject(new Error("ECONNREFUSED"));
  const err = await assertRejects(
    () => fetchPullRequest(baseOpts(), failing),
    Error,
    "network error",
  );
  assertStringIncludes(err.message, `${BASE}/api/0/rpms/ceph/pull-request/27`);
  assertStringIncludes(err.message, "ECONNREFUSED");
});

// --------------------------------------------------------------------------
// Non-ENOREQ 404 (e.g. ENOPROJECT): fail-loud even with strict:false
// --------------------------------------------------------------------------

Deno.test("404 ENOPROJECT (not ENOREQ), strict:false -> STILL throws (missing/typo'd repo is fail-loud)", async () => {
  // Only a 404 whose body is ENOREQ maps to found:false; any other 404 - here
  // ENOPROJECT for a repo that does not exist - must fail loud so a bad repo
  // coordinate is never silently read as "no PR".
  const ENOPROJECT_BODY = {
    error: "Project not found",
    error_code: "ENOPROJECT",
  };
  const { fetch } = recordingFetch(() => ({
    status: 404,
    statusText: "NOT FOUND",
    body: JSON.stringify(ENOPROJECT_BODY),
  }));
  const err = await assertRejects(
    () =>
      fetchPullRequest(
        baseOpts({ repo: "typod-repo", id: 1, strict: false }),
        fetch,
      ),
    Error,
    "404",
  );
  assertStringIncludes(
    err.message,
    `${BASE}/api/0/rpms/typod-repo/pull-request/1`,
  );
});

// --------------------------------------------------------------------------
// Execute layer: drive model.methods.pull_request.execute against a fake
// context (mock writeResource), mirroring koji_test.ts.
// --------------------------------------------------------------------------

interface WriteCall {
  specName: string;
  name: string;
  data: Record<string, unknown>;
}

/** Minimal stub ExecuteContext backed by a capturing writeResource. */
function fakeContext(
  globalArgs: {
    baseUrl: string;
    namespace: string;
    userAgent: string;
    token?: string;
  },
) {
  const writes: WriteCall[] = [];
  const noop = (_m: string, _p?: Record<string, unknown>) => {};
  const context = {
    globalArgs,
    logger: { info: noop },
    writeResource: (
      specName: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      writes.push({ specName, name, data });
      return Promise.resolve({ name });
    },
    // deno-lint-ignore no-explicit-any
  } as any;
  return { context, writes };
}

const GLOBAL_ARGS = {
  baseUrl: BASE,
  namespace: "rpms",
  userAgent: "@kneel/pagure/exec-test",
};

Deno.test("execute: namespace defaults to instance; UA threaded; saves one pull-request handle; found:true payload", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  const { context, writes } = fakeContext(GLOBAL_ARGS);
  const result = await model.methods.pull_request.execute(
    // method omits namespace -> must default to the instance "rpms".
    { repo: "ceph", id: 27, _fetch: fetch, _now: FIXED_CLOCK },
    context,
  );

  // namespace defaulted into the request URL; UA threaded from globalArgs.
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, `${BASE}/api/0/rpms/ceph/pull-request/27`);
  assertEquals(calls[0].headers["User-Agent"], "@kneel/pagure/exec-test");

  // Saved under the "pull-request" spec with an entity-ID instance name
  // derived from the request coordinates; one handle returned.
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "pull-request");
  assertEquals(writes[0].name, "pr-rpms-ceph-27");
  assertEquals(result.dataHandles.length, 1);
  assertEquals(result.dataHandles[0], { name: "pr-rpms-ceph-27" });

  // Saved payload matches the found:true snapshot shape (incl. provenance).
  const data = writes[0].data;
  assertEquals(data.found, true);
  assertEquals(data.status, "Merged");
  assertEquals(data.merged, true);
  assertEquals(data.namespace, "rpms");
  assertEquals(data.repo, "ceph");
  assertEquals(data.id, 27);
  assertEquals(data.host, BASE);
  assertEquals(data.retrievedAt, FIXED_AT);
});

Deno.test("execute: explicit namespace override is used in the request + payload", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  const { context, writes } = fakeContext(GLOBAL_ARGS);
  await model.methods.pull_request.execute(
    {
      namespace: "forks",
      repo: "ceph",
      id: 27,
      _fetch: fetch,
      _now: FIXED_CLOCK,
    },
    context,
  );
  assertEquals(calls[0].url, `${BASE}/api/0/forks/ceph/pull-request/27`);
  assertEquals(writes[0].data.namespace, "forks");
  // The namespace override flows into the instance name too.
  assertEquals(writes[0].name, "pr-forks-ceph-27");
});

Deno.test("execute: strict threaded through -> a 404 ENOREQ with strict:true rejects, no snapshot saved", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 404,
    statusText: "NOT FOUND",
    body: JSON.stringify(ENOREQ_BODY),
  }));
  const { context, writes } = fakeContext(GLOBAL_ARGS);
  await assertRejects(
    () =>
      model.methods.pull_request.execute(
        {
          repo: "nope",
          id: 9999,
          strict: true,
          _fetch: fetch,
          _now: FIXED_CLOCK,
        },
        context,
      ),
    Error,
    "404",
  );
  assertEquals(writes.length, 0);
});

Deno.test("execute: non-strict 404 ENOREQ saves a found:false payload (with provenance), one handle", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 404,
    statusText: "NOT FOUND",
    body: JSON.stringify(ENOREQ_BODY),
  }));
  const { context, writes } = fakeContext(GLOBAL_ARGS);
  const result = await model.methods.pull_request.execute(
    { repo: "nope", id: 9999, _fetch: fetch, _now: FIXED_CLOCK },
    context,
  );
  assertEquals(result.dataHandles.length, 1);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "pull-request");
  // A found:false snapshot still gets its entity-ID name (coordinates known).
  assertEquals(writes[0].name, "pr-rpms-nope-9999");
  const data = writes[0].data;
  assertEquals(data.found, false);
  assertEquals(data.namespace, "rpms");
  assertEquals(data.repo, "nope");
  assertEquals(data.id, 9999);
  assertEquals(data.status, undefined);
  assertEquals(data.host, BASE);
  assertEquals(data.retrievedAt, FIXED_AT);
});

// --------------------------------------------------------------------------
// create_issue (write) - pure primitive
// --------------------------------------------------------------------------

const PAGURE = "https://pagure.io";
const TOKEN = "s3cr3t-pagure-api-key";

/** Pagure new_issue success body (trimmed to asserted fields). */
const CREATED_ISSUE = {
  message: "Issue created",
  issue: {
    id: 42,
    title: "Grant merge access",
    status: "Open",
    full_url: "https://pagure.io/fedora-infrastructure/issue/42",
  },
};

function issueOpts(over: Partial<CreateIssueOpts> = {}): CreateIssueOpts {
  return {
    baseUrl: PAGURE,
    repo: "fedora-infrastructure",
    title: "Grant merge access",
    content: "Please grant write access.",
    token: TOKEN,
    ...over,
  };
}

Deno.test("newIssueUrl: top-level project omits the namespace segment", () => {
  assertEquals(
    newIssueUrl({ baseUrl: PAGURE, repo: "fedora-infrastructure" }),
    `${PAGURE}/api/0/fedora-infrastructure/new_issue`,
  );
  assertEquals(
    newIssueUrl({ baseUrl: PAGURE, namespace: "rpms", repo: "ceph" }),
    `${PAGURE}/api/0/rpms/ceph/new_issue`,
  );
  // empty-string namespace is treated as no namespace
  assertEquals(
    newIssueUrl({
      baseUrl: PAGURE,
      namespace: "",
      repo: "fedora-infrastructure",
    }),
    `${PAGURE}/api/0/fedora-infrastructure/new_issue`,
  );
});

Deno.test("createIssue: POST with auth header + urlencoded body; parses created snapshot", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  const snap = await createIssue(
    issueOpts({ userAgent: "@kneel/pagure/test", now: FIXED_CLOCK }),
    fetch,
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(calls[0].url, `${PAGURE}/api/0/fedora-infrastructure/new_issue`);
  // Auth header carries the token (the ONLY place it appears).
  assertEquals(calls[0].headers["Authorization"], `token ${TOKEN}`);
  assertEquals(
    calls[0].headers["Content-Type"],
    "application/x-www-form-urlencoded",
  );
  assertEquals(calls[0].headers["User-Agent"], "@kneel/pagure/test");
  // Body is urlencoded title + issue_content.
  const form = new URLSearchParams(calls[0].body ?? "");
  assertEquals(form.get("title"), "Grant merge access");
  assertEquals(form.get("issue_content"), "Please grant write access.");
  assertEquals(form.get("private"), null); // not private by default
  // Parsed snapshot.
  assertEquals(snap.status, "created");
  assertEquals(snap.dryRun, false);
  assertEquals(snap.id, 42);
  assertEquals(snap.url, "https://pagure.io/fedora-infrastructure/issue/42");
  assertEquals(snap.issueStatus, "Open");
  assertEquals(snap.namespace, null); // top-level project
  assertEquals(snap.repo, "fedora-infrastructure");
  assertEquals(snap.host, PAGURE);
  assertEquals(snap.retrievedAt, FIXED_AT);
});

Deno.test("createIssue: private=true adds private to the body", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  await createIssue(issueOpts({ isPrivate: true }), fetch);
  const form = new URLSearchParams(calls[0].body ?? "");
  assertEquals(form.get("private"), "true");
});

Deno.test("createIssue: namespaced project puts the namespace in the URL + snapshot", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  const snap = await createIssue(
    issueOpts({ namespace: "rpms", repo: "ceph" }),
    fetch,
  );
  assertEquals(calls[0].url, `${PAGURE}/api/0/rpms/ceph/new_issue`);
  assertEquals(snap.namespace, "rpms");
});

Deno.test("createIssue: 401 (bad/low-ACL token) throws with status + URL, token NEVER leaked", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 401,
    statusText: "UNAUTHORIZED",
    body: JSON.stringify({ error_code: "EINVALIDTOK" }),
  }));
  const err = await assertRejects(
    () => createIssue(issueOpts(), fetch),
    Error,
    "401",
  );
  assertStringIncludes(
    err.message,
    `${PAGURE}/api/0/fedora-infrastructure/new_issue`,
  );
  // The token must never appear in an error message.
  assert(
    !err.message.includes(TOKEN),
    "token must not leak into the error message",
  );
});

Deno.test("createIssue: success WITHOUT a numeric issue.id throws (no mislabeled snapshot)", async () => {
  // A contract-violating 200: Pagure reports success but the issue object has
  // no numeric id. Fail-loud, so no "created" record ever stores under the
  // rolling plan name where a later dryRun would overwrite it.
  const NO_ID = { message: "Issue created", issue: { title: "t" } };
  const { fetch } = recordingFetch(() => ({ body: JSON.stringify(NO_ID) }));
  const err = await assertRejects(
    () => createIssue(issueOpts(), fetch),
    Error,
    "without a numeric issue.id",
  );
  assertStringIncludes(
    err.message,
    `${PAGURE}/api/0/fedora-infrastructure/new_issue`,
  );
  assert(!err.message.includes(TOKEN), "token must not leak");
});

Deno.test("createIssue: 200 with a non-JSON body throws", async () => {
  const { fetch } = recordingFetch(() => ({
    status: 200,
    body: "<html>not json</html>",
  }));
  await assertRejects(() => createIssue(issueOpts(), fetch), Error, "non-JSON");
});

Deno.test("createIssue: network error throws with the request URL (token not leaked)", async () => {
  const failing: FetchLike = () => Promise.reject(new Error("ECONNREFUSED"));
  const err = await assertRejects(
    () => createIssue(issueOpts(), failing),
    Error,
    "network error",
  );
  assertStringIncludes(
    err.message,
    `${PAGURE}/api/0/fedora-infrastructure/new_issue`,
  );
  assert(!err.message.includes(TOKEN), "token must not leak");
});

// --------------------------------------------------------------------------
// create_issue - execute layer (dryRun gate, token requirement)
// --------------------------------------------------------------------------

const WRITE_ARGS = {
  baseUrl: PAGURE,
  namespace: "", // pagure.io top-level projects
  userAgent: "@kneel/pagure/exec-test",
  token: TOKEN,
};

Deno.test("execute create_issue: dryRun default -> NO API call, saves a would-create issue", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  const { context, writes } = fakeContext(WRITE_ARGS);
  const result = await model.methods.create_issue.execute(
    {
      repo: "fedora-infrastructure",
      title: "Grant merge access",
      content: "body",
      _fetch: fetch,
      _now: FIXED_CLOCK,
    },
    context,
  );
  // dryRun defaults true -> the API is never called. A plan has no ticket id
  // yet, so it stores deterministically per project (top-level: no namespace).
  assertEquals(calls.length, 0);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "issue");
  assertEquals(writes[0].name, "issue-plan-fedora-infrastructure");
  assertEquals(result.dataHandles[0], {
    name: "issue-plan-fedora-infrastructure",
  });
  const data = writes[0].data;
  assertEquals(data.status, "would-create");
  assertEquals(data.dryRun, true);
  assertEquals(data.repo, "fedora-infrastructure");
  assertEquals(data.namespace, null); // "" -> top-level
  assertEquals(data.id, undefined);
  assertEquals(data.host, PAGURE);
  assertEquals(data.retrievedAt, FIXED_AT);
});

Deno.test("execute create_issue: dryRun plan needs NO token", async () => {
  const { fetch, calls } = recordingFetch(() => ({ body: "{}" }));
  const { context, writes } = fakeContext({ ...WRITE_ARGS, token: undefined });
  await model.methods.create_issue.execute(
    { repo: "fedora-infrastructure", title: "t", content: "b", _fetch: fetch },
    context,
  );
  assertEquals(calls.length, 0);
  assertEquals(writes[0].data.status, "would-create");
});

Deno.test("execute create_issue: dryRun=false POSTs and saves a created issue", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  const { context, writes } = fakeContext(WRITE_ARGS);
  await model.methods.create_issue.execute(
    {
      repo: "fedora-infrastructure",
      title: "Grant merge access",
      content: "body",
      dryRun: false,
      _fetch: fetch,
      _now: FIXED_CLOCK,
    },
    context,
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].method, "POST");
  assertEquals(calls[0].headers["Authorization"], `token ${TOKEN}`);
  assertEquals(writes[0].data.status, "created");
  assertEquals(writes[0].data.id, 42);
  // A created ticket stores under its entity-ID name.
  assertEquals(writes[0].name, "issue-fedora-infrastructure-42");
});

Deno.test("execute create_issue: dryRun=false with NO token rejects, saves nothing", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  const { context, writes } = fakeContext({ ...WRITE_ARGS, token: undefined });
  await assertRejects(
    () =>
      model.methods.create_issue.execute(
        {
          repo: "fedora-infrastructure",
          title: "t",
          content: "b",
          dryRun: false,
          _fetch: fetch,
        },
        context,
      ),
    Error,
    "token",
  );
  assertEquals(calls.length, 0);
  assertEquals(writes.length, 0);
});

Deno.test("execute create_issue: explicit namespace override is used in the request", async () => {
  const { fetch, calls } = recordingFetch(() => ({
    body: JSON.stringify(CREATED_ISSUE),
  }));
  const { context, writes } = fakeContext(WRITE_ARGS);
  await model.methods.create_issue.execute(
    {
      namespace: "rpms",
      repo: "ceph",
      title: "t",
      content: "b",
      dryRun: false,
      _fetch: fetch,
    },
    context,
  );
  assertEquals(calls[0].url, `${PAGURE}/api/0/rpms/ceph/new_issue`);
  // Namespaced projects carry the namespace segment in the instance name.
  assertEquals(writes[0].name, "issue-rpms-ceph-42");
});

// --------------------------------------------------------------------------
// Version single-sourcing: model.version derives from the VERSION const
// --------------------------------------------------------------------------

Deno.test("model.version derives from VERSION (single source, no duplicated literal)", () => {
  // Identity-based on purpose: a future bump edits VERSION once and this test
  // never needs touching; only a reintroduced second literal can fail it.
  assertEquals(model.version, VERSION);
  // CalVer shape: YYYY.MM.DD.N
  assert(
    /^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(VERSION),
    `VERSION should be CalVer YYYY.MM.DD.N, got: ${VERSION}`,
  );
  // The upgrades chain ends at the current version.
  const last = model.upgrades[model.upgrades.length - 1];
  assertEquals(last.toVersion, VERSION);
});

// --------------------------------------------------------------------------
// Entity-ID instance naming: distinct entities never overwrite each other
// --------------------------------------------------------------------------

Deno.test("instance names: distinct PRs produce distinct names; slugs are sanitized", () => {
  assertEquals(prInstanceName("rpms", "ceph", 27), "pr-rpms-ceph-27");
  assert(
    prInstanceName("rpms", "ceph", 27) !== prInstanceName("rpms", "ceph", 28),
    "different PR ids must not share an instance name",
  );
  assert(
    prInstanceName("rpms", "ceph", 27) !==
      prInstanceName("rpms", "buildbox", 27),
    "different repos must not share an instance name",
  );
  // Hostile characters collapse to `_` and never leak into the name.
  assertEquals(
    prInstanceName("rpms", "weird/repo name!", 3),
    "pr-rpms-weird_repo_name-3",
  );
  // Issue names: entity-ID when created, per-project plan name on dryRun,
  // namespace segment omitted for top-level projects.
  assertEquals(
    issueInstanceName(undefined, "fedora-infrastructure", 42),
    "issue-fedora-infrastructure-42",
  );
  assertEquals(issueInstanceName("rpms", "ceph", 42), "issue-rpms-ceph-42");
  assertEquals(
    issueInstanceName(undefined, "fedora-infrastructure"),
    "issue-plan-fedora-infrastructure",
  );
  assertEquals(issueInstanceName("rpms", "ceph"), "issue-plan-rpms-ceph");
});

Deno.test("execute: two different PRs write two different instances (no overwrite)", async () => {
  const { fetch } = recordingFetch(() => ({
    body: JSON.stringify(MERGED_PR),
  }));
  const { context, writes } = fakeContext(GLOBAL_ARGS);
  await model.methods.pull_request.execute(
    { repo: "ceph", id: 27, _fetch: fetch, _now: FIXED_CLOCK },
    context,
  );
  await model.methods.pull_request.execute(
    { repo: "ceph", id: 28, _fetch: fetch, _now: FIXED_CLOCK },
    context,
  );
  assertEquals(writes.length, 2);
  assertEquals(writes[0].name, "pr-rpms-ceph-27");
  assertEquals(writes[1].name, "pr-rpms-ceph-28");
  assert(writes[0].name !== writes[1].name);
});
