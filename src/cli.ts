import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DedupStore } from "./dedup.js";
import { closeLogging, configureLogging, createLogger } from "./logger.js";
import {
  DEFAULT_CLOSE_WINDOW_DAYS,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_RUN_WINDOW_HOURS,
  PROJECT_ROOT,
  VALID_LOG_LEVELS,
  validateSettings,
  type LogLevel,
  type RuntimeSettings,
} from "./models.js";
import { executeRun, executeTelegramTest } from "./pipeline.js";
import { availableScraperNames, resolveScraperNames } from "./scrapers/index.js";

export interface ParsedCliArgs {
  purge: boolean;
  ensureDb: boolean;
  outputDir?: string;
  seenDb?: string;
  logLevel?: string;
  runWindowHours?: string;
  closeWindowDays?: string;
  dryRun: boolean;
  noTelegram: boolean;
  telegramTest: boolean;
  disableScraper: string[];
}

export function loadDotEnv(envPath: string = path.join(PROJECT_ROOT, ".env")): void {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      purge: { type: "boolean", default: false },
      "ensure-db": { type: "boolean", default: false },
      "output-dir": { type: "string" },
      "seen-db": { type: "string" },
      "log-level": { type: "string" },
      "run-window-hours": { type: "string" },
      "close-window-days": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "no-telegram": { type: "boolean", default: false },
      "telegram-test": { type: "boolean", default: false },
      "disable-scraper": { type: "string", multiple: true, default: [] },
    },
    strict: true,
    allowPositionals: false,
  });

  return {
    purge: Boolean(values.purge),
    ensureDb: Boolean(values["ensure-db"]),
    outputDir: values["output-dir"],
    seenDb: values["seen-db"],
    logLevel: values["log-level"],
    runWindowHours: values["run-window-hours"],
    closeWindowDays: values["close-window-days"],
    dryRun: Boolean(values["dry-run"]),
    noTelegram: Boolean(values["no-telegram"]),
    telegramTest: Boolean(values["telegram-test"]),
    disableScraper: values["disable-scraper"] ?? [],
  };
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || !value.trim()) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`invalid boolean value: ${value}`);
}

function parsePositiveInt(name: string, value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${name} must be an integer`);
  }
  if (parsed <= 0) {
    throw new Error(`${name} must be greater than 0`);
  }
  return parsed;
}

function splitCsv(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const val of values) {
    if (!val) continue;
    for (const part of val.split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

export function settingsFromArgs(args: ParsedCliArgs, env: NodeJS.ProcessEnv = process.env): RuntimeSettings {
  const disabledNames = splitCsv([env.TENDER_DISABLED_SCRAPERS, ...args.disableScraper]);
  const dryRun = args.dryRun || parseBool(env.TENDER_DRY_RUN, false);
  let telegramEnabled = parseBool(env.TENDER_TELEGRAM_ENABLED, true);
  if (args.telegramTest) telegramEnabled = true;
  if (args.noTelegram || dryRun) telegramEnabled = false;

  const outputDir = path.resolve(args.outputDir || env.TENDER_OUTPUT_DIR || DEFAULT_OUTPUT_DIR);
  const seenDbPath = path.resolve(args.seenDb || env.TENDER_SEEN_DB_PATH || path.join(outputDir, "seen_tenders.db"));
  const rawLevel = (args.logLevel || env.TENDER_LOG_LEVEL || "INFO").toUpperCase();
  if (!VALID_LOG_LEVELS.includes(rawLevel as LogLevel)) {
    throw new Error(`log_level must be one of ${VALID_LOG_LEVELS.join(", ")}`);
  }

  const settings: RuntimeSettings = {
    outputDir,
    seenDbPath,
    logLevel: rawLevel as LogLevel,
    runWindowHours: parsePositiveInt(
      "run_window_hours",
      args.runWindowHours ?? env.TENDER_RUN_WINDOW_HOURS,
      DEFAULT_RUN_WINDOW_HOURS,
    ),
    closeWindowDays: parsePositiveInt(
      "close_window_days",
      args.closeWindowDays ?? env.TENDER_CLOSE_WINDOW_DAYS,
      DEFAULT_CLOSE_WINDOW_DAYS,
    ),
    disabledScrapers: resolveScraperNames(disabledNames),
    telegramEnabled,
    dryRun,
    feedPath: env.TENDER_FEED_PATH ? path.resolve(env.TENDER_FEED_PATH) : null,
  };
  validateSettings(settings, availableScraperNames());
  return settings;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  loadDotEnv();
  let args: ParsedCliArgs;
  let settings: RuntimeSettings;
  try {
    args = parseCliArgs(argv);
    settings = settingsFromArgs(args);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (args.ensureDb) {
    new DedupStore(settings.seenDbPath).ensureInitialized();
    return 0;
  }

  configureLogging(settings.outputDir, settings.logLevel);
  const logger = createLogger("main");
  try {
    if (args.telegramTest) {
      const summary = await executeTelegramTest(settings, { logger });
      return summary.telegram.sent ? 0 : 1;
    }
    if (args.purge) {
      const count = new DedupStore(settings.seenDbPath).purgeOld(90);
      logger.info(`Purged ${count} old dedup records from ${settings.seenDbPath}`);
      return 0;
    }
    await executeRun(settings, { logger });
    return 0;
  } finally {
    closeLogging();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
