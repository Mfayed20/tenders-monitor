import { parse as parseHtml } from "node-html-parser";
import { parseDate } from "../dates.js";
import { safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, stripHtml, type ScraperContext } from "./base.js";

export interface TendersOnTimeRecord {
  ID?: string | number | null;
  Tender_Summery?: string | null;
  Bid_Deadline_1?: string | null;
  detlink?: string | null;
  Description?: string | null;
  Country_Name?: string | null;
}

/**
 * Scraper for tendersontime.com via POST /ApiTenders/getTenderDetails (form-urlencoded),
 * falling back to parsing visible listing HTML if API page 1 fails.
 */
export class TendersOnTimeScraper extends BaseScraper {
  readonly siteName = "TendersOnTime";
  readonly baseUrl = "https://www.tendersontime.com";
  readonly allowedHosts = ["www.tendersontime.com", "tendersontime.com"] as const;
  readonly listingUrl = "https://www.tendersontime.com/saudi-arabia-tenders/";
  readonly apiUrl = "https://www.tendersontime.com/ApiTenders/getTenderDetails";

  maxPages = 10;
  maxConcurrency = 4;
  retryBaseDelayMs = 2000;
  retryMaxDelayMs = 10_000;

  parseRecord(record: TendersOnTimeRecord): Tender | null {
    const title = String(record.Tender_Summery ?? "").trim();
    if (!title || title.length < 5) return null;

    const refNumber = String(record.ID ?? "").trim();
    const closeDateRaw = String(record.Bid_Deadline_1 ?? "").trim();
    const link = this.buildSourceUrl(String(record.detlink ?? ""));

    return {
      site: this.siteName,
      title,
      refNumber,
      publishDate: null,
      closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
      publishDateRaw: "",
      closeDateRaw,
      link,
      description: String(record.Description ?? ""),
      rawData: {},
    };
  }

  parseListingPage(html: string): Tender[] {
    if (!html || !html.trim()) return [];
    const root = parseHtml(html);
    const tenders: Tender[] = [];
    const seenIds = new Set<string>();

    for (const box of root.querySelectorAll(".listingbox")) {
      const titleLink = box.querySelector("a.givemeEllipsis2[href], a[href*='/tenders-details/']");
      const titleNode = box.querySelector(".listing-summary");
      const title = stripHtml(titleNode?.textContent ?? titleLink?.textContent ?? "");
      if (!title || title.length < 5) continue;

      const country = box.querySelector(".purchase-box strong");
      if (country && !stripHtml(country.textContent).toLowerCase().includes("saudi")) {
        continue;
      }

      let refNumber = "";
      let closeDateRaw = "";
      for (const item of box.querySelectorAll(".list-data")) {
        const text = stripHtml(item.textContent);
        const strong = item.querySelector("strong");
        const value = strong ? stripHtml(strong.textContent) : "";
        if (text.includes("TOT Reference No")) {
          refNumber = value;
        } else if (text.includes("Deadline") && !closeDateRaw) {
          closeDateRaw = value;
        }
      }

      const link = this.buildSourceUrl((titleLink?.getAttribute("href") ?? "").trim());
      const dedupKey = refNumber || link || title;
      if (seenIds.has(dedupKey)) continue;
      seenIds.add(dedupKey);

      tenders.push({
        site: this.siteName,
        title,
        refNumber,
        publishDate: null,
        closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
        publishDateRaw: "",
        closeDateRaw,
        link,
        description: title,
        rawData: {},
      });
    }
    return tenders;
  }

  private async fetchPage(pageNum: number, ctx: ScraperContext): Promise<unknown> {
    const response = await safeFetchText(this.apiUrl, {
      method: "POST",
      allowedHosts: this.allowedHosts,
      headers: {
        Accept: "application/json, text/plain, */*",
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: this.listingUrl,
        Origin: this.baseUrl,
      },
      body: `regionkey=saudi-arabia-tenders&startpage=${pageNum}`,
      timeoutMs: 20_000,
      baseDelayMs: this.retryBaseDelayMs,
      maxDelayMs: this.retryMaxDelayMs,
      logger: ctx.logger ?? this.log(),
      fetchImpl: ctx.fetchImpl,
      sleepImpl: ctx.sleepImpl,
    });
    return JSON.parse(response.text);
  }

