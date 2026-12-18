import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  CookieJar,
  DEFAULT_MAX_BYTES,
  HttpStatusError,
  ResponseTooLargeError,
  TooManyRedirectsError,
  UnsafeUrlError,
  safeFetchText,
  type FetchLike,
} from "../src/http.js";

/**
 * Start a real local HTTP server and return a FetchLike adapter that maps only
 * `https://allowed.test/...` to the local TCP socket while rejecting any attempt
 * by safeFetchText to reach an unexpected host or non-HTTPS scheme.
 */
async function withLocalServer(
  handler: http.RequestListener,
  run: (ctx: { fetchImpl: FetchLike; hits: string[] }) => Promise<void>,
): Promise<void> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const fetchImpl: FetchLike = async (input, init) => {
    const parsed = new URL(String(input));
    if (parsed.protocol !== "https:" || parsed.hostname !== "allowed.test") {
      throw new Error(`TEST GUARD: safeFetchText failed to block ${parsed.toString()} before fetch`);
    }
    const localUrl = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
    return fetch(localUrl, init);
  };

  try {
    await run({ fetchImpl, hits });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("safeFetchText against real local HTTP server", () => {
  it("follows multi-hop allowlisted redirects with cookies and blocks SSRF, HTTP downgrade, IP literals, and redirect loops", async () => {
    await withLocalServer(
      (req, res) => {
        if (req.url === "/hop1") {
          res.writeHead(302, {
            Location: "/hop2",
            "Set-Cookie": "SESSION=s1; Path=/; HttpOnly",
          });
          res.end();
          return;
        }
        if (req.url === "/hop2") {
          res.writeHead(301, {
            Location: "https://allowed.test/final",
            "Set-Cookie": "STAGE=s2; Path=/",
          });
          res.end();
          return;
        }
        if (req.url === "/final") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end(`cookie=${req.headers.cookie ?? ""}`);
          return;
        }
        if (req.url === "/ssrf-host") {
          res.writeHead(302, { Location: "https://evil.test/steal" });
          res.end();
          return;
        }
        if (req.url === "/ssrf-downgrade") {
          res.writeHead(302, { Location: "http://allowed.test/final" });
          res.end();
          return;
        }
        if (req.url === "/ssrf-ipv4") {
          res.writeHead(302, { Location: "https://169.254.169.254/latest/meta-data/" });
          res.end();
          return;
        }
        if (req.url === "/ssrf-ipv6") {
          res.writeHead(302, { Location: "https://[::1]/admin" });
          res.end();
          return;
        }
        if (req.url === "/ssrf-subdomain") {
          res.writeHead(302, { Location: "https://allowed.test.evil.com/final" });
          res.end();
          return;
        }
        if (req.url === "/loop") {
          res.writeHead(302, { Location: "/loop" });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end("not found");
      },
      async ({ fetchImpl, hits }) => {
        const jar = new CookieJar();
        const ok = await safeFetchText("https://allowed.test/hop1", {
          allowedHosts: ["allowed.test"],
          cookieJar: jar,
          fetchImpl,
        });
        assert.equal(ok.url, "https://allowed.test/final");
        assert.equal(ok.text, "cookie=SESSION=s1; STAGE=s2");

        for (const path of ["/ssrf-host", "/ssrf-downgrade", "/ssrf-ipv4", "/ssrf-ipv6", "/ssrf-subdomain"]) {
          await assert.rejects(
            () =>
              safeFetchText(`https://allowed.test${path}`, {
                allowedHosts: ["allowed.test"],
                maxAttempts: 3,
                fetchImpl,
              }),
            UnsafeUrlError,
            `Expected UnsafeUrlError for ${path}`,
          );
        }

        // Direct non-HTTPS and disallowed hosts must fail before any socket call.
        await assert.rejects(
          () => safeFetchText("http://allowed.test/final", { allowedHosts: ["allowed.test"], fetchImpl }),
          UnsafeUrlError,
        );

        const hitsBeforeLoop = hits.length;
        await assert.rejects(
          () =>
            safeFetchText("https://allowed.test/loop", {
              allowedHosts: ["allowed.test"],
              maxRedirects: 2,
              maxAttempts: 3,
              fetchImpl,
            }),
          TooManyRedirectsError,
        );
        // Must fail fast on TooManyRedirectsError without retrying across maxAttempts (1 initial + 2 redirects = 3 hits).
        assert.equal(hits.length - hitsBeforeLoop, 3);
      },
    );
  });

  it("aborts chunked responses exceeding the 5 MB streaming cap without retrying", async () => {
    let chunksSent = 0;
    await withLocalServer(
      (req, res) => {
        if (req.url === "/declared-large") {
          res.writeHead(200, { "Content-Length": String(DEFAULT_MAX_BYTES + 1024) });
          res.end();
          return;
        }
        // Chunked transfer with no Content-Length, streaming >5 MB.
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        const chunk = Buffer.alloc(256 * 1024, 0x61);
        const totalChunks = Math.ceil((DEFAULT_MAX_BYTES + 1024 * 1024) / chunk.length);
        let i = 0;
        const pump = (): void => {
          while (i < totalChunks && !res.destroyed) {
            i += 1;
            chunksSent += 1;
            if (!res.write(chunk)) {
              res.once("drain", pump);
              return;
            }
          }
          if (!res.destroyed) res.end();
        };
        pump();
      },
      async ({ fetchImpl, hits }) => {
        await assert.rejects(
          () =>
            safeFetchText("https://allowed.test/declared-large", {
              allowedHosts: ["allowed.test"],
              maxAttempts: 3,
              fetchImpl,
            }),
          ResponseTooLargeError,
        );
        assert.equal(hits.length, 1);

        await assert.rejects(
          () =>
            safeFetchText("https://allowed.test/stream-large", {
              allowedHosts: ["allowed.test"],
              maxAttempts: 3,
              fetchImpl,
            }),
          ResponseTooLargeError,
        );
        assert.equal(hits.length, 2);
        assert.ok(chunksSent > 0);
      },
    );
  });

  it("aborts when headers arrive immediately but the response body stream stalls past timeoutMs", async () => {
    await withLocalServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("headers-and-first-chunk");
        // Intentionally never call res.end() to simulate an upstream body stall.
      },
      async ({ fetchImpl }) => {
        const started = performance.now();
        await assert.rejects(
          () =>
            safeFetchText("https://allowed.test/stall", {
              allowedHosts: ["allowed.test"],
              timeoutMs: 120,
              maxAttempts: 1,
              fetchImpl,
            }),
          (err: unknown) => err instanceof Error && /timed out|abort/i.test(`${err.name} ${err.message}`),
        );
        const elapsed = performance.now() - started;
        assert.ok(elapsed < 1500, `Expected stalled body to abort promptly, took ${elapsed}ms`);
      },
    );
  });

  it("strips Content-Type and Content-Length on POST 302/303 redirects, preserves POST on 307, and rejects location-less 3xx", async () => {
    let capturedMethod = "";
    let capturedContentType: string | undefined;
    let capturedContentLength: string | undefined;
    let capturedBody = "";

    await withLocalServer(
      (req, res) => {
        if (req.url === "/post-303") {
          res.writeHead(303, { Location: "/landing" });
          res.end();
          return;
        }
        if (req.url === "/post-302") {
          res.writeHead(302, { Location: "/landing" });
          res.end();
          return;
        }
        if (req.url === "/post-307") {
          res.writeHead(307, { Location: "/landing" });
          res.end();
          return;
        }
        if (req.url === "/no-location") {
          res.writeHead(302, { "Content-Type": "text/plain" });
          res.end("moved without location");
          return;
        }
        if (req.url === "/landing") {
          capturedMethod = req.method ?? "";
          capturedContentType = req.headers["content-type"];
          capturedContentLength = req.headers["content-length"];
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            capturedBody = Buffer.concat(chunks).toString("utf8");
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("landed");
          });
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ fetchImpl }) => {
        for (const path of ["/post-303", "/post-302"]) {
          const payload = "key=value";
          const res = await safeFetchText(`https://allowed.test${path}`, {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Content-Length": String(Buffer.byteLength(payload)),
            },
            body: payload,
            allowedHosts: ["allowed.test"],
            fetchImpl,
          });
          assert.equal(res.text, "landed");
          assert.equal(capturedMethod, "GET", `Expected GET after ${path}`);
          assert.equal(capturedContentType, undefined, `Expected Content-Type stripped after ${path}`);
          assert.equal(capturedContentLength, undefined, `Expected Content-Length stripped after ${path}`);
          assert.equal(capturedBody, "");
        }

        const res307 = await safeFetchText("https://allowed.test/post-307", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"keep":true}',
          allowedHosts: ["allowed.test"],
          fetchImpl,
        });
        assert.equal(res307.text, "landed");
        assert.equal(capturedMethod, "POST");
        assert.equal(capturedContentType, "application/json");
        assert.equal(capturedBody, '{"keep":true}');

        await assert.rejects(
          () =>
            safeFetchText("https://allowed.test/no-location", {
              allowedHosts: ["allowed.test"],
              maxAttempts: 1,
              fetchImpl,
            }),
          (err: unknown) => err instanceof HttpStatusError && err.status === 302 && err.bodyText === "moved without location",
        );
      },
    );
  });

  it("honors Retry-After (seconds, HTTP-date, maxDelayMs cap), uses exponential backoff on 503, and isolates CookieJars", async () => {
    let rateHits = 0;
    let dateRateHits = 0;
    let flakyHits = 0;

    await withLocalServer(
      (req, res) => {
        if (req.url === "/retry-sec") {
          rateHits += 1;
          if (rateHits === 1) {
            res.writeHead(429, { "Retry-After": "99" });
            res.end("slow down");
            return;
          }
          res.writeHead(200);
          res.end("recovered-sec");
          return;
        }
        if (req.url === "/retry-date") {
          dateRateHits += 1;
          if (dateRateHits === 1) {
            const futureHttpDate = new Date(Date.now() + 4000).toUTCString();
            res.writeHead(429, { "Retry-After": futureHttpDate });
            res.end("slow down");
            return;
          }
          res.writeHead(200);
          res.end("recovered-date");
          return;
        }
        if (req.url === "/flaky-503") {
          flakyHits += 1;
          if (flakyHits < 3) {
            res.writeHead(503);
            res.end("unavailable");
            return;
          }
          res.writeHead(200);
          res.end("recovered-503");
          return;
        }
        if (req.url === "/set-cookie") {
          res.writeHead(200, { "Set-Cookie": ["A=1; Path=/", "B=2; Path=/"] });
          res.end("cookies-set");
          return;
        }
        if (req.url === "/echo-cookie") {
          res.writeHead(200);
          res.end(req.headers.cookie ?? "NONE");
          return;
        }
        res.writeHead(404);
        res.end("missing");
      },
      async ({ fetchImpl }) => {
        const sleptSec: number[] = [];
        const r1 = await safeFetchText("https://allowed.test/retry-sec", {
          allowedHosts: ["allowed.test"],
          maxDelayMs: 5000,
          jitter: false,
          fetchImpl,
          sleepImpl: async (ms) => {
            sleptSec.push(ms);
          },
        });
        assert.equal(r1.text, "recovered-sec");
        assert.deepEqual(sleptSec, [5000]); // 99s capped by maxDelayMs=5000

        const sleptDate: number[] = [];
        const r2 = await safeFetchText("https://allowed.test/retry-date", {
          allowedHosts: ["allowed.test"],
          maxDelayMs: 10_000,
          jitter: false,
          fetchImpl,
          sleepImpl: async (ms) => {
            sleptDate.push(ms);
          },
        });
        assert.equal(r2.text, "recovered-date");
        assert.equal(sleptDate.length, 1);
        assert.ok(sleptDate[0]! >= 1000 && sleptDate[0]! <= 5000, `Unexpected HTTP-date delay: ${sleptDate[0]}`);

        const slept503: number[] = [];
        const r3 = await safeFetchText("https://allowed.test/flaky-503", {
          allowedHosts: ["allowed.test"],
          baseDelayMs: 250,
          maxDelayMs: 5000,
          jitter: false,
          fetchImpl,
          sleepImpl: async (ms) => {
            slept503.push(ms);
          },
        });
        assert.equal(r3.text, "recovered-503");
        assert.deepEqual(slept503, [250, 500]); // exponential backoff

        // Cookie jar isolation: jarA receives cookies, jarB and jarless requests do not.
        const jarA = new CookieJar();
        const jarB = new CookieJar();
        await safeFetchText("https://allowed.test/set-cookie", {
          allowedHosts: ["allowed.test"],
          cookieJar: jarA,
          fetchImpl,
        });
        const fromA = await safeFetchText("https://allowed.test/echo-cookie", {
          allowedHosts: ["allowed.test"],
          cookieJar: jarA,
          fetchImpl,
        });
        const fromB = await safeFetchText("https://allowed.test/echo-cookie", {
          allowedHosts: ["allowed.test"],
          cookieJar: jarB,
          fetchImpl,
        });
        const fromNone = await safeFetchText("https://allowed.test/echo-cookie", {
          allowedHosts: ["allowed.test"],
          fetchImpl,
        });
        assert.equal(fromA.text, "A=1; B=2");
        assert.equal(fromB.text, "NONE");
        assert.equal(fromNone.text, "NONE");
      },
    );
  });

  it("redacts secrets from thrown HttpStatusError bodies/URLs and rethrown network errors", async () => {
    const secret = "123456:TOP_SECRET_BOT_TOKEN";

    await assert.rejects(
      () =>
        safeFetchText(`https://api.telegram.org/bot${secret}/sendMessage`, {
          allowedHosts: ["api.telegram.org"],
          maxAttempts: 1,
          secretToRedact: secret,
          fetchImpl: async () => new Response(`bad token ${secret} in request`, { status: 400 }),
        }),
      (err: unknown) => {
        assert.ok(err instanceof HttpStatusError);
        assert.ok(!err.message.includes(secret));
        assert.ok(!err.url.includes(secret));
        assert.ok(!err.bodyText.includes(secret));
        assert.ok(err.url.includes("[REDACTED]"));
        assert.ok(err.bodyText.includes("[REDACTED]"));
        return true;
      },
    );

    await assert.rejects(
      () =>
        safeFetchText(`https://api.telegram.org/bot${secret}/sendMessage`, {
          allowedHosts: ["api.telegram.org"],
          maxAttempts: 1,
          secretToRedact: secret,
          fetchImpl: async (input) => {
            throw new TypeError(`connect failed for ${String(input)}`);
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, "TypeError");
        assert.ok(!err.message.includes(secret));
        assert.ok(err.message.includes("[REDACTED]"));
        return true;
      },
    );
  });
});
