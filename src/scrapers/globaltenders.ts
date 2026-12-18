import { parse as parseHtml } from "node-html-parser";
import { parseDate } from "../dates.js";
import { runWithConcurrency, safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, hasSaudiMarker, stripHtml, type ScraperContext } from "./base.js";

// Some GlobalTenders sector feeds mistag NGO tenders in other countries with a Saudi badge.
const NON_SAUDI_TITLE_SUFFIX_RE =
  /,\s*(?:Chad|Kenya|Uganda|Nigeria|India|Pakistan|Egypt|Turkey|Yemen|Oman|UAE|Qatar|Bahrain|Kuwait|Jordan|Iraq|Lebanon|Morocco|Tunisia|Sudan|Somalia|Ethiopia)\s*$/i;

/**
 * Scraper for globaltenders.com Saudi & sector listing pages using Schema.org Event microdata.
 */
export class GlobalTendersScraper extends BaseScraper {
  readonly siteName = "GlobalTenders";
  readonly baseUrl = "https://www.globaltenders.com";
  readonly allowedHosts = ["www.globaltenders.com", "globaltenders.com"] as const;

  readonly listingUrls: readonly string[] = [
    "https://www.globaltenders.com/saudi-arabia-tenders",
    "https://www.globaltenders.com/sa/saudi-arabia-electrical-equipment-tenders",
    "https://www.globaltenders.com/sa/saudi-arabia-cables-tenders",
    "https://www.globaltenders.com/sa/saudi-arabia-vehicles-tenders",
    "https://www.globaltenders.com/sa/saudi-arabia-building-construction-work-tenders",
    "https://www.globaltenders.com/sa/saudi-arabia-construction-work-tenders",
    "https://www.globaltenders.com/saudi-arabia/sa-industry-tenders",
  ];
  maxConcurrency = 4;

  parsePage(html: string): Tender[] {
    if (!html || !html.trim()) return [];
    const root = parseHtml(html);
    const tenders: Tender[] = [];

    for (const card of root.querySelectorAll('div.tender-wrap[id^="tender_"]')) {
      const address = stripHtml(card.querySelector('[itemprop="address"]')?.textContent ?? "");
      if (address && !address.toLowerCase().includes("saudi")) continue;

      const title = stripHtml(
        card.querySelector('[itemprop="summary"] [itemprop="name"]')?.textContent ??
          card.querySelector('[itemprop="name"]')?.textContent ??
          "",
      );
      if (!title || title.length < 5) continue;
      if (NON_SAUDI_TITLE_SUFFIX_RE.test(title) && !hasSaudiMarker(title)) continue;

      const refNumber = (card.getAttribute("id") ?? "").replace(/^tender_/, "").trim();
      const publishDateRaw = (card.querySelector('[itemprop="startDate"]')?.getAttribute("content") ?? "").trim();
      const closeDateRaw = (card.querySelector('[itemprop="endDate"]')?.getAttribute("content") ?? "").trim();
      const href = (card.querySelector('a[itemprop="url"]')?.getAttribute("href") ?? "").trim();
      const link = this.buildSourceUrl(href);

      tenders.push({
        site: this.siteName,
        title,
        refNumber,
        publishDate: publishDateRaw ? parseDate(publishDateRaw) : null,
        closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
        publishDateRaw,
        closeDateRaw,
        link,
        description: address || "Saudi Arabia",
        rawData: {},
      });
    }

    return tenders;
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const pageResults = await runWithConcurrency(this.listingUrls, this.maxConcurrency, async (url) => {
      try {
        const response = await safeFetchText(url, {
          allowedHosts: this.allowedHosts,
          headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
          timeoutMs: 15_000,
          logger: log,
          fetchImpl: ctx.fetchImpl,
          sleepImpl: ctx.sleepImpl,
        });
        return this.parsePage(response.text);
      } catch (err) {
        log.error(`Failed to fetch GlobalTenders ${url}: ${String(err)}`);
        this.recordRunError(`Failed to fetch GlobalTenders ${url}`, err);
        return [] as Tender[];
      }
    });

    const tenders: Tender[] = [];
    const seen = new Set<string>();
    for (const batch of pageResults) {
      for (const tender of batch) {
        const key = tender.refNumber || tender.link || tender.title;
        if (seen.has(key)) continue;
        seen.add(key);
        tenders.push(tender);
      }
    }

    log.info(`GlobalTenders total: ${tenders.length} unique Saudi tenders scraped`);
    return tenders;
  }
}
