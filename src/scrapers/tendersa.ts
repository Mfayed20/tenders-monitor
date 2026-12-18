import { parse as parseHtml } from "node-html-parser";
import { parseDate } from "../dates.js";
import { safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, stripHtml, type ScraperContext } from "./base.js";

const TENDER_ID_RE = /\/tender\/(\d+)\b/i;

/**
 * Scraper for tendersa.com via its robots.txt-allowed homepage (GET /Default.aspx).
 *
 * robots.txt explicitly disallows /api/ while explicitly allowing /Default.aspx, which
 * server-renders ~45 fresh Saudi tender cards with publish dates, titles, and publishers.
 */
export class TendersaScraper extends BaseScraper {
  readonly siteName = "TenderSA";
  readonly baseUrl = "https://www.tendersa.com";
  readonly allowedHosts = ["www.tendersa.com", "tendersa.com"] as const;
  readonly listingUrl = "https://www.tendersa.com/Default.aspx";

  parsePage(html: string): Tender[] {
    if (!html || !html.trim()) return [];
    const root = parseHtml(html);
    const tenders: Tender[] = [];
    const seen = new Set<string>();

    for (const box of root.querySelectorAll("h6.box-title")) {
      const linkEl = box.querySelector('a[href*="/tender/"]');
      if (!linkEl) continue;

      const title = stripHtml(linkEl.textContent);
      if (!title || title.length < 5) continue;

      const href = (linkEl.getAttribute("href") ?? "").trim();
      const link = this.buildSourceUrl(href);
      if (!link) continue;

      const idMatch = TENDER_ID_RE.exec(href);
      const refNumber = idMatch?.[1] ?? "";
      const dedupKey = refNumber || link;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const smalls = box.querySelectorAll("small");
      const publishDateRaw = smalls[0] ? stripHtml(smalls[0].textContent) : "";
      const agency = smalls[1] ? stripHtml(smalls[1].textContent) : "";

      tenders.push({
        site: this.siteName,
        title,
        refNumber,
        // TenderSA homepage dates are day-first ("14/12/2026").
        publishDate: publishDateRaw ? parseDate(publishDateRaw, { allowAmbiguousDayFirst: true }) : null,
        closeDate: null,
        publishDateRaw,
        closeDateRaw: "",
        link,
        description: agency,
        rawData: agency ? { agency } : {},
      });
    }

    return tenders;
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    try {
      const response = await safeFetchText(this.listingUrl, {
        allowedHosts: this.allowedHosts,
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
        },
        logger: log,
        fetchImpl: ctx.fetchImpl,
        sleepImpl: ctx.sleepImpl,
      });

      const tenders = this.parsePage(response.text);
      log.info(`TenderSA total: ${tenders.length} tenders scraped`);
      return tenders;
    } catch (err) {
      log.error(`Failed to scrape TenderSA homepage: ${String(err)}`);
      this.recordRunError("Failed to scrape TenderSA homepage", err);
      return [];
    }
  }
}
