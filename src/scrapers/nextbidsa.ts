import { parse as parseHtml } from "node-html-parser";
import { parseDate } from "../dates.js";
import { runWithConcurrency, safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, stripHtml, type ScraperContext } from "./base.js";

const CLOSES_PREFIX_RE = /^Closes\s*:\s*/i;

/**
 * Scraper for nextbidsa.com static SSR sector pages (/en/intelligence/tenders/<sector>).
 *
 * robots.txt explicitly allows static sector paths (and disallows query-string searches).
 * Cards link directly to official tenders.etimad.sa visitor detail pages, catching open Saudi
 * tenders published earlier than Etimad's 96-hour rolling lookback.
 */
export class NextBidSaScraper extends BaseScraper {
  readonly siteName = "NextBidSA";
  readonly baseUrl = "https://nextbidsa.com";
  readonly allowedHosts = ["nextbidsa.com", "www.nextbidsa.com", "tenders.etimad.sa"] as const;

  readonly sectors: readonly string[] = [
    "energy-water",
    "construction",
    "facilities-management",
    "trade",
    "transport-logistics",
    "industry-manufacturing",
    "petroleum-mining",
    "other-services",
  ];
  maxConcurrency = 4;

  parseSectorPage(html: string, sectorSlug: string): Tender[] {
    if (!html || !html.trim()) return [];
    const root = parseHtml(html);
    const tenders: Tender[] = [];

    for (const item of root.querySelectorAll("li")) {
      const linkEl = item.querySelector('a[href*="tenders.etimad.sa/Tender/DetailsForVisitor"]');
      if (!linkEl) continue;

      const href = (linkEl.getAttribute("href") ?? "").trim();
      const link = this.buildSourceUrl(href);
      if (!link) continue;

      const divs = item.querySelectorAll("div");
      const title = divs[0] ? stripHtml(divs[0].textContent) : "";
      if (!title || title.length < 5) continue;

      const agency = divs[1] ? stripHtml(divs[1].textContent) : "";

      let closeDateRaw = "";
      for (const span of item.querySelectorAll("span")) {
        const text = stripHtml(span.textContent);
        if (CLOSES_PREFIX_RE.test(text)) {
          closeDateRaw = text.replace(CLOSES_PREFIX_RE, "").trim();
          break;
        }
      }

      let refNumber = "";
      try {
        refNumber = new URL(link).searchParams.get("STenderId")?.trim() ?? "";
      } catch {
        // leave refNumber empty on malformed query
      }

      tenders.push({
        site: this.siteName,
        title,
        refNumber,
        publishDate: null,
        closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
        publishDateRaw: "",
        closeDateRaw,
        link,
        description: [agency, sectorSlug].filter(Boolean).join(" | ").slice(0, 500),
        rawData: {
          agency,
          activity: sectorSlug,
        },
      });
    }

    return tenders;
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const pageResults = await runWithConcurrency(this.sectors, this.maxConcurrency, async (sector) => {
      const url = `${this.baseUrl}/en/intelligence/tenders/${sector}`;
      try {
        const response = await safeFetchText(url, {
          allowedHosts: ["nextbidsa.com", "www.nextbidsa.com"],
          headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
          timeoutMs: 15_000,
          logger: log,
          fetchImpl: ctx.fetchImpl,
          sleepImpl: ctx.sleepImpl,
        });
        return this.parseSectorPage(response.text, sector);
      } catch (err) {
        log.error(`Failed to fetch NextBidSA sector ${sector}: ${String(err)}`);
        this.recordRunError(`Failed to fetch NextBidSA sector ${sector}`, err);
        return [] as Tender[];
      }
    });

    const tenders: Tender[] = [];
    const seen = new Set<string>();
    for (const batch of pageResults) {
      for (const tender of batch) {
        const key = tender.refNumber || tender.link;
        if (seen.has(key)) continue;
        seen.add(key);
        tenders.push(tender);
      }
    }

    log.info(`NextBidSA total: ${tenders.length} unique open tenders scraped across ${this.sectors.length} sectors`);
    return tenders;
  }
}
