import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseCliArgs, settingsFromArgs } from "../src/cli.js";
import { csvSafeValue, writeCsv } from "../src/csv.js";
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
  it("keeps unreadable/missing dates, keeps open/today-closing tenders until 23:59:59 KSA, and drops closed/old/future tenders", () => {
    const now = new Date("2026-12-18T20:59:58Z"); // 23:59:58 KSA on 2026-12-18
    const todayMidnightKsa = new Date("2026-12-17T21:00:00Z"); // 2026-12-18 00:00 KSA

    const tenders: Tender[] = [
      evTender("unreadable", { publishDateRaw: "04/05/2026", closeDate: new Date(now.getTime() + 7 * 86400_000) }),
      evTender("missing"),
      evTender("today-open", { publishDate: new Date(now.getTime() - 3 * 86400_000), closeDate: todayMidnightKsa }),
      evTender("closed", {
        publishDate: new Date(now.getTime() - 5 * 86400_000),
        closeDate: new Date(now.getTime() - 25 * 3600_000),
      }),
      evTender("old", {
        publishDate: new Date(now.getTime() - 45 * 86400_000),
        closeDate: new Date(now.getTime() + 5 * 86400_000),
      }),
      evTender("future-pub", {
        publishDate: new Date(now.getTime() + 48 * 3600_000),
      }),
    ];

    const { matched, diagnostics } = partitionTenders(tenders, { useDedup: false, now });
    assert.deepEqual(
      matched.map((m) => m.refNumber),
      ["unreadable", "missing", "today-open"],
    );
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("already_closed"), 1);
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("publish_window"), 1);
    assert.equal(diagnostics.rejectCounts.get("Etimad")?.get("future_publish_date"), 1);

    // Two seconds later (2026-12-19 00:00:00 KSA), todayMidnightKsa is now closed.
    const nextDayKsa = new Date("2026-12-18T21:00:00Z");
    const afterMidnight = partitionTenders(
      [evTender("today-closed", { publishDate: new Date(now.getTime() - 3 * 86400_000), closeDate: todayMidnightKsa })],
      { useDedup: false, now: nextDayKsa },
    );
    assert.equal(afterMidnight.matched.length, 0);
    assert.equal(afterMidnight.diagnostics.rejectCounts.get("Etimad")?.get("already_closed"), 1);
  });

  it("neutralizes all CSV formula injection prefixes (=, +, -, @, tab, CR, with or without leading whitespace) and preserves master CSV", () => {
    const dangerousInputs = [
      "=CMD|' /C calc'!A0",
      "+2+3",
      "-1+1",
      "@SUM(A1:A2)",
      "\t=1+1",
      "\tplain-tab",
      "\r=1+1",
      "\rplain-cr",
      "   =HYPERLINK(\"http://evil\")",
      "  +1+2",
      "  -1+2",
      "  @SUM(1,2)",
      "  \t=CMD()",
      "  \tleading-space-tab",
      "\n=1+1",
    ];
    for (const raw of dangerousInputs) {
      const safe = csvSafeValue(raw);
      assert.equal(safe, `'${raw}`, `Expected formula prefix neutralization for ${JSON.stringify(raw)}`);
    }
    assert.equal(csvSafeValue("Normal EV charger title"), "Normal EV charger title");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "csv-test-"));
    try {
      const row: TenderRow = {
        site: "Etimad",
        title: '  =EV "charging", station',
        refNumber: "\tETM-003",
        publishDate: "2026-04-05",
        closeDate: "2026-04-10",
        daysLeft: 5,
        link: "https://tenders.etimad.sa/x",
        companyMatch: "Climatech",
        matchedKeywords: "charging station",
        description: "@SUM(1,2)\r\nnext line",
        dedupTitle: '  =EV "charging", station',
        dedupRefNumber: "\tETM-003",
      };

      writeCsv([row], "2026-04-05", tmpDir);
      const daily = fs.readFileSync(path.join(tmpDir, "tenders_2026-04-05.csv"), "utf8");
      const master = fs.readFileSync(path.join(tmpDir, "all_tenders.csv"), "utf8");
      assert.equal(daily.startsWith("\uFEFF"), true);
      assert.ok(daily.includes(`"'  =EV ""charging"", station"`));
      assert.ok(daily.includes("'\tETM-003"));
      assert.ok(daily.includes(`"'@SUM(1,2)\r\nnext line"`));
      assert.equal(master, daily);

      writeCsv([], "2026-04-05", tmpDir);
      assert.equal(fs.readFileSync(path.join(tmpDir, "tenders_2026-04-05.csv"), "utf8").trim().split("\n").length, 1);
      assert.ok(fs.readFileSync(path.join(tmpDir, "all_tenders.csv"), "utf8").includes("'\tETM-003"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs scrapers concurrently, isolates errors/timeouts, flags silent 0-row scrapers, and preserves deterministic order", async () => {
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
    class SilentEmpty extends BaseScraper {
      readonly siteName = "SilentEmpty";
      readonly baseUrl = "https://empty.test";
      readonly allowedHosts = ["empty.test"];
      async scrape() {
        return [];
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
    const { tenders, stats } = await runScrapers(
      [new SlowOk(), new SilentEmpty(), new Crash(), new Handled(), new Hung(), new FastOk()],
      { timeoutMs: 140 },
    );
    const elapsed = performance.now() - started;

    assert.deepEqual(
      tenders.map((t) => t.site),
      ["SlowOk", "FastOk"],
    );
    assert.deepEqual(
      stats.map((s) => s.site),
      ["SlowOk", "SilentEmpty", "Crash", "Handled", "Hung", "FastOk"],
    );
    assert.equal(stats[1]!.fatal, false);
    assert.ok(stats[1]!.error.includes("returned no tenders"));
    assert.equal(stats[2]!.fatal, true);
    assert.equal(stats[3]!.fatal, false);
    assert.ok(stats[3]!.error.includes("Upstream 503"));
    assert.equal(stats[4]!.fatal, true);
    assert.ok(stats[4]!.error.includes("timed out"));
    assert.ok(elapsed < 260, `Expected concurrent execution <260ms, got ${elapsed}ms`);
  });

  it("skips Telegram when matched === 0, defers markSeen on Telegram failure, respects dryRun, and marks raw title after Telegram success", async () => {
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

      // 0 matched tenders -> telegramSender must NOT be called
      let calledOnZero = false;
      const zeroSummary = await executeRun(settings, {
        scraperRunner: async () => ({
          tenders: [evTender("NON-EV", { title: "Office furniture cleaning" })],
          stats: [{ site: "Etimad", rawCount: 1, elapsedSeconds: 0.1, error: "", fatal: false, disabled: false } satisfies ScraperRunStats],
        }),
        telegramSender: async () => {
          calledOnZero = true;
          return true;
        },
      });
      assert.equal(zeroSummary.totals.matched, 0);
      assert.equal(calledOnZero, false);
      assert.equal(zeroSummary.telegram.sent, false);

      // dryRun must not mark seen or append all_tenders.csv
      const drySummary = await executeRun(
        { ...settings, dryRun: true, telegramEnabled: false },
        { scraperRunner: fakeRunner },
      );
      assert.equal(drySummary.totals.dedup_marked, 0);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", tender.title, tender.refNumber), false);
      assert.equal(fs.existsSync(path.join(tmpDir, "all_tenders.csv")), false);

      // Telegram failure defers markSeen so next run retries delivery
      const failSummary = await executeRun(settings, {
        scraperRunner: fakeRunner,
        telegramSender: async () => false,
      });
      assert.equal(failSummary.totals.dedup_marked, 0);
      assert.equal(new DedupStore(dbPath).isSeen("Etimad", tender.title, tender.refNumber), false);

      // Telegram success marks raw title as seen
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
