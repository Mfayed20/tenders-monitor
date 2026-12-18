import fs from "node:fs";
import path from "node:path";
import { writeCsv } from "./csv.js";
import { endOfCloseDayKsa, formatKsaDate, hasDateText, isClosingSoon, isNewTender } from "./dates.js";
import { DedupStore, makeTenderHash } from "./dedup.js";
import { buildFeedEntry, mergeFeed, readFeed, writeFeed } from "./feed.js";
import { matchTender } from "./keywords.js";
import { createLogger, type Logger } from "./logger.js";
import {
  createFilterDiagnostics,
  DEFAULT_CLOSE_WINDOW_DAYS,
  DEFAULT_RUN_WINDOW_HOURS,
  recordMatch,
  recordReject,
  scraperStatus,
  totalRejected,
  type FeedSource,
  type FilterDiagnostics,
  type RuntimeSettings,
  type ScraperRunStats,
  type Tender,
  type TenderRow,
} from "./models.js";
import { availableScraperNames, buildScrapers } from "./scrapers/index.js";
import { decodeHtmlEntities, type BaseScraper, type ScraperContext } from "./scrapers/base.js";
import {
  sendTelegramAlert,
  sendTelegramTestMessage,
  telegramCredentialsConfigured,
} from "./telegram.js";

const DEFAULT_SCRAPER_TIMEOUT_MS = 180_000;
const HTML_TAG_RE = /<[^>]+>/g;
const QTY_TAG_RE = /##[^#]*##/g;
const MULTI_COMMA_RE = /\s*,\s*,+/g;
const WS_RE = /\s+/g;

export interface RunSummary {
  date: string;
  generated_at: string;
  mode?: string;
  status: "ok" | "partial_failure";
  settings: Record<string, unknown>;
  totals: {
    raw: number;
    matched: number;
    rejected: number;
    dedup_marked?: number;
  };
  scrapers: Array<
    FeedSource & {
      disabled: boolean;
      rejected_count: number;
      elapsed_seconds: number;
      fatal: boolean;
    }
  >;
  filter_reject_counts: Record<string, Record<string, number>>;
  matched_counts: Record<string, number>;
  outputs: Record<string, string>;
  telegram: {
    enabled: boolean;
    configured: boolean;
    sent: boolean;
  };
  feed?: {
    path: string;
    written: boolean;
  };
  errors: string[];
}

