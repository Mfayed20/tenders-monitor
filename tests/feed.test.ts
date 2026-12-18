import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DedupStore } from "../src/dedup.js";
import { buildFeedEntry, mergeFeed, readFeed, writeFeed } from "../src/feed.js";
import type { FeedPayload, FeedTender, RuntimeSettings, ScraperRunStats, Tender } from "../src/models.js";
import { executeRun, partitionTenders } from "../src/pipeline.js";

function makeTender(
  ref: string,
  overrides: Partial<Tender> = {},
  now: Date = new Date("2026-12-18T12:00:00Z"),
): Tender {
  return {
    site: "Etimad",
    title: "توريد وتركيب شواحن سيارات كهربائية",
    refNumber: ref,
    publishDate: new Date(now.getTime() - 5 * 3600 * 1000),
    closeDate: new Date(now.getTime() + 20 * 24 * 3600 * 1000),
    publishDateRaw: "",
    closeDateRaw: "",
    link: `https://tenders.etimad.sa/Tender/DetailsForVisitor?STenderId=${ref}`,
    description: "",
    rawData: { agency: "وزارة الصحة" },
    ...overrides,
  };
}

describe("climatech-crm tender-feed v1 contract", () => {
  it("lists matches seen before, preserves first_seen across merges, enforces HTTPS-only links, and passes Etimad extra fields", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-test-"));
    try {
      const store = new DedupStore(path.join(tmpDir, "seen.db"));
      const now = new Date("2026-12-18T12:00:00Z");
      const seenTender = makeTender("A", {}, now);
      store.markSeen(seenTender.site, seenTender.title, seenTender.refNumber);

      const { allOpen } = partitionTenders([seenTender, makeTender("B", { title: "Office cleaning" }, now)], {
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

      const etimad = makeTender(
        "C",
        {
          rawData: {
            agency: "وزارة الصحة",
            tender_type: "منافسة عامة",
            questions_by: "2026-11-08T15:02:49+03:00",
            opens: "2026-11-29T10:00:00+03:00",
            documents_price: 500,
            branch: "قسم المشتريات",
          },
        },
        now,
      );
      const { allOpen: etimadRows } = partitionTenders([etimad], { useDedup: false, now });
      const entry = buildFeedEntry(etimadRows[0]!, now);
      assert.equal(entry.tender_type, "منافسة عامة");
      assert.equal(entry.questions_by, "2026-11-08T15:02:49+03:00");
      assert.equal(entry.opens, "2026-11-29T10:00:00+03:00");
      assert.equal(entry.documents_price, 500);
      assert.equal(entry.branch, "قسم المشتريات");

      // N/A ref falls back to HTTPS link in key and "" in ref; non-HTTPS link is stripped.
      const fallbackEntry = buildFeedEntry({ ...etimadRows[0]!, refNumber: "N/A", source: undefined }, now);
      assert.equal(fallbackEntry.ref, "");
      assert.equal(fallbackEntry.key, `Etimad:${etimadRows[0]!.link}`);

      const unsafeLinkEntry = buildFeedEntry(
        { ...etimadRows[0]!, link: "http://tenders.etimad.sa/insecure", source: undefined },
        now,
      );
      assert.equal(unsafeLinkEntry.link, "");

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

  it("enforces exact 60d retention, 3d closed grace boundary, and chronological first_seen desc sort across mixed UTC/+03:00 offsets", () => {
    const now = new Date("2026-12-18T12:00:00Z"); // 15:00 KSA
    const base = {
      site: "Etimad",
      ref: "",
      title: "EV",
      link: "https://tenders.etimad.sa/x",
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
        key: "ksa-earlier",
        // 2026-12-18T14:00:00+03:00 === 2026-12-18T11:00:00Z (1h earlier than utc-newer despite lexicographically larger string!)
        first_seen: "2026-12-18T14:00:00+03:00",
        closes: new Date(now.getTime() + 3 * 86400_000).toISOString(),
      },
      {
        ...base,
        key: "utc-newer",
        first_seen: "2026-12-18T12:00:00.000Z",
        closes: "",
      },
      {
        ...base,
        key: "closed-within-grace", // closed 2d ago -> within 3d grace -> KEPT
        first_seen: new Date(now.getTime() - 5 * 86400_000).toISOString(),
        closes: new Date(now.getTime() - 2 * 86400_000).toISOString(),
      },
      {
        ...base,
        key: "closed-past-grace", // closed 4d ago -> past 3d grace -> DROPPED
        first_seen: now.toISOString(),
        closes: new Date(now.getTime() - 4 * 86400_000).toISOString(),
      },
      {
        ...base,
        key: "kept-59d", // 59d old -> within 60d retention -> KEPT
        first_seen: new Date(now.getTime() - 59 * 86400_000).toISOString(),
        closes: "",
      },
      {
        ...base,
        key: "dropped-61d", // 61d old -> past 60d retention -> DROPPED
        first_seen: new Date(now.getTime() - 61 * 86400_000).toISOString(),
        closes: "",
      },
    ];

    assert.deepEqual(
      mergeFeed(items, [], now).map((i) => i.key),
      ["utc-newer", "ksa-earlier", "closed-within-grace", "kept-59d"],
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

  it("executes a full multi-source pipeline producing a valid climatech-crm tenders.json v1 payload", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-e2e-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      const feedPath = path.join(tmpDir, "feed", "tenders.json");
      const now = new Date("2026-12-18T12:00:00Z");

      // Pre-seed one seen tender + a prior feed with an older open tender and an expired tender.
      const store = new DedupStore(dbPath);
      const seenEtimad = makeTender(
        "ETM-SEEN",
        {
          rawData: {
            agency: "أمانة الرياض",
            tender_type: "منافسة عامة",
            questions_by: "2026-12-25T12:00:00+03:00",
            opens: "2027-01-05T10:00:00+03:00",
            documents_price: 1500,
            branch: "إدارة المشاريع",
          },
        },
        now,
      );
      store.markSeen(seenEtimad.site, seenEtimad.title, seenEtimad.refNumber);

      writeFeed(
        feedPath,
        [
          {
            key: "Etimad:ETM-SEEN",
            site: "Etimad",
            ref: "ETM-SEEN",
            title: seenEtimad.title,
            link: seenEtimad.link,
            published: "2026-12-16T10:00:00+03:00",
            closes: "2027-01-07T15:00:00+03:00",
            company: "Climatech",
            keywords: "شواحن سيارات",
            agency: "أمانة الرياض",
            activity: "",
            description: "",
            first_seen: "2026-12-16T12:00:00+03:00",
          },
          {
            key: "GlobalTenders:EXPIRED",
            site: "GlobalTenders",
            ref: "EXPIRED",
            title: "Old Closed EV Tender",
            link: "https://www.globaltenders.com/tender-detail/old",
            published: "2026-11-01T00:00:00+03:00",
            closes: "2026-12-10T00:00:00+03:00",
            company: "Climatech",
            keywords: "ev",
            agency: "",
            activity: "",
            description: "",
            first_seen: "2026-11-02T00:00:00+03:00",
          },
        ],
        [],
        new Date("2026-12-16T09:00:00Z"),
      );

      const freshNextBid = makeTender(
        "", // empty ref -> falls back to link in feed key!
        {
          site: "NextBidSA",
          title: "Supply and installation of DC fast chargers for municipal parking",
          link: "https://tenders.etimad.sa/Tender/DetailsForVisitor?STenderId=NB-123==",
          rawData: { agency: "Saudi Water Authority", activity: "energy-water" },
        },
        now,
      );
      const freshSamGov = makeTender(
        "19SA4027Q0001",
        {
          site: "SAMGov",
          title: "EV fleet maintenance and battery diagnostics at US Consulate Jeddah",
          link: "https://sam.gov/opp/abc123/view",
          rawData: { agency: "AMERICAN CONSULATE JEDDAH", activity: "Solicitation" },
        },
        now,
      );
      const navalNoise = makeTender(
        "ETM-NAVAL",
        {
          title: "توريد مولدات كهربائية مركز التموين البحري بالاسطول الشرقي",
          description: "القوات البحرية | مركز التموين البحري بالاسطول الشرقي | تجارة قطع الغيار الجديدة",
        },
        now,
      );

      const settings: RuntimeSettings = {
        outputDir: tmpDir,
        seenDbPath: dbPath,
        logLevel: "ERROR",
        runWindowHours: 720,
        closeWindowDays: 365,
        disabledScrapers: new Set(["TenderSA"]),
        telegramEnabled: false,
        dryRun: false,
        feedPath,
      };

      const summary = await executeRun(settings, {
        now,
        scraperRunner: async () => ({
          tenders: [seenEtimad, freshNextBid, freshSamGov, navalNoise],
          stats: [
            { site: "Etimad", rawCount: 2, elapsedSeconds: 0.4, error: "", fatal: false, disabled: false },
            { site: "NextBidSA", rawCount: 1, elapsedSeconds: 0.2, error: "", fatal: false, disabled: false },
            { site: "SAMGov", rawCount: 1, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false },
            {
              site: "BidDetail",
              rawCount: 0,
              elapsedSeconds: 0.3,
              error: "BidDetail returned no tenders",
              fatal: false,
              disabled: false,
            },
          ] satisfies ScraperRunStats[],
        }),
      });

      assert.deepEqual(summary.feed, { path: feedPath, written: true });
      assert.equal(summary.status, "partial_failure");
      assert.equal(summary.totals.matched, 2); // NextBidSA + SAMGov (Etimad seen, naval rejected)
      assert.equal(summary.filter_reject_counts.Etimad?.dedup, 1);
      assert.equal(summary.filter_reject_counts.Etimad?.no_business_match, 1);

      const feedData = JSON.parse(fs.readFileSync(feedPath, "utf8")) as FeedPayload;
      assert.equal(feedData.version, 1);
      assert.equal(feedData.status, "partial_failure");
      assert.equal(feedData.generated_at, now.toISOString());

      // Sources sorted alphabetically with exact statuses
      assert.deepEqual(
        feedData.sources.map((s) => [s.site, s.status]),
        [
          ["BidDetail", "partial_failure"],
          ["Etimad", "ok"],
          ["NextBidSA", "ok"],
          ["SAMGov", "ok"],
          ["TenderSA", "disabled"],
        ],
      );

      // Expired tender pruned, fresh tenders sorted before preserved ETM-SEEN (2026-12-16)
      assert.equal(feedData.tenders.length, 3);
      assert.equal(feedData.tenders[2]!.key, "Etimad:ETM-SEEN");
      assert.equal(feedData.tenders[2]!.first_seen, "2026-12-16T12:00:00+03:00");
      assert.equal(feedData.tenders[2]!.documents_price, 1500);
      assert.equal(feedData.tenders[2]!.branch, "إدارة المشاريع");

      const nextBidEntry = feedData.tenders.find((t) => t.site === "NextBidSA");
      assert.ok(nextBidEntry);
      assert.equal(nextBidEntry.ref, "");
      assert.equal(nextBidEntry.key, `NextBidSA:${freshNextBid.link}`);

      // Every tender in feed obeys HTTPS-only links and non-empty key/title
      for (const item of feedData.tenders) {
        assert.ok(item.key.length > 0 && item.key.length <= 300);
        assert.ok(item.title.length > 0 && item.title.length <= 500);
        assert.match(item.link, /^https:\/\/[^\s]+$/);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
