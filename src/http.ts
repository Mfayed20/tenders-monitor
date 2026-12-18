import type { Logger } from "./logger.js";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/120.0.0.0 Safari/537.36";

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB safety cap against oversized upstream payloads
export const DEFAULT_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_REDIRECTS = 5;
export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly bodyText: string,
    public readonly headers: Headers,
  ) {
    super(`HTTP ${status} for ${url}`);
    this.name = "HttpStatusError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(url: string, maxBytes: number) {
    super(`Response from ${url} exceeded ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

export class UnsafeUrlError extends Error {
  constructor(url: string, reason: string) {
    super(`Rejected URL (${reason}): ${url}`);
    this.name = "UnsafeUrlError";
  }
}

export class TooManyRedirectsError extends Error {
  constructor(url: string, maxRedirects: number) {
    super(`Exceeded maximum redirects (${maxRedirects}) for ${url}`);
    this.name = "TooManyRedirectsError";
  }
}

export class CookieJar {
  private readonly cookies = new Map<string, string>();

  storeFromHeaders(headers: Headers): void {
    const rawList = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const raw of rawList) {
      const pair = raw.split(";", 1)[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) {
        this.cookies.set(name, value);
      }
    }
  }

  toHeader(): string {
    if (this.cookies.size === 0) return "";
    const parts: string[] = [];
    for (const [name, value] of this.cookies) {
      parts.push(`${name}=${value}`);
    }
    return parts.join("; ");
  }
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  allowedHosts: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  retryableStatuses?: ReadonlySet<number>;
  cookieJar?: CookieJar;
  secretToRedact?: string;
  logger?: Logger;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface SafeFetchResult {
  url: string;
  status: number;
  headers: Headers;
  text: string;
}

export function redactSecret(text: string, secret?: string): string {
  if (!text || !secret) return text;
  return text.split(secret).join("[REDACTED]");
}

export function assertSafeHttpsUrl(rawUrl: string, allowedHosts: readonly string[], secret?: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), "invalid URL");
  }
  const normalizedHosts = allowedHosts.map((h) => h.toLowerCase());
  if (parsed.protocol !== "https:") {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), `scheme ${parsed.protocol} not allowed`);
  }
  if (!normalizedHosts.includes(parsed.hostname.toLowerCase())) {
    throw new UnsafeUrlError(redactSecret(rawUrl, secret), `host ${parsed.hostname} not in allowlist`);
  }
  return parsed;
}

export function retryAfterMs(headers: Headers, bodyText: string, maxDelayMs: number): number | null {
  const header = headers.get("retry-after");
  if (header) {
    const trimmed = header.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return Math.min(numeric * 1000, maxDelayMs);
    }
    const targetMs = Date.parse(trimmed);
    if (!Number.isNaN(targetMs)) {
      return Math.min(Math.max(0, targetMs - Date.now()), maxDelayMs);
    }
  }

  if (bodyText.startsWith("{")) {
    try {
      const parsed = JSON.parse(bodyText) as { parameters?: { retry_after?: unknown } };
      const retryAfter = Number(parsed?.parameters?.retry_after);
      if (Number.isFinite(retryAfter) && retryAfter >= 0) {
        return Math.min(retryAfter * 1000, maxDelayMs);
      }
    } catch {
      // ignore non-JSON body
    }
  }
  return null;
}

async function readTextCapped(response: Response, safeUrl: string, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(safeUrl, maxBytes);
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ResponseTooLargeError(safeUrl, maxBytes);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(safeUrl, maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchOnceWithSafeRedirects(url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRedirects = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  let currentUrl = url;
  let currentMethod = opts.method ?? "GET";
  let currentBody = opts.body;
  let currentHeaders: Record<string, string> = {
    "User-Agent": DEFAULT_USER_AGENT,
    ...opts.headers,
  };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const validated = assertSafeHttpsUrl(currentUrl, opts.allowedHosts, opts.secretToRedact);
    const headers: Record<string, string> = { ...currentHeaders };
    const cookieHeader = opts.cookieJar?.toHeader();
    if (cookieHeader && !headers.Cookie && !headers.cookie) {
      headers.Cookie = cookieHeader;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await fetchImpl(validated.toString(), {
        method: currentMethod,
        headers,
        body: currentBody,
        redirect: "manual",
        signal: controller.signal,
      });

      opts.cookieJar?.storeFromHeaders(response.headers);

      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location) {
        await response.body?.cancel().catch(() => {});
        if (hop === maxRedirects) {
          throw new TooManyRedirectsError(redactSecret(url, opts.secretToRedact), maxRedirects);
        }
        const nextUrl = new URL(location, validated).toString();
        assertSafeHttpsUrl(nextUrl, opts.allowedHosts, opts.secretToRedact);
        currentUrl = nextUrl;
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET";
          currentBody = undefined;
          const stripped: Record<string, string> = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            const lower = k.toLowerCase();
            if (lower !== "content-type" && lower !== "content-length") {
              stripped[k] = v;
            }
          }
          currentHeaders = stripped;
        }
        continue;
      }

      const safeUrl = redactSecret(validated.toString(), opts.secretToRedact);
      const text = await readTextCapped(response, safeUrl, maxBytes);
      if (!response.ok) {
        throw new HttpStatusError(
          response.status,
          safeUrl,
          redactSecret(text, opts.secretToRedact),
          response.headers,
        );
      }
      return {
        url: validated.toString(),
        status: response.status,
        headers: response.headers,
        text,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error(`Unexpected redirect termination for ${redactSecret(url, opts.secretToRedact)}`);
}

function redactThrownError(err: unknown, secret?: string): unknown {
  if (!secret || !(err instanceof Error) || !err.message.includes(secret)) {
    return err;
  }
  const sanitized = new Error(redactSecret(err.message, secret));
  sanitized.name = err.name;
  return sanitized;
}

/**
 * Fetch an HTTPS URL with strict per-hop host allowlisting (SSRF guard), response size cap,
 * cookie persistence, Retry-After support, and jittered exponential backoff.
 */
export async function safeFetchText(url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const maxDelayMs = opts.maxDelayMs ?? 20_000;
  const retryable = opts.retryableStatuses ?? RETRYABLE_HTTP_STATUSES;
  const jitter = opts.jitter ?? true;
  const sleep = opts.sleepImpl ?? defaultSleep;
  const safeUrl = redactSecret(url, opts.secretToRedact);
  let delayMs = opts.baseDelayMs ?? 1500;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetchOnceWithSafeRedirects(url, opts);
    } catch (err) {
      if (
        err instanceof UnsafeUrlError ||
        err instanceof ResponseTooLargeError ||
        err instanceof TooManyRedirectsError
      ) {
        throw err;
      }
      if (err instanceof HttpStatusError) {
        if (!retryable.has(err.status) || attempt >= maxAttempts) {
          throw err;
        }
        const serverWait = retryAfterMs(err.headers, err.bodyText, maxDelayMs);
        let waitMs = serverWait ?? delayMs;
        if (serverWait === null && jitter && waitMs > 0) {
          waitMs = Math.round(waitMs * (0.8 + Math.random() * 0.4));
        }
        waitMs = Math.min(waitMs, maxDelayMs);
        opts.logger?.warning(
          `HTTP ${err.status} for ${safeUrl} (attempt ${attempt}/${maxAttempts}); retrying in ${(waitMs / 1000).toFixed(2)}s`,
        );
        if (waitMs > 0) await sleep(waitMs);
        delayMs = Math.min(delayMs * 2, maxDelayMs);
        continue;
      }

      if (attempt >= maxAttempts) {
        throw redactThrownError(err, opts.secretToRedact);
      }
      let waitMs = delayMs;
      if (jitter && waitMs > 0) {
        waitMs = Math.round(waitMs * (0.8 + Math.random() * 0.4));
      }
      waitMs = Math.min(waitMs, maxDelayMs);
      const errName = err instanceof Error ? err.name : "Error";
      opts.logger?.warning(
        `${errName} for ${safeUrl} (attempt ${attempt}/${maxAttempts}); retrying in ${(waitMs / 1000).toFixed(2)}s`,
      );
      if (waitMs > 0) await sleep(waitMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }

  throw new Error(`Exhausted retries for ${safeUrl}`);
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const concurrency = Math.max(1, Math.min(limit, items.length));

  async function loop(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!, current);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => loop()));
  return results;
}