export function cleanTitle(raw: string, maxLen = 120): string {
  let text = decodeHtmlEntities(raw);
  text = text.replace(HTML_TAG_RE, " ");
  text = text.replace(QTY_TAG_RE, "");
  text = text.replace(MULTI_COMMA_RE, ",");
  text = text.replace(WS_RE, " ").trim();
  if (text.length > maxLen) {
    const cut = text.slice(0, maxLen);
    const spaceIdx = cut.lastIndexOf(" ");
    text = (spaceIdx > 0 ? cut.slice(0, spaceIdx) : cut) + "...";
  }
  return text;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runSingleScraper(
  scraper: BaseScraper,
  ctx: ScraperContext,
  timeoutMs: number,
  logger: Logger,
): Promise<{ tenders: Tender[]; stats: ScraperRunStats }> {
  const stats: ScraperRunStats = {
    site: scraper.siteName,
    rawCount: 0,
    elapsedSeconds: 0,
    error: "",
    fatal: false,
    disabled: false,
  };
  const started = performance.now();

  try {
    scraper.resetRunErrors();
    const tenders = await withTimeout(scraper.scrape(ctx), timeoutMs, scraper.siteName);
    stats.rawCount = tenders.length;
    const errors = [...scraper.runErrors];
    if (tenders.length === 0 && errors.length === 0) {
      // A site whose layout/API broke silently returns 0 rows without throwing; flag that honestly.
      errors.push(`${scraper.siteName} returned no tenders`);
    }
    if (errors.length > 0) {
      stats.error = errors.join(" | ");
    }
    return { tenders, stats };
  } catch (err) {
    stats.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    stats.fatal = true;
    logger.error(`Scraper ${scraper.siteName} failed: ${stats.error}`);
    return { tenders: [], stats };
  } finally {
    stats.elapsedSeconds = Math.round(performance.now() - started) / 1000;
  }
}

/** Run all enabled scrapers concurrently with per-source error isolation and deterministic order. */
export async function runScrapers(
  scrapers: readonly BaseScraper[],
  options?: { ctx?: ScraperContext; timeoutMs?: number; logger?: Logger },
): Promise<{ tenders: Tender[]; stats: ScraperRunStats[] }> {
  const logger = options?.logger ?? createLogger("pipeline");
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SCRAPER_TIMEOUT_MS;
  const ctx = options?.ctx ?? {};

  const outcomes = await Promise.all(scrapers.map((scraper) => runSingleScraper(scraper, ctx, timeoutMs, logger)));
  const tenders: Tender[] = [];
  const stats: ScraperRunStats[] = [];
  for (const outcome of outcomes) {
    tenders.push(...outcome.tenders);
    stats.push(outcome.stats);
  }
  return { tenders, stats };
}

export interface FilterOptions {
  runWindowHours?: number;
  closeWindowDays?: number;
  dedupStore?: DedupStore;
  useDedup?: boolean;
  now?: Date;
  logger?: Logger;
}

/**
 * Filter tenders once by EV keywords and date windows, then batch-partition against SQLite dedup.
 * Returns both unseen matches (for CSV & Telegram) and all open matches (for the CRM feed).
 */
export function partitionTenders(
  tenders: readonly Tender[],
  options: FilterOptions = {},
): { matched: TenderRow[]; allOpen: TenderRow[]; diagnostics: FilterDiagnostics } {
  const runWindowHours = options.runWindowHours ?? DEFAULT_RUN_WINDOW_HOURS;
  const closeWindowDays = options.closeWindowDays ?? DEFAULT_CLOSE_WINDOW_DAYS;
  const now = options.now ?? new Date();
  const futureLimitMs = now.getTime() + 24 * 3600 * 1000;
  const diagnostics = createFilterDiagnostics(tenders.length);
  const allOpen: TenderRow[] = [];

  for (const tender of tenders) {
    const result = matchTender(tender.title, tender.description);
    if (!result.matched || !result.company) {
      recordReject(diagnostics, tender.site, result.rejectReason || "no_business_match");
      continue;
    }

    // Unreadable dates stay unknown rather than dropping a real tender.
    if (!tender.publishDate && hasDateText(tender.publishDateRaw)) {
      options.logger?.warning(`Unreadable publish date kept as unknown: ${tender.site} "${tender.publishDateRaw}"`);
    }
    if (!tender.closeDate && hasDateText(tender.closeDateRaw)) {
      options.logger?.warning(`Unreadable closing date kept as unknown: ${tender.site} "${tender.closeDateRaw}"`);
    }

    if (tender.publishDate && tender.publishDate.getTime() > futureLimitMs) {
      recordReject(diagnostics, tender.site, "future_publish_date");
      continue;
    }
    const clampedPublish =
      tender.publishDate && tender.publishDate.getTime() > now.getTime() ? now : tender.publishDate;
    if (!isNewTender(clampedPublish, runWindowHours, now)) {
      recordReject(diagnostics, tender.site, "publish_window");
      continue;
    }

    const effectiveClose = tender.closeDate ? endOfCloseDayKsa(tender.closeDate) : null;
    if (effectiveClose && effectiveClose.getTime() < now.getTime()) {
      recordReject(diagnostics, tender.site, "already_closed");
      continue;
    }
    if (!isClosingSoon(effectiveClose, closeWindowDays, now)) {
      recordReject(diagnostics, tender.site, "close_window");
      continue;
    }

    const daysLeft = tender.closeDate
      ? Math.max(0, Math.floor((tender.closeDate.getTime() - now.getTime()) / (24 * 3600 * 1000)))
      : null;

    allOpen.push({
      site: tender.site,
      title: cleanTitle(tender.title),
      refNumber: tender.refNumber || "N/A",
      publishDate: formatKsaDate(tender.publishDate),
      closeDate: formatKsaDate(tender.closeDate),
      daysLeft,
      link: tender.link,
      companyMatch: result.company,
      matchedKeywords: result.matchedKeywords.slice(0, 5).join(", "),
      description: tender.description ? tender.description.slice(0, 200) : "",
      dedupTitle: tender.title,
      dedupRefNumber: tender.refNumber,
      source: tender,
    });
  }

  const useDedup = options.useDedup ?? true;
  if (!useDedup || allOpen.length === 0) {
    for (const row of allOpen) recordMatch(diagnostics, row.site);
    diagnostics.matchedTotal = allOpen.length;
    return { matched: allOpen, allOpen, diagnostics };
  }

  const store = options.dedupStore;
  const hashes = allOpen.map((row) => makeTenderHash(row.site, row.dedupTitle || row.title, row.dedupRefNumber));
  const seen = store ? store.seenHashes(hashes) : new Set<string>();
  const matched: TenderRow[] = [];

  for (let i = 0; i < allOpen.length; i += 1) {
    const row = allOpen[i]!;
    if (seen.has(hashes[i]!)) {
      options.logger?.debug(`Already seen: ${row.site} — ${(row.dedupTitle || row.title).slice(0, 50)}`);
      recordReject(diagnostics, row.site, "dedup");
      continue;
    }
    matched.push(row);
    recordMatch(diagnostics, row.site);
  }

  diagnostics.matchedTotal = matched.length;
  return { matched, allOpen, diagnostics };
}

export function buildScraperSummary(
  scrapeStats: readonly ScraperRunStats[],
  diagnostics: FilterDiagnostics,
): RunSummary["scrapers"] {
  return [...scrapeStats]
    .sort((a, b) => a.site.localeCompare(b.site))
    .map((stats) => {
      const siteRejects = diagnostics.rejectCounts.get(stats.site);
      let rejectedCount = 0;
      if (siteRejects) {
        for (const c of siteRejects.values()) rejectedCount += c;
      }
      return {
        site: stats.site,
        status: scraperStatus(stats),
        disabled: stats.disabled,
        raw_count: stats.rawCount,
        matched_count: diagnostics.matchedCounts.get(stats.site) ?? 0,
        rejected_count: rejectedCount,
        elapsed_seconds: stats.elapsedSeconds,
        error: stats.error,
        fatal: stats.fatal,
      };
    });
}

function rejectMapToObject(map: Map<string, Map<string, number>>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const site of [...map.keys()].sort()) {
    const inner: Record<string, number> = {};
    const counts = map.get(site)!;
    for (const reason of [...counts.keys()].sort()) {
      inner[reason] = counts.get(reason)!;
    }
    out[site] = inner;
  }
  return out;
}

