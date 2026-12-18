import { parseDate } from "../dates.js";
import { runWithConcurrency, safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, hasSaudiMarker, stripHtml, type ScraperContext } from "./base.js";

export interface TendersInfoRecord {
  site_tender_id?: string | number | null;
  region_name?: string | null;
  sector_name?: string | null;
  tender_sector?: string | null;
  short_desc?: string | null;
  date_c?: string | null;
  doc_last?: string | null;
  url?: string | null;
  organisation_h?: string | null;
}

interface TendersInfoPageResponse {
  recordsTotal?: number | string;
  data?: unknown;
}

/**
 * Scraper for tendersinfo.com via its DataTables AJAX endpoint (POST /esearch/tender_sector_test).
 *
 * External constraints:
 * - Must pass country_code="SA", place_txt="Saudi Arabia", authoritytxt="[]", isGem="0", gemtender="0"
 *   (matching global-saudi-arabia-tenders.php); omitting country_code causes the server to return Indian tenders.
 * - Unbounded 10-way concurrent bursts trigger HTTP 429s; cap concurrency to 2 after probing page 1 for recordsTotal.
 */
export class TendersInfoScraper extends BaseScraper {
  readonly siteName = "TendersInfo";
  readonly baseUrl = "https://www.tendersinfo.com";
  readonly allowedHosts = ["www.tendersinfo.com", "tendersinfo.com"] as const;
  readonly apiUrl = "https://www.tendersinfo.com/esearch/tender_sector_test";

  readonly saudiCountryId = "0300682";
  readonly noticeType = "1, 3, 8";
  pageSize = 50;
  maxPages = 10;
  maxConcurrency = 2;

  buildPayload(draw: number, start: number): URLSearchParams {
    return new URLSearchParams({
      draw: String(draw),
      start: String(start),
      length: String(this.pageSize),
      "columns[0][data]": "site_tender_id",
      "columns[1][data]": "region_name",
      "columns[2][data]": "date_c",
      "columns[3][data]": "short_desc",
      "columns[4][data]": "doc_last",
      sectortxt: "",
      countrytxt: this.saudiCountryId,
      region_txt: "",
      country_code: "SA",
      place_txt: "Saudi Arabia",
      cpvtxt: "",
      notice_type: this.noticeType,
      authoritytxt: "[]",
      isGem: "0",
      gemtender: "0",
    });
  }

  parseRecord(record: TendersInfoRecord): Tender | null {
    const title = stripHtml(record.short_desc);
    if (!title || title.length < 5) return null;

    const refNumber = String(record.site_tender_id ?? "").trim();
    const publishDateRaw = stripHtml(record.date_c);
    const closeDateRaw = stripHtml(record.doc_last);
    const link = this.buildSourceUrl(String(record.url ?? ""));

    const sector = stripHtml(record.sector_name || record.tender_sector);
    const region = stripHtml(record.region_name);
    const org = stripHtml(record.organisation_h);
    const description = [sector, region, org].filter(Boolean).join(" | ").slice(0, 500);

    return {
      site: this.siteName,
      title,
      refNumber,
      publishDate: publishDateRaw ? parseDate(publishDateRaw) : null,
      closeDate: closeDateRaw ? parseDate(closeDateRaw) : null,
      publishDateRaw,
      closeDateRaw,
      link,
      description,
      rawData: { activity: sector },
    };
  }

  private async fetchPage(pageNum: number, ctx: ScraperContext): Promise<TendersInfoPageResponse | null> {
    const log = ctx.logger ?? this.log();
    const start = (pageNum - 1) * this.pageSize;
    log.info(`Fetching TendersInfo Saudi page ${pageNum}`);
    try {
      const response = await safeFetchText(this.apiUrl, {
        method: "POST",
        allowedHosts: this.allowedHosts,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Requested-With": "XMLHttpRequest",
          Referer: "https://www.tendersinfo.com/global-saudi-arabia-tenders.php",
          Origin: "https://www.tendersinfo.com",
        },
        body: this.buildPayload(pageNum, start).toString(),
        timeoutMs: 30_000,
        logger: log,
        fetchImpl: ctx.fetchImpl,
        sleepImpl: ctx.sleepImpl,
      });
      return JSON.parse(response.text) as TendersInfoPageResponse;
    } catch (err) {
      log.error(`Failed to fetch TendersInfo Saudi page ${pageNum}: ${String(err)}`);
      this.recordRunError(`Failed to fetch TendersInfo Saudi page ${pageNum}`, err);
      return null;
    }
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const firstPage = await this.fetchPage(1, ctx);
    const pages: { pageNum: number; data: TendersInfoPageResponse | null }[] = [{ pageNum: 1, data: firstPage }];

    let totalPages = this.maxPages;
    if (firstPage && firstPage.recordsTotal !== undefined) {
      const total = Number(firstPage.recordsTotal);
      if (Number.isFinite(total) && total >= 0) {
        totalPages = Math.min(this.maxPages, Math.max(1, Math.ceil(total / this.pageSize)));
      }
    }

    const firstHasRows = firstPage === null || (Array.isArray(firstPage.data) && firstPage.data.length > 0);
    if (totalPages > 1 && firstHasRows) {
      const remainingNums = Array.from({ length: totalPages - 1 }, (_, idx) => idx + 2);
      const rest = await runWithConcurrency(remainingNums, this.maxConcurrency, async (pageNum) => ({
        pageNum,
        data: await this.fetchPage(pageNum, ctx),
      }));
      pages.push(...rest);
    }

    const tenders: Tender[] = [];
    const seenIds = new Set<string>();
    for (const { pageNum, data } of pages) {
      if (!data || !Array.isArray(data.data)) continue;
      log.info(`TendersInfo Saudi page ${pageNum}: ${data.data.length} records (total: ${data.recordsTotal ?? "?"})`);
      for (const raw of data.data) {
        if (!raw || typeof raw !== "object") continue;
        const record = raw as TendersInfoRecord;
        const tenderId = String(record.site_tender_id ?? "");
        if (tenderId && seenIds.has(tenderId)) continue;
        if (tenderId) seenIds.add(tenderId);

        const region = stripHtml(record.region_name);
        if (!hasSaudiMarker(region)) continue;

        const tender = this.parseRecord(record);
        if (tender) tenders.push(tender);
      }
    }

    log.info(`TendersInfo total: ${tenders.length} tenders scraped`);
    return tenders;
  }
}
