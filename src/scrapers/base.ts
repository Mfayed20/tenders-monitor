import type { FetchLike } from "../http.js";
import { createLogger, type Logger } from "../logger.js";
import type { Tender } from "../models.js";

const HTML_TAG_RE = /<[^>]+>/g;
const WS_RE = /\s+/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
const HTML_ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;

export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(HTML_ENTITY_RE, (full, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[lower] ?? full;
  });
}

export function stripHtml(input: unknown): string {
  if (input === null || input === undefined) return "";
  let text = String(input);
  if (!text) return "";
  if (text.includes("<")) {
    text = text.replace(HTML_TAG_RE, " ");
  }
  if (text.includes("&")) {
    text = decodeHtmlEntities(text);
  }
  return text.replace(WS_RE, " ").trim();
}

export const SAUDI_TEXT_MARKERS: readonly string[] = [
  "saudi",
  "saudi arabia",
  "kingdom of saudi arabia",
  "ksa",
  "riyadh",
  "jeddah",
  "dammam",
  "makkah",
  "mecca",
  "madinah",
  "medina",
  "khobar",
  "al khobar",
  "dhahran",
  "jubail",
  "yanbu",
  "tabuk",
  "qassim",
  "abha",
  "jazan",
  "jizan",
  "najran",
  "hail",
  "ha'il",
  "taif",
];

const SAUDI_MARKER_RE = new RegExp(
  `\\b(?:${SAUDI_TEXT_MARKERS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
  "i",
);

export function hasSaudiMarker(text: string): boolean {
  return Boolean(text && SAUDI_MARKER_RE.test(text));
}

export interface ScraperContext {
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
  now?: () => Date;
  logger?: Logger;
}

export abstract class BaseScraper {
  abstract readonly siteName: string;
  abstract readonly baseUrl: string;
  abstract readonly allowedHosts: readonly string[];

  runErrors: string[] = [];
  protected logger: Logger;

  constructor(logger?: Logger) {
    this.logger = logger ?? createLogger("scraper");
  }

  protected log(): Logger {
    return this.logger.child(`scraper.${this.siteName}`);
  }

  resetRunErrors(): void {
    this.runErrors = [];
  }

  recordRunError(message: string, err?: unknown): void {
    if (err === undefined) {
      this.runErrors.push(message);
      return;
    }
    const errText = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    this.runErrors.push(`${message}: ${errText}`);
  }

  buildSourceUrl(href: string, baseUrlOverride?: string): string {
    const trimmed = href.trim();
    if (!trimmed) return "";
    let resolved: URL;
    try {
      resolved = new URL(trimmed, baseUrlOverride ?? this.baseUrl);
    } catch {
      this.log().warning(`Rejected malformed ${this.siteName} link: ${trimmed}`);
      return "";
    }
    const allowed = this.allowedHosts.map((h) => h.toLowerCase());
    if (resolved.protocol !== "https:" || !allowed.includes(resolved.hostname.toLowerCase())) {
      this.log().warning(`Rejected unexpected ${this.siteName} link host/scheme: ${resolved.toString()}`);
      return "";
    }
    return resolved.toString();
  }

  abstract scrape(ctx?: ScraperContext): Promise<Tender[]>;
}
