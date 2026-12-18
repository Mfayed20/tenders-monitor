import type { Logger } from "../logger.js";
import type { BaseScraper } from "./base.js";
import { BidDetailScraper } from "./biddetail.js";
import { EtimadScraper } from "./etimad.js";
import { GlobalTendersScraper } from "./globaltenders.js";
import { KSAGateScraper } from "./ksagate.js";
import { NextBidSaScraper } from "./nextbidsa.js";
import { SamGovScraper } from "./samgov.js";
import { TendersaScraper } from "./tendersa.js";
import { TendersInfoScraper } from "./tendersinfo.js";
import { TendersOnTimeScraper } from "./tendersontime.js";

export type ScraperConstructor = new (logger?: Logger) => BaseScraper;

export const SCRAPER_CLASSES: readonly ScraperConstructor[] = [
  EtimadScraper,
  KSAGateScraper,
  TendersaScraper,
  TendersInfoScraper,
  TendersOnTimeScraper,
  NextBidSaScraper,
  GlobalTendersScraper,
  BidDetailScraper,
  SamGovScraper,
];

const NAME_SEP_RE = /[\s_-]+/g;

function normalizeScraperName(name: string): string {
  return name.toLowerCase().replace(NAME_SEP_RE, "");
}

function registeredSiteNames(): string[] {
  return SCRAPER_CLASSES.map((Cls) => new Cls().siteName);
}

export function availableScraperNames(): Set<string> {
  return new Set(registeredSiteNames());
}

export function buildScrapers(disabled?: ReadonlySet<string>, logger?: Logger): BaseScraper[] {
  return SCRAPER_CLASSES.map((Cls) => new Cls(logger)).filter((s) => !disabled?.has(s.siteName));
}

export function resolveScraperNames(names: readonly string[]): Set<string> {
  const byNorm = new Map(registeredSiteNames().map((site) => [normalizeScraperName(site), site]));
  const resolved = new Set<string>();
  const unknown: string[] = [];

  for (const name of names) {
    const match = byNorm.get(normalizeScraperName(name));
    if (match) {
      resolved.add(match);
    } else {
      unknown.push(name);
    }
  }
  if (unknown.length > 0) {
    throw new Error(`unknown disabled scraper(s): ${unknown.sort().join(", ")}`);
  }
  return resolved;
}
