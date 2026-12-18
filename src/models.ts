import path from "node:path";
import { fileURLToPath } from "node:url";

// Tenders published in the last 30 days and closing within a year. The dedup database stops
// repeats, so a wide window only means a missed run or a slow source is caught up later.
export const DEFAULT_RUN_WINDOW_HOURS = 720;
export const DEFAULT_CLOSE_WINDOW_DAYS = 365;

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(currentDir, currentDir.endsWith(path.join("dist", "src")) ? "../.." : "..");
export const DEFAULT_OUTPUT_DIR = path.join(PROJECT_ROOT, "output");

export const VALID_LOG_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] as const;
export type LogLevel = (typeof VALID_LOG_LEVELS)[number];

export type CompanyMatch = "Climatech" | "EVS" | "Both";

export interface TenderExtraData {
  etimad_stender_id?: string;
  etimad_tender_id?: string;
  etimad_competition_number?: string;
  etimad_status?: string;
  agency?: string;
  activity?: string;
  tender_type?: string;
  questions_by?: string;
  opens?: string;
  documents_price?: number;
  branch?: string;
}

export interface Tender {
  site: string;
  title: string;
  refNumber: string;
  publishDate: Date | null;
  closeDate: Date | null;
  publishDateRaw: string;
  closeDateRaw: string;
  link: string;
  description: string;
  rawData: TenderExtraData;
}

export interface TenderRow {
  site: string;
  title: string;
  refNumber: string;
  publishDate: string;
  closeDate: string;
  daysLeft: number | null;
  link: string;
  companyMatch: CompanyMatch;
  matchedKeywords: string;
  description: string;
  dedupTitle: string;
  dedupRefNumber: string;
  source?: Tender;
}

export interface FilterDiagnostics {
  rawTotal: number;
  matchedTotal: number;
  matchedCounts: Map<string, number>;
  rejectCounts: Map<string, Map<string, number>>;
}

export function createFilterDiagnostics(rawTotal = 0): FilterDiagnostics {
  return {
    rawTotal,
    matchedTotal: 0,
    matchedCounts: new Map(),
    rejectCounts: new Map(),
  };
}

export function recordReject(diag: FilterDiagnostics, site: string, reason: string): void {
  let siteCounts = diag.rejectCounts.get(site);
  if (!siteCounts) {
    siteCounts = new Map();
    diag.rejectCounts.set(site, siteCounts);
  }
  siteCounts.set(reason, (siteCounts.get(reason) ?? 0) + 1);
}

export function recordMatch(diag: FilterDiagnostics, site: string): void {
  diag.matchedCounts.set(site, (diag.matchedCounts.get(site) ?? 0) + 1);
}

export function totalRejected(diag: FilterDiagnostics): number {
  let total = 0;
  for (const counts of diag.rejectCounts.values()) {
    for (const count of counts.values()) {
      total += count;
    }
  }
  return total;
}

export type ScraperStatus = "ok" | "partial_failure" | "failed" | "disabled";

export interface ScraperRunStats {
  site: string;
  rawCount: number;
  elapsedSeconds: number;
  error: string;
  fatal: boolean;
  disabled: boolean;
}

export function scraperStatus(stats: ScraperRunStats): ScraperStatus {
  if (stats.disabled) return "disabled";
  if (stats.error) return stats.fatal ? "failed" : "partial_failure";
  return "ok";
}

export interface RuntimeSettings {
  outputDir: string;
  seenDbPath: string;
  logLevel: LogLevel;
  runWindowHours: number;
  closeWindowDays: number;
  disabledScrapers: Set<string>;
  telegramEnabled: boolean;
  dryRun: boolean;
  feedPath: string | null;
}

export function validateSettings(settings: RuntimeSettings, availableScrapers?: Set<string>): void {
  if (!VALID_LOG_LEVELS.includes(settings.logLevel)) {
    throw new Error(`logLevel must be one of ${VALID_LOG_LEVELS.join(", ")}`);
  }
  if (!Number.isInteger(settings.runWindowHours) || settings.runWindowHours <= 0) {
    throw new Error("run_window_hours must be greater than 0");
  }
  if (!Number.isInteger(settings.closeWindowDays) || settings.closeWindowDays <= 0) {
    throw new Error("close_window_days must be greater than 0");
  }
  if (availableScrapers) {
    const unknown = [...settings.disabledScrapers].filter((s) => !availableScrapers.has(s)).sort();
    if (unknown.length > 0) {
      throw new Error(`unknown disabled scraper(s): ${unknown.join(", ")}`);
    }
  }
}

/** Exact climatech-crm tender-feed v1 contract (mirrors climatech-crm/app/src/worker/tenderFeed.ts). */
export interface FeedTender {
  key: string;
  site: string;
  ref: string;
  title: string;
  link: string;
  published: string;
  closes: string;
  company: CompanyMatch | string;
  keywords: string;
  agency: string;
  activity: string;
  description: string;
  first_seen: string;
  tender_type?: string;
  questions_by?: string;
  opens?: string;
  documents_price?: number;
  branch?: string;
}

export interface FeedSource {
  site: string;
  status: ScraperStatus;
  raw_count: number;
  matched_count: number;
  error: string;
}

export interface FeedPayload {
  version: 1;
  generated_at: string;
  status: "ok" | "partial_failure";
  sources: FeedSource[];
  tenders: FeedTender[];
}