function matchedMapToObject(map: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const site of [...map.keys()].sort()) {
    out[site] = map.get(site)!;
  }
  return out;
}

export function buildRunSummary(params: {
  dateStr: string;
  settings: RuntimeSettings;
  scrapeStats: readonly ScraperRunStats[];
  diagnostics: FilterDiagnostics;
  telegramSent: boolean;
  csvPath?: string;
  dedupMarked?: number;
  feedWritten?: boolean;
  mode?: string;
  extraErrors?: readonly string[];
}): RunSummary {
  const errors = params.scrapeStats.filter((s) => s.error).map((s) => s.error);
  if (params.extraErrors) errors.push(...params.extraErrors);
  if (params.settings.feedPath && !params.feedWritten && !params.mode) {
    errors.push("The CRM tender feed was not written");
  }

  const logFile = path.join(params.settings.outputDir, "tender_monitor.log");
  const summaryFile = path.join(params.settings.outputDir, "run_summary.json");
  const outputs: Record<string, string> = params.csvPath
    ? {
        daily_csv: params.csvPath,
        master_csv: path.join(params.settings.outputDir, "all_tenders.csv"),
        log_file: logFile,
        seen_db: params.settings.seenDbPath,
        run_summary: summaryFile,
      }
    : { log_file: logFile, run_summary: summaryFile };

  const settingsObj: Record<string, unknown> = {
    output_dir: params.settings.outputDir,
    seen_db_path: params.settings.seenDbPath,
    log_level: params.settings.logLevel,
    telegram_enabled: params.settings.telegramEnabled,
    dry_run: params.settings.dryRun,
  };
  if (!params.mode) {
    settingsObj.run_window_hours = params.settings.runWindowHours;
    settingsObj.close_window_days = params.settings.closeWindowDays;
    settingsObj.disabled_scrapers = [...params.settings.disabledScrapers].sort();
  }

  const summary: RunSummary = {
    date: params.dateStr,
    generated_at: new Date().toISOString(),
    status: errors.length > 0 ? "partial_failure" : "ok",
    settings: settingsObj,
    totals: {
      raw: params.diagnostics.rawTotal,
      matched: params.diagnostics.matchedTotal,
      rejected: totalRejected(params.diagnostics),
      ...(params.mode ? {} : { dedup_marked: params.dedupMarked ?? 0 }),
    },
    scrapers: buildScraperSummary(params.scrapeStats, params.diagnostics),
    filter_reject_counts: rejectMapToObject(params.diagnostics.rejectCounts),
    matched_counts: matchedMapToObject(params.diagnostics.matchedCounts),
    outputs,
    telegram: {
      enabled: params.settings.telegramEnabled,
      configured: params.settings.telegramEnabled ? telegramCredentialsConfigured() : false,
      sent: params.telegramSent,
    },
    errors,
  };

  if (params.mode) {
    summary.mode = params.mode;
  } else {
    summary.feed = { path: params.settings.feedPath ?? "", written: Boolean(params.feedWritten) };
  }
  return summary;
}

