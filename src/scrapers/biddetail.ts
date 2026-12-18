import { parse as parseHtml } from "node-html-parser";
import { parseDate } from "../dates.js";
import { runWithConcurrency, safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, stripHtml, type ScraperContext } from "./base.js";

const REGION_SUFFIX_RE = /,\s*Western Asia\s*$/i;
const HREF_ID_RE = /\/latest-tenders\/(\d+)/;

/**
 * Scraper for biddetail.com Saudi Arabia & sector listing pages (electrical, transport, construction, aviation).
 * Uses concurrency=2 to stay polite and avoid connect timeouts under burst load.
 */
export class BidDetailScraper extends BaseScraper {
  readonly siteName = "BidDetail";
  readonly baseUrl = "https://www.biddetail.com";
  readonly allowedHosts = ["www.biddetail.com", "biddetail.com"] as const;

  readonly listingPages: readonly { sector: string; url: string }[] = [
    { sector: "saudi-arabia", url: "https://www.biddetail.com/saudi-arabia-tenders" },
    { sector: "electrical", url: "https://www.biddetail.com/saudi-arabia-tenders/electrical-tenders" },
    { sector: "transport", url: "https://www.biddetail.com/saudi-arabia-tenders/transport-tenders" },
    { sector: "construction", url: "https://www.biddetail.com/saudi-arabia-tenders/construction-tenders" },
    { sector: "aviation", url: "https://www.biddetail.com/saudi-arabia-tenders/aviation-tenders" },
  ];
  maxConcurrency = 2;

  parsePage(html: string, sector: string): Tender[] {
    if (!html || !html.trim()) return [];
    const root = parseHtml(html);
    const tenders: Tender[] = [];

    for (const row of root.querySelectorAll(".tender_row")) {
      const workDesc = row.querySelector("p.workDesc");
      const noticeLink = row.querySelector("a.m-notice-text");
      const title = stripHtml(workDesc?.textContent ?? noticeLink?.getAttribute("title") ?? "");
      if (!title || title.length < 5) continue;

      const agencyLink = row.querySelector("h2 a");
      const rawAgency = stripHtml(agencyLink?.getAttribute("title") ?? agencyLink?.textContent ?? "");
      const agency = rawAgency.replace(REGION_SUFFIX_RE, "").replace(/;\s*$/, "").trim();

      const href = (noticeLink?.getAttribute("href") ?? agencyLink?.getAttribute("href") ?? "").trim();
      const link = this.buildSourceUrl(href);

      const idNodeText = stripHtml(row.querySelector("li.idno")?.textContent ?? "");
      const refNumber = idNodeText.replace(/\D+/g, "") || HREF_ID_RE.exec(href)?.[1] || "";

      const closeDateRaw = stripHtml(row.querySelector("li.dd")?.textContent ?? "");

      tenders.push({
        site: this.siteName,
        title,
        refNumber,
        publishDate: null,
        closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
        publishDateRaw: "",
        closeDateRaw,
        link,
        description: [agency, sector].filter(Boolean).join(" | ").slice(0, 500),
        rawData: {
          agency,
          activity: sector,
        },
      });
    }

    return tenders;
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const pageResults = await runWithConcurrency(this.listingPages, this.maxConcurrency, async ({ sector, url }) => {
      try {
        const response = await safeFetchText(url, {
          allowedHosts: this.allowedHosts,
          headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
          timeoutMs: 15_000,
          logger: log,
          fetchImpl: ctx.fetchImpl,
          sleepImpl: ctx.sleepImpl,
        });
        return this.parsePage(response.text, sector);
      } catch (err) {
        log.error(`Failed to fetch BidDetail ${sector}: ${String(err)}`);
        this.recordRunError(`Failed to fetch BidDetail ${sector}`, err);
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

    log.info(`BidDetail total: ${tenders.length} unique Saudi tenders scraped`);
    return tenders;
  }
}
