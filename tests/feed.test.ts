import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DedupStore } from "../src/dedup.js";
import { buildFeedEntry, mergeFeed, readFeed, writeFeed } from "../src/feed.js";
import type { FeedPayload, FeedTender, RuntimeSettings, ScraperRunStats, Tender } from "../src/models.js";
import { executeRun, partitionTenders } from "../src/pipeline.js";

function makeTender(ref: string, title = "توريد وتركيب شواحن سيارات كهربائية", daysToClose = 20): Tender {
  const now = new Date();
  return {
    site: "Etimad",
    title,
    refNumber: ref,
    publishDate: new Date(now.getTime() - 5 * 3600 * 1000),
    closeDate: new Date(now.getTime() + daysToClose * 24 * 3600 * 1000),
    publishDateRaw: "",
    closeDateRaw: "",
    link: `https://tenders.etimad.sa/x?${ref}`,
    description: "",
    rawData: { agency: "وزارة الصحة" },
  };
}

describe("climatech-crm tender-feed v1 contract", () => {
  it("lists matches seen before, preserves first_seen across merges, and passes Etimad extra fields", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-test-"));
    try {
      const store = new DedupStore(path.join(tmpDir, "seen.db"));
      const seenTender = makeTender("A");
      store.markSeen(seenTender.site, seenTender.title, seenTender.refNumber);

      const now = new Date("2026-12-18T12:00:00Z");
      const { allOpen } = partitionTenders([seenTender, makeTender("B", "Office cleaning")], {
        dedupStore: store,
        useDedup: false,
        now,
      });
      const first = allOpen.map((row) => buildFeedEntry(row, now));

      assert.deepEqual(
        first.map((item) => item.key),
        ["Etimad:A"],
      );
      assert.equal(first[0]!.agency, "وزارة الصحة");
      assert.equal(first[0]!.company, "Climatech");
      assert.equal("questions_by" in first[0]!, false);

      const etimad = makeTender("C");
      etimad.rawData = {
        ...etimad.rawData,
        tender_type: "منافسة عامة",
        questions_by: "2026-11-08T15:02:49+03:00",
        opens: "2026-11-29T10:00:00+03:00",
        documents_price: 500,
        branch: "قسم المشتريات",
      };
      const { allOpen: etimadRows } = partitionTenders([etimad], { useDedup: false, now });
      const entry = buildFeedEntry(etimadRows[0]!, now);
      assert.equal(entry.tender_type, "منافسة عامة");
      assert.equal(entry.questions_by, "2026-11-08T15:02:49+03:00");
      assert.equal(entry.opens, "2026-11-29T10:00:00+03:00");
      assert.equal(entry.documents_price, 500);
      assert.equal(entry.branch, "قسم المشتريات");

      const fallbackEntry = buildFeedEntry({ ...etimadRows[0]!, refNumber: "N/A", source: undefined }, now);
      assert.equal(fallbackEntry.ref, "");
      assert.equal(fallbackEntry.key, `Etimad:${etimadRows[0]!.link}`);

      const feedPath = path.join(tmpDir, "feed", "tenders.json");
      writeFeed(
        feedPath,
        mergeFeed([], first, now),
        [{ site: "Etimad", status: "ok", raw_count: 9, matched_count: 1, error: "" }],
        now,
      );

      const later = new Date(now.getTime() + 8 * 3600 * 1000);
      const second: FeedTender[] = [{ ...first[0]!, first_seen: later.toISOString() }];
      const merged = mergeFeed(readFeed(feedPath), second, later);
      assert.equal(merged[0]!.first_seen, first[0]!.first_seen);

      const payload = JSON.parse(fs.readFileSync(feedPath, "utf8")) as FeedPayload;
      assert.equal(payload.version, 1);
      assert.equal(payload.status, "ok");
      assert.ok(!Number.isNaN(Date.parse(payload.generated_at)));
      assert.deepEqual(payload.sources[0], {
        site: "Etimad",
        status: "ok",
        raw_count: 9,
        matched_count: 1,
        error: "",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("drops closed (>3d) and old (>60d) items and sorts newest first_seen first", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const base = {
      site: "Etimad",
      ref: "",
      title: "EV",
      link: "",
      published: "",
      company: "Climatech",
      keywords: "",
      agency: "",
      activity: "",
      description: "",
    };
    const items: FeedTender[] = [
      {
        ...base,
        key: "older-open",
        first_seen: new Date(now.getTime() - 2 * 86400_000).toISOString(),
        closes: new Date(now.getTime() + 3 * 86400_000).toISOString(),
      },
      {
        ...base,
        key: "closed",
        first_seen: now.toISOString(),
        closes: new Date(now.getTime() - 5 * 86400_000).toISOString(),
      },
      {
        ...base,
        key: "old",
        first_seen: new Date(now.getTime() - 90 * 86400_000).toISOString(),
        closes: "",
      },
      {
        ...base,
        key: "newest-open",
        first_seen: now.toISOString(),
        closes: "",
      },
    ];

    assert.deepEqual(
      mergeFeed(items, [], now).map((i) => i.key),
      ["newest-open", "older-open"],
    );
  });

  it("marks status ok when sources are ok/disabled and partial_failure when any source fails", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-status-"));
    try {
      const okPath = writeFeed(
        path.join(tmpDir, "ok.json"),
        [],
        [
          { site: "Etimad", status: "ok", raw_count: 10, matched_count: 0, error: "" },
          { site: "TenderSA", status: "disabled", raw_count: 0, matched_count: 0, error: "" },
        ],
      );
      assert.equal((JSON.parse(fs.readFileSync(okPath, "utf8")) as FeedPayload).status, "ok");

      const failPath = writeFeed(
        path.join(tmpDir, "fail.json"),
        [],
        [
          { site: "Etimad", status: "ok", raw_count: 10, matched_count: 0, error: "" },
          { site: "TenderSA", status: "partial_failure", raw_count: 0, matched_count: 0, error: "returned no tenders" },
        ],
      );
      assert.equal((JSON.parse(fs.readFileSync(failPath, "utf8")) as FeedPayload).status, "partial_failure");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("publishes both seen and unseen matches to tenders.json while CSV deduplicates", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-run-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      const feedPath = path.join(tmpDir, "feed", "tenders.json");
      const store = new DedupStore(dbPath);
      const seen = makeTender("SEEN-1");
      const fresh = makeTender("FRESH-2");
      store.markSeen(seen.site, seen.title, seen.refNumber);

      const settings: RuntimeSettings = {
        outputDir: tmpDir,
        seenDbPath: dbPath,
        logLevel: "ERROR",
        runWindowHours: 720,
        closeWindowDays: 365,
        disabledScrapers: new Set(),
        telegramEnabled: false,
        dryRun: false,
        feedPath,
      };

      const summary = await executeRun(settings, {
        scraperRunner: async () => ({
          tenders: [seen, fresh],
          stats: [{ site: "Etimad", rawCount: 2, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false } satisfies ScraperRunStats],
        }),
      });

      assert.deepEqual(summary.feed, { path: feedPath, written: true });
      assert.equal(summary.totals.matched, 1);
      assert.equal(summary.filter_reject_counts.Etimad?.dedup, 1);

      const feedData = JSON.parse(fs.readFileSync(feedPath, "utf8")) as FeedPayload;
      assert.equal(feedData.version, 1);
      assert.deepEqual(
        feedData.tenders.map((t) => t.key).sort(),
        ["Etimad:FRESH-2", "Etimad:SEEN-1"],
      );
      assert.ok(feedData.tenders.every((t) => /^https:\/\/[^\s]+$/.test(t.link)));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