export function writeRunSummary(summary: RunSummary, outputDir: string, logger?: Logger): string {
  fs.mkdirSync(outputDir, { recursive: true });
  const summaryPath = path.join(outputDir, "run_summary.json");
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  logger?.info(`Run summary written: ${path.basename(summaryPath)}`);
  return summaryPath;
}

function logRunMetrics(
  scrapeStats: readonly ScraperRunStats[],
  diagnostics: FilterDiagnostics,
  logger: Logger,
): void {
  logger.info(
    `Filtering diagnostics: raw=${diagnostics.rawTotal} matched=${diagnostics.matchedTotal} rejected=${totalRejected(diagnostics)}`,
  );
  for (const item of buildScraperSummary(scrapeStats, diagnostics)) {
    const errSuffix = item.error ? ` error=${item.error}` : "";
    logger.info(
      `Scraper health [${item.site}]: status=${item.status} elapsed=${item.elapsed_seconds.toFixed(3)}s raw=${item.raw_count} matched=${item.matched_count} rejected=${item.rejected_count}${errSuffix}`,
    );
  }
}

export interface ExecuteRunHooks {
  scraperRunner?: (scrapers: readonly BaseScraper[]) => Promise<{ tenders: Tender[]; stats: ScraperRunStats[] }>;
  telegramSender?: (tenders: readonly TenderRow[], dateStr: string) => Promise<boolean>;
  logger?: Logger;
  now?: Date;
}

