import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CookieJar,
  HttpStatusError,
  ResponseTooLargeError,
  UnsafeUrlError,
  safeFetchText,
} from "../src/http.js";

describe("safeFetchText security and retry guarantees", () => {
  it("blocks non-HTTPS and disallowed redirect target hosts (SSRF protection)", async () => {
    await assert.rejects(
      () =>
        safeFetchText("http://tenders.etimad.sa/api", {
          allowedHosts: ["tenders.etimad.sa"],
          fetchImpl: async () => new Response("ok"),
        }),
      UnsafeUrlError,
    );

    await assert.rejects(
      () =>
        safeFetchText("https://tenders.etimad.sa/start", {
          allowedHosts: ["tenders.etimad.sa"],
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: "https://169.254.169.254/latest/meta-data/" },
            }),
        }),
      UnsafeUrlError,
    );
  });

  it("enforces the response byte size cap both via Content-Length and streaming", async () => {
    await assert.rejects(
      () =>
        safeFetchText("https://example.test/huge-header", {
          allowedHosts: ["example.test"],
          maxBytes: 100,
          fetchImpl: async () => new Response("x".repeat(200), { headers: { "content-length": "200" } }),
        }),
      ResponseTooLargeError,
    );

    await assert.rejects(
      () =>
        safeFetchText("https://example.test/huge-stream", {
          allowedHosts: ["example.test"],
          maxBytes: 50,
          fetchImpl: async () => new Response("a".repeat(120)),
        }),
      ResponseTooLargeError,
    );
  });

  it("retries 429 honoring Retry-After, fails fast on 404, and persists cookies across requests", async () => {
    const slept: number[] = [];
    const seenCookies: string[] = [];
    let calls = 0;
    const jar = new CookieJar();

    const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      calls += 1;
      const url = String(input);
      const headers = new Headers(init?.headers);
      seenCookies.push(headers.get("cookie") ?? "");

      if (url.endsWith("/rate-limited")) {
        if (calls === 1) {
          return new Response("slow down", {
            status: 429,
            headers: { "retry-after": "3", "set-cookie": "TS_COOKIE=abc123; Path=/" },
          });
        }
        return new Response("ok", { status: 200 });
      }
      return new Response("missing", { status: 404 });
    };

    const res = await safeFetchText("https://example.test/rate-limited", {
      allowedHosts: ["example.test"],
      cookieJar: jar,
      baseDelayMs: 100,
      jitter: false,
      fetchImpl,
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
    });
    assert.equal(res.text, "ok");
    assert.deepEqual(slept, [3000]);
    assert.equal(seenCookies[1], "TS_COOKIE=abc123");

    await assert.rejects(
      () =>
        safeFetchText("https://example.test/not-found", {
          allowedHosts: ["example.test"],
          baseDelayMs: 100,
          jitter: false,
          fetchImpl,
          sleepImpl: async (ms) => {
            slept.push(ms);
          },
        }),
      (err: unknown) => err instanceof HttpStatusError && err.status === 404,
    );
    assert.equal(calls, 3); // 2 for /rate-limited + 1 (no retries) for /not-found
  });

  it("turns location-less 3xx into HttpStatusError and strips Content-Type on POST->GET redirects", async () => {
    await assert.rejects(
      () =>
        safeFetchText("https://example.test/no-loc", {
          allowedHosts: ["example.test"],
          maxAttempts: 1,
          fetchImpl: async () => new Response("moved", { status: 302 }),
        }),
      (err: unknown) => err instanceof HttpStatusError && err.status === 302,
    );

    let secondHeaders: Headers | null = null;
    let secondMethod = "";
    const res = await safeFetchText("https://example.test/post-redirect", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "a=1",
      allowedHosts: ["example.test"],
      fetchImpl: async (input, init) => {
        if (String(input).endsWith("/post-redirect")) {
          return new Response(null, { status: 302, headers: { location: "https://example.test/target" } });
        }
        secondMethod = init?.method ?? "GET";
        secondHeaders = new Headers(init?.headers);
        return new Response("done", { status: 200 });
      },
    });
    assert.equal(res.text, "done");
    assert.equal(secondMethod, "GET");
    assert.equal(secondHeaders!.get("content-type"), null);
  });
});
