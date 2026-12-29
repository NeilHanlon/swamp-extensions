import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  classify,
  type ClientConfig,
  VonUnreachableError,
} from "./systemone.ts";

const CFG: ClientConfig = {
  baseUrl: "http://von.test",
  model: "von-1.3.0",
  timeoutMs: 1000,
  maxRetries: 2,
};

interface Capture {
  url: string;
  init: RequestInit;
  body: unknown;
}

/** Install a mock fetch; returns captured calls + a restore(). */
function mockFetch(
  handler: (
    call: number,
    signal: AbortSignal | null,
  ) => Response | Promise<Response>,
) {
  const calls: Capture[] = [];
  const original = globalThis.fetch;
  let n = 0;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const i = n++;
    calls.push({
      url: String(url),
      init: init ?? {},
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    return Promise.resolve(handler(i, init?.signal ?? null));
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

const okBody = {
  answers: {
    domain: { choice: "baby", probabilities: { baby: 0.9 }, confidence: 0.9 },
  },
};

const questions = {
  domain: {
    type: "choice" as const,
    instructions: "pick the domain",
    criteria: { baby: "infant care", other: "noise" },
  },
};

Deno.test("POSTs the correct body to /v1/systemone and parses the answer", async () => {
  const { calls, restore } = mockFetch(() =>
    new Response(JSON.stringify(okBody), { status: 200 })
  );
  try {
    const answers = await classify(CFG, "changed a wet diaper", questions);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].url, "http://von.test/v1/systemone");
    const body = calls[0].body as Record<string, unknown>;
    assertEquals(body.model, "von-1.3.0");
    assertEquals(body.state, "changed a wet diaper");
    const q = body.questions as Record<
      string,
      { criteria: Record<string, string> }
    >;
    assert("other" in q.domain.criteria, "every question carries `other`");
    assertEquals(answers.domain.choice, "baby");
    assertEquals(answers.domain.confidence, 0.9);
  } finally {
    restore();
  }
});

Deno.test("no Authorization header when apiKey is unset", async () => {
  const { calls, restore } = mockFetch(() =>
    new Response(JSON.stringify(okBody), { status: 200 })
  );
  try {
    await classify(CFG, "x", questions);
    const headers = calls[0].init.headers as Record<string, string>;
    assert(!("Authorization" in headers));
  } finally {
    restore();
  }
});

Deno.test("sends Authorization: Bearer when apiKey is set", async () => {
  const { calls, restore } = mockFetch(() =>
    new Response(JSON.stringify(okBody), { status: 200 })
  );
  try {
    await classify({ ...CFG, apiKey: "sk-test" }, "x", questions);
    const headers = calls[0].init.headers as Record<string, string>;
    assertEquals(headers["Authorization"], "Bearer sk-test");
  } finally {
    restore();
  }
});

Deno.test("retries a 5xx (Retry-After honored) then succeeds", async () => {
  const { calls, restore } = mockFetch((i) =>
    i === 0
      ? new Response("boom", { status: 503, headers: { "Retry-After": "0" } })
      : new Response(JSON.stringify(okBody), { status: 200 })
  );
  try {
    const answers = await classify(CFG, "x", questions);
    assertEquals(calls.length, 2);
    assertEquals(answers.domain.choice, "baby");
  } finally {
    restore();
  }
});

Deno.test("retries a 429 (Retry-After honored) then succeeds", async () => {
  const { calls, restore } = mockFetch((i) =>
    i === 0
      ? new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "0" },
      })
      : new Response(JSON.stringify(okBody), { status: 200 })
  );
  try {
    await classify(CFG, "x", questions);
    assertEquals(calls.length, 2);
  } finally {
    restore();
  }
});

Deno.test("throws VonUnreachableError after exhausting retries on 5xx", async () => {
  const { calls, restore } = mockFetch(() =>
    new Response("boom", { status: 500, headers: { "Retry-After": "0" } })
  );
  try {
    await assertRejects(
      () => classify(CFG, "x", questions),
      VonUnreachableError,
    );
    assertEquals(calls.length, 3); // 1 + maxRetries(2)
  } finally {
    restore();
  }
});

Deno.test("a non-429 4xx is terminal (no retry) -> VonUnreachableError", async () => {
  const { calls, restore } = mockFetch(() =>
    new Response("bad", { status: 400 })
  );
  try {
    await assertRejects(
      () => classify(CFG, "x", questions),
      VonUnreachableError,
    );
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("an unparseable 200 body is terminal -> VonUnreachableError", async () => {
  const { calls, restore } = mockFetch(() =>
    new Response("not json", { status: 200 })
  );
  try {
    await assertRejects(
      () => classify(CFG, "x", questions),
      VonUnreachableError,
    );
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("a per-attempt timeout (abort) retries, then VonUnreachableError", async () => {
  // Each attempt hangs until its AbortController fires, then rejects like fetch.
  const { calls, restore } = mockFetch((_i, signal) =>
    new Promise<Response>((_resolve, reject) => {
      if (signal) {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
        );
      }
    })
  );
  try {
    await assertRejects(
      () => classify({ ...CFG, timeoutMs: 20, maxRetries: 1 }, "x", questions),
      VonUnreachableError,
    );
    assertEquals(calls.length, 2); // 1 + maxRetries(1)
  } finally {
    restore();
  }
});