  private async fetchListingHtml(ctx: ScraperContext): Promise<string> {
    const response = await safeFetchText(this.listingUrl, {
      allowedHosts: this.allowedHosts,
      headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      timeoutMs: 20_000,
      baseDelayMs: this.retryBaseDelayMs,
      maxDelayMs: this.retryMaxDelayMs,
      logger: ctx.logger ?? this.log(),
      fetchImpl: ctx.fetchImpl,
      sleepImpl: ctx.sleepImpl,
    });
    return response.text;
  }

  private collectRecords(data: unknown, seenIds: Set<string>, out: Tender[]): number {
    const records =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as { tenderDetails?: unknown }).tenderDetails
        : data;
    if (!Array.isArray(records)) return 0;

    for (const raw of records) {
      if (!raw || typeof raw !== "object") continue;
      const record = raw as TendersOnTimeRecord;
      const country = String(record.Country_Name ?? "").toLowerCase();
      if (country && !country.includes("saudi")) continue;

      const tenderId = String(record.ID ?? "");
      if (tenderId && seenIds.has(tenderId)) continue;
      if (tenderId) seenIds.add(tenderId);

      const tender = this.parseRecord(record);
      if (tender) out.push(tender);
    }
    return records.length;
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const tenders: Tender[] = [];
    const seenIds = new Set<string>();

    log.info("Fetching TendersOnTime page 1");
    let firstData: unknown;
    try {
      firstData = await this.fetchPage(1, ctx);
    } catch (err) {
      log.warning(`TendersOnTime API page 1 failed; falling back to listing HTML: ${String(err)}`);
      try {
        const html = await this.fetchListingHtml(ctx);
        tenders.push(...this.parseListingPage(html));
      } catch (fallbackErr) {
        log.error(`Failed to fetch TendersOnTime listing fallback: ${String(fallbackErr)}`);
        this.recordRunError("Failed to fetch TendersOnTime listing fallback", fallbackErr);
      }
      log.info(`TendersOnTime total: ${tenders.length} tenders scraped`);
      return tenders;
    }

    const firstCount = this.collectRecords(firstData, seenIds, tenders);
    log.info(`TendersOnTime page 1: ${firstCount} records`);
    if (firstCount === 0) {
      log.info(`TendersOnTime total: ${tenders.length} tenders scraped`);
      return tenders;
    }

    for (let batchStart = 2; batchStart <= this.maxPages; batchStart += this.maxConcurrency) {
      const batchPages: number[] = [];
      for (let p = batchStart; p < batchStart + this.maxConcurrency && p <= this.maxPages; p += 1) {
        batchPages.push(p);
      }

      const batchResults = await Promise.all(
        batchPages.map(async (pageNum) => {
          log.info(`Fetching TendersOnTime page ${pageNum}`);
          try {
            return { pageNum, data: await this.fetchPage(pageNum, ctx), error: null as unknown };
          } catch (err) {
            return { pageNum, data: null as unknown, error: err };
          }
        }),
      );

      let stop = false;
      for (const { pageNum, data, error } of batchResults) {
        if (error) {
          log.error(`Failed to fetch TendersOnTime page ${pageNum}: ${String(error)}`);
          this.recordRunError(`Failed to fetch TendersOnTime page ${pageNum}`, error);
          stop = true;
          break;
        }
        const count = this.collectRecords(data, seenIds, tenders);
        log.info(`TendersOnTime page ${pageNum}: ${count} records`);
        if (count === 0) {
          stop = true;
          break;
        }
      }
      if (stop) break;
    }

    log.info(`TendersOnTime total: ${tenders.length} tenders scraped`);
    return tenders;
  }
}