export async function executeRun(settings: RuntimeSettings, hooks: ExecuteRunHooks = {}): Promise<RunSummary> {
  const logger = hooks.logger ?? createLogger("pipeline");
  fs.mkdirSync(settings.outputDir, { recursive: true });
  const dedupStore = new DedupStore(settings.seenDbPath);

  const selectedScrapers = buildScrapers(settings.disabledScrapers, logger);
  const disabledStats: ScraperRunStats[] = [...availableScraperNames()]
    .filter((site) => settings.disabledScrapers.has(site))
    .map((site) => ({
      site,
      rawCount: 0,
      elapsedSeconds: 0,
      error: "",
      fatal: false,
      disabled: true,
    }));

  const runNow = hooks.now ?? new Date();
  const dateStr = formatKsaDate(runNow);
  const started = performance.now();

  logger.info("=".repeat(60));
  logger.info(`KSA EV Tender Monitor — Run started: ${dateStr}`);
  logger.info(
    `Settings: output_dir=${settings.outputDir} seen_db=${settings.seenDbPath} ` +
      `run_window_hours=${settings.runWindowHours} close_window_days=${settings.closeWindowDays} ` +
      `telegram_enabled=${settings.telegramEnabled} dry_run=${settings.dryRun} ` +
      `disabled_scrapers=${[...settings.disabledScrapers].sort().join(", ") || "none"}`,
  );
  logger.info("=".repeat(60));

  logger.info(`Step 1: Scraping ${selectedScrapers.length} enabled sites concurrently...`);
  const runner = hooks.scraperRunner ?? ((scrapers) => runScrapers(scrapers, { logger }));
  const { tenders: allTenders, stats: scrapeStats } = await runner(selectedScrapers);
  scrapeStats.push(...disabledStats);
  logger.info(`Total raw tenders scraped: ${allTenders.length} (${((performance.now() - started) / 1000).toFixed(2)}s)`);

  if (allTenders.length === 0) {
    logger.warning("No tenders scraped from any site — check scrapers");
  }

  logger.info("Step 2: Filtering tenders...");
  const filterNow = hooks.now ?? new Date();
  const { matched, allOpen, diagnostics } = partitionTenders(allTenders, {
    runWindowHours: settings.runWindowHours,
    closeWindowDays: settings.closeWindowDays,
    dedupStore,
    useDedup: true,
    now: filterNow,
    logger,
  });
  logger.info(`Matched tenders after filtering: ${matched.length} (open total: ${allOpen.length})`);
  logRunMetrics(scrapeStats, diagnostics, logger);

  // CRM feed carries every currently open match (independent of Telegram dedup).
  let feedWritten = false;
  if (settings.feedPath) {
    try {
      const current = allOpen.map((row) => buildFeedEntry(row, filterNow));
      const merged = mergeFeed(readFeed(settings.feedPath, logger), current, filterNow);
      const sources: FeedSource[] = buildScraperSummary(scrapeStats, diagnostics).map((s) => ({
        site: s.site,
        status: s.status,
        raw_count: s.raw_count,
        matched_count: s.matched_count,
        error: s.error,
      }));
      writeFeed(settings.feedPath, merged, sources, filterNow, logger);
      feedWritten = true;
    } catch (err) {
      logger.error(`Writing the CRM tender feed failed: ${String(err)}`);
    }
  }

  const csvPath = writeCsv(matched, dateStr, settings.outputDir, {
    appendMaster: !settings.dryRun,
    logger,
  });

  let telegramSent = false;
  const sender = hooks.telegramSender ?? ((rows, d) => sendTelegramAlert(rows, d, { logger }));
  if (settings.telegramEnabled && matched.length > 0) {
    telegramSent = await sender(matched, dateStr);
    if (telegramSent) {
      logger.info("Telegram alert sent successfully");
    } else {
      logger.debug("Telegram alert skipped or failed (check TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)");
    }
  } else if (settings.telegramEnabled) {
    logger.info("No matched tenders; Telegram alert skipped");
  } else {
    logger.info("Telegram alert disabled");
  }

  let dedupMarked = 0;
  if (matched.length > 0 && !settings.dryRun && (!settings.telegramEnabled || telegramSent)) {
    dedupMarked = dedupStore.markSeenMany(
      matched.map((row) => [
        row.site,
        row.dedupTitle || row.title,
        row.dedupRefNumber || (row.refNumber === "N/A" ? "" : row.refNumber),
      ]),
    );
    logger.info(`Marked ${dedupMarked} delivered tenders as seen`);
  } else if (matched.length > 0 && !settings.dryRun) {
    logger.warning("Dedup marking deferred because Telegram delivery did not succeed");
  }

  const summary = buildRunSummary({
    dateStr,
    settings,
    scrapeStats,
    diagnostics,
    csvPath,
    telegramSent,
    dedupMarked,
    feedWritten,
  });
  const summaryPath = writeRunSummary(summary, settings.outputDir, logger);

  logger.info("=".repeat(60));
  logger.info(
    `Run complete in ${((performance.now() - started) / 1000).toFixed(2)}s. ` +
      `CSV: ${path.basename(csvPath)} | Summary: ${path.basename(summaryPath)} | Matches: ${matched.length}`,
  );
  logger.info("=".repeat(60));
  return summary;
}

export async function executeTelegramTest(
  settings: RuntimeSettings,
  hooks: { testSender?: () => Promise<boolean>; logger?: Logger } = {},
): Promise<RunSummary> {
  const logger = hooks.logger ?? createLogger("pipeline");
  fs.mkdirSync(settings.outputDir, { recursive: true });
  const dateStr = formatKsaDate(new Date());

  logger.info("=".repeat(60));
  logger.info(`KSA EV Tender Monitor — Telegram test started: ${dateStr}`);
  logger.info(`Settings: output_dir=${settings.outputDir} telegram_enabled=${settings.telegramEnabled}`);
  logger.info("=".repeat(60));

  const sender = hooks.testSender ?? (() => sendTelegramTestMessage({ logger }));
  let sent = false;
  if (settings.telegramEnabled) {
    sent = await sender();
  } else {
    logger.warning("Telegram test requested but Telegram is disabled");
  }

  const summary = buildRunSummary({
    dateStr,
    settings,
    scrapeStats: [],
    diagnostics: createFilterDiagnostics(0),
    telegramSent: sent,
    mode: "telegram_test",
    extraErrors: sent ? [] : ["Telegram test message was not sent"],
  });
  writeRunSummary(summary, settings.outputDir, logger);

  if (sent) {
    logger.info("Telegram test completed successfully");
  } else {
    logger.error("Telegram test failed");
  }
  return summary;
}
