import fs from "node:fs";
import path from "node:path";
import { formatKsaIso } from "./dates.js";
import type { Logger } from "./logger.js";
import type { FeedPayload, FeedSource, FeedTender, Tender, TenderRow } from "./models.js";

export const FEED_VERSION = 1 as const;
export const KEEP_DAYS = 60;
export const CLOSED_GRACE_DAYS = 3;

const ETIMAD_EXTRA_STRING_KEYS = ["tender_type", "questions_by", "opens", "branch"] as const;
const HTTPS_URL_RE = /^https:\/\/[^\s]+$/;

export function tenderKey(site: string, refNumber: string, link: string): string {
  return `${site}:${(refNumber || link || "").trim()}`.slice(0, 300);
}

export function buildFeedEntry(row: TenderRow, now: Date, rawOverride?: Tender): FeedTender {
  const source = rawOverride ?? row.source;
  const extra = source?.rawData ?? {};
  const rawRef = source?.refNumber || (row.refNumber === "N/A" ? "" : row.refNumber);
  const titleSrc = source?.title ?? row.title;
  const descSrc = source?.description ?? row.description ?? "";
  const safeLink = HTTPS_URL_RE.test(row.link) ? row.link : "";

  const entry: FeedTender = {
    key: tenderKey(row.site, rawRef, safeLink),
    site: row.site,
    ref: rawRef,
    title: titleSrc.replace(/\s+/g, " ").trim().slice(0, 500),
    link: safeLink,
    published: source?.publishDate ? formatKsaIso(source.publishDate) : "",
    closes: source?.closeDate ? formatKsaIso(source.closeDate) : "",
    company: row.companyMatch,
    keywords: row.matchedKeywords,
    agency: String(extra.agency ?? "").slice(0, 200),
    activity: String(extra.activity ?? "").slice(0, 200),
    description: descSrc.slice(0, 500),
    first_seen: formatKsaIso(now),
  };

  for (const field of ETIMAD_EXTRA_STRING_KEYS) {
    const value = extra[field];
    if (typeof value === "string" && value !== "") {
      entry[field] = value.slice(0, 200);
    }
  }
  if (typeof extra.documents_price === "number" && Number.isFinite(extra.documents_price) && extra.documents_price > 0) {
    entry.documents_price = extra.documents_price;
  }

  return entry;
}

function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Merge current open matches with prior feed items, preserving original first_seen. */
export function mergeFeed(
  previous: readonly FeedTender[],
  current: readonly FeedTender[],
  now: Date,
): FeedTender[] {
  const merged = new Map<string, FeedTender>();
  for (const item of previous) {
    if (item && typeof item === "object" && item.key) {
      merged.set(item.key, item);
    }
  }
  for (const item of current) {
    const old = merged.get(item.key);
    merged.set(item.key, old ? { ...item, first_seen: old.first_seen || item.first_seen } : item);
  }

  const minFirstSeenMs = now.getTime() - KEEP_DAYS * 24 * 3600 * 1000;
  const minClosesMs = now.getTime() - CLOSED_GRACE_DAYS * 24 * 3600 * 1000;
  const kept: FeedTender[] = [];

  for (const item of merged.values()) {
    const firstMs = parseIsoMs(item.first_seen);
    const closesMs = parseIsoMs(item.closes);
    if (firstMs !== null && firstMs < minFirstSeenMs) continue;
    if (closesMs !== null && closesMs < minClosesMs) continue;
    kept.push(item);
  }

  return kept.sort((a, b) => {
    const aMs = parseIsoMs(a.first_seen);
    const bMs = parseIsoMs(b.first_seen);
    if (aMs !== null && bMs !== null && aMs !== bMs) {
      return bMs - aMs;
    }
    return (b.first_seen || "").localeCompare(a.first_seen || "");
  });
}

export function readFeed(feedPath: string, logger?: Logger): FeedTender[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(feedPath, "utf8")) as { tenders?: unknown };
    return Array.isArray(parsed?.tenders) ? (parsed.tenders as FeedTender[]) : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return [];
    }
    logger?.warning(`Previous tender feed unreadable (${String(err)}); starting a new one`);
    return [];
  }
}

export function writeFeed(
  feedPath: string,
  tenders: readonly FeedTender[],
  sources: readonly FeedSource[],
  now: Date = new Date(),
  logger?: Logger,
): string {
  const failing = sources.filter((s) => s.status !== "ok" && s.status !== "disabled").map((s) => s.site);
  const payload: FeedPayload = {
    version: FEED_VERSION,
    generated_at: now.toISOString(),
    status: failing.length > 0 ? "partial_failure" : "ok",
    sources: sources.map((s) => ({
      site: s.site,
      status: s.status,
      raw_count: s.raw_count,
      matched_count: s.matched_count,
      error: s.error,
    })),
    tenders: [...tenders],
  };

  fs.mkdirSync(path.dirname(feedPath), { recursive: true });
  const tmpPath = `${feedPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 1) + "\n", "utf8");
  fs.renameSync(tmpPath, feedPath);
  logger?.info(
    `Tender feed written: ${feedPath} (${tenders.length} tenders, failing sources: ${failing.join(", ") || "none"})`,
  );
  return feedPath;
}
