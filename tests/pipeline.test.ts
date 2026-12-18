import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseCliArgs, settingsFromArgs } from "../src/cli.js";
import { writeCsv } from "../src/csv.js";
import { DedupStore } from "../src/dedup.js";
import { PROJECT_ROOT, type RuntimeSettings, type ScraperRunStats, type Tender, type TenderRow } from "../src/models.js";
import { executeRun, executeTelegramTest, partitionTenders, runScrapers } from "../src/pipeline.js";
import { BaseScraper } from "../src/scrapers/base.js";

function evTender(ref: string, overrides: Partial<Tender> = {}): Tender {
  return {
    site: "Etimad",
    title: "توريد وتركيب شواحن سيارات كهربائية",
    refNumber: ref,
    publishDate: null,
    closeDate: null,
    publishDateRaw: "",
    closeDateRaw: "",
    link: `https://tenders.etimad.sa/x?${ref}`,
    description: "",
    rawData: {},
    ...overrides,
  };
}

describe("CLI settings and workflow schedule", () => {
  it("applies CLI overrides and env vars and rejects unknown scraper names", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-settings-"));
    try {
      const args = parseCliArgs(["--output-dir", tmpDir, "--disable-scraper", "Etimad,TenderSA", "--no-telegram"]);
      const settings = settingsFromArgs(args, {
        TENDER_RUN_WINDOW_HOURS: "24",
        TENDER_CLOSE_WINDOW_DAYS: "14",
      });

      assert.equal(settings.outputDir, path.resolve(tmpDir));
      assert.equal(settings.seenDbPath, path.join(path.resolve(tmpDir), "seen_tenders.db"));
      assert.equal(settings.runWindowHours, 24);
      assert.equal(settings.closeWindowDays, 14);
      assert.deepEqual([...settings.disabledScrapers].sort(), ["Etimad", "TenderSA"]);
      assert.equal(settings.telegramEnabled, false);

      assert.throws(
        () => settingsFromArgs(parseCliArgs(["--disable-scraper", "NoSuchScraper"]), {}),
        /unknown disabled scraper/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps daily-monitor.yml cron off top-of-hour", () => {
    const workflow = fs.readFileSync(path.join(PROJECT_ROOT, ".github", "workflows", "daily-monitor.yml"), "utf8");
    assert.ok(workflow.includes('cron: "17 4 * * *"'));
    assert.ok(workflow.includes('cron: "17 9 * * *"'));
    assert.ok(workflow.includes('cron: "17 14 * * *"'));
  });
});

describe("pipeline filtering, CSV, concurrency, and execution lifecycle", () => {
  it("keeps unreadable/missing dates, keeps open/today-closing tenders, and drops closed/old tenders", () => {
    const now = new Date("2026-12-18T12:00:00Z"); // 15:00 KSA
    const todayMidnightKsa = new Date("2026-12-17T21:00:00Z"); // 2026-12-18 00:00 KSA

    const tenders: Tender[] = [
      evTender("unreadable", { publishDateRaw: "04/05/2026", closeDate: new Date(now.getTime() + 7 * 86400_000) }),
      evTender("missing"),
      evTender("today", { publishDate: new Date(now.getTime() - 3 * 86400_000), closeDate: todayMidnightKsa }),
      evTender("closed", {
        publishDate: new Date(now.getTime() - 5 * 86400_000),
        closeDate: new Date(now.getTime() - 25 * 3600_000),
      }),
      evTender("old", {
        publishDate: new Date(now.getTime() - 45 * 86400_000),
        closeDate: new Date(now.getTime() + 5 * 86400_000),
      }),
    ];

    const { matched, diagnostics } = partitionTenders(tenders, { useDedup: false, now });
    assert.deepEqual(
      matched.map((m) => m.refNumber),
      ["unreadable", "missing", "today"],
    );
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("already_closed"), 1);
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("publish_window"), 1);
  });

  it("overwrites daily CSV snapshot, preserves master CSV, and neutralizes formula prefixes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "csv-test-"));
    try {
      const row: TenderRow = {
        site: "Etimad",
        title: "=EV charging station rollout",
        refNumber: "ETM-003",
        publishDate: "2026-04-05",
        closeDate: "2026-04-10",
        daysLeft: 5,
        link: "https://tenders.etimad.sa/x",
        companyMatch: "Climatech",
        matchedKeywords: "charging station",
        description: "Public charging deployment.",
        dedupTitle: "=EV charging station rollout",
        dedupRefNumber: "ETM-003",
      };

      writeCsv([row], "2026-04-05", tmpDir);
      const daily = fs.readFileSync(path.join(tmpDir, "tenders_2026-04-05.csv"), "utf8");
      const master = fs.readFileSync(path.join(tmpDir, "all_tenders.csv"), "utf8");
      assert.ok(daily.includes("'=EV charging station rollout"));
      assert.equal(daily.trim().split("\n").length, 2);
      assert.equal(master.trim().split("\n").length, 2);

      writeCsv([], "2026-04-05", tmpDir);
      assert.equal(fs.readFileSync(path.join(tmpDir, "tenders_2026-04-05.csv"), "utf8").trim().split("\n").length, 1);
      assert.equal(fs.readFileSync(path.join(tmpDir, "all_tenders.csv"), "utf8").trim().split("\n").length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs scrapers concurrently, isolates errors/timeouts, and preserves deterministic order", async () => {
    class SlowOk extends BaseScraper {
      readonly siteName = "SlowOk";
      readonly baseUrl = "https://slow.test";
      readonly allowedHosts = ["slow.test"];
      async scrape() {
        await new Promise((r) => setTimeout(r, 80));
        return [evTender("S-1", { site: "SlowOk" })];
      }
    }
    class FastOk extends BaseScraper {
      readonly siteName = "FastOk";
      readonly baseUrl = "https://fast.test";
      readonly allowedHosts = ["fast.test"];
      async scrape() {
        await new Promise((r) => setTimeout(r, 80));
        return [evTender("F-1", { site: "FastOk" })];
      }
    }
    class Crash extends BaseScraper {
      readonly siteName = "Crash";
      readonly baseUrl = "https://crash.test";
      readonly allowedHosts = ["crash.test"];
      async scrape(): Promise<Tender[]> {
        throw new Error("boom");
      }
    }
    class Handled extends BaseScraper {
      readonly siteName = "Handled";
      readonly baseUrl = "https://handled.test";
      readonly allowedHosts = ["handled.test"];
      async scrape() {
        this.recordRunError("Upstream 503");
        return [];
      }
    }
    class Hung extends BaseScraper {
      readonly siteName = "Hung";
      readonly baseUrl = "https://hung.test";
      readonly allowedHosts = ["hung.test"];
      async scrape() {
        await new Promise((r) => setTimeout(r, 5000));
        return [];
      }
    }

    const started = performance.now();
    const { tenders, stats } = await runScrapers([new SlowOk(), new Crash(), new Handled(), new Hung(), new FastOk()], {
      timeoutMs: 140,
    });
    const elapsed = performance.now() - started;

    assert.deepEqual(
      tenders.map((t) => t.site),
      ["SlowOk", "FastOk"],
    );
    assert.deepEqual(
      stats.map((s) => s.site),
      ["SlowOk", "Crash", "Handled", "Hung", "FastOk"],
    );
    assert.equal(stats[1]!.fatal, true);
    assert.equal(stats[2]!.fatal, false);
    assert.ok(stats[2]!.error.includes("Upstream 503"));
    assert.equal(stats[3]!.fatal, true);
    assert.ok(stats[3]!.error.includes("timed out"));
    // Both 80ms scrapers overlapped alongside the 140ms timeout.
    assert.ok(elapsed < 260, `Expected concurrent execution <260ms, got ${elapsed}ms`);
  });

  it("defers markSeen on Telegram failure and marks raw title after Telegram success", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-run-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      const tender = evTender("RAW-1", { title: "=EV charging station rollout" });
      const fakeRunner = async () => ({
        tenders: [tender],
        stats: [{ site: "Etimad", rawCount: 1, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false } satisfies ScraperRunStats],
      });

      const settings: RuntimeSettings = {
        outputDir: tmpDir,
        seenDbPath: dbPath,
        logLevel: "ERROR",
        runWindowHours: 720,
        closeWindowDays: 365,
        disabledScrapers: new Set(),
        telegramEnabled: true,
        dryRun: false,
        feedPath: null,
      };

      const failSummary = await executeRun(settings, {
        scraperRunner: fakeRunner,
        telegramSender: async () => false,
      });
      assert.equal(failSummary.totals.dedup_marked, 0);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", tender.title, tender.refNumber), false);

      const okSummary = await executeRun(settings, {
        scraperRunner: fakeRunner,
        telegramSender: async () => true,
      });
      assert.equal(okSummary.totals.dedup_marked, 1);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", "=EV charging station rollout", "RAW-1"), true);

      const testSummary = await executeTelegramTest(settings, { testSender: async () => true });
      assert.equal(testSummary.mode, "telegram_test");
      assert.equal(testSummary.status, "ok");
      assert.equal(testSummary.telegram.sent, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
