import { parseDate } from "../dates.js";
import { safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, type ScraperContext } from "./base.js";

/**
 * Scraper for ksatendersgate.com via its public static JSON feed (/data/tenders.json).
 *
 * Rebuilt off WordPress on 2026-11-16; /data/tenders.json is updated daily over valid HTTPS
 * and contains 13-element positional arrays:
 * [ref, region, sector, orgType, titleAr, titleEn, descAr, descEn, agencyAr, agencyEn, noticeDate, closeDate, subsector].
 */
export class KSAGateScraper extends BaseScraper {
  readonly siteName = "KSATendersGate";
  readonly baseUrl = "https://ksatendersgate.com";
  readonly allowedHosts = ["ksatendersgate.com", "www.ksatendersgate.com"] as const;
  readonly apiUrl = "https://ksatendersgate.com/data/tenders.json";

  parseRecord(record: unknown): Tender | null {
    if (!Array.isArray(record) || record.length < 12) return null;

    const refNumber = String(record[0] ?? "").trim();
    const sector = String(record[2] ?? "").trim();
    const orgType = String(record[3] ?? "").trim();
    const titleAr = String(record[4] ?? "").trim();
    const titleEn = String(record[5] ?? "").trim();
    const descAr = String(record[6] ?? "").trim();
    const descEn = String(record[7] ?? "").trim();
    const agencyAr = String(record[8] ?? "").trim();
    const agencyEn = String(record[9] ?? "").trim();
    const noticeDateRaw = String(record[10] ?? "").trim();
    const closeDateRaw = String(record[11] ?? "").trim();

    const title = titleAr || titleEn;
    if (!title) return null;

    // Combine alternate-language title, agency, and sector so both AR & EN keyword rules match.
    const secondaryTitle = titleAr && titleEn && titleEn !== titleAr ? titleEn : "";
    const description = [...new Set([secondaryTitle, descAr, descEn, agencyAr, agencyEn, sector, orgType].filter(Boolean))]
      .join(" | ")
      .slice(0, 500);

    // KSAGate frequently copies the closing deadline into r[10]; treat it as unknown when identical.
    const publishDateRaw = noticeDateRaw && noticeDateRaw !== closeDateRaw ? noticeDateRaw : "";
    const link = refNumber ? this.buildSourceUrl(`/tenders.html?q=${encodeURIComponent(refNumber)}`) : "";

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
      rawData: {
        agency: agencyAr || agencyEn,
        activity: sector,
      },
    };
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    try {
      const response = await safeFetchText(this.apiUrl, {
        allowedHosts: this.allowedHosts,
        headers: { Accept: "application/json" },
        logger: log,
        fetchImpl: ctx.fetchImpl,
        sleepImpl: ctx.sleepImpl,
      });

      const parsed = JSON.parse(response.text) as { records?: unknown };
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.records)) {
        this.recordRunError("KSAGate JSON payload missing records list");
        return [];
      }

      const tenders: Tender[] = [];
      for (const row of parsed.records) {
        const tender = this.parseRecord(row);
        if (tender) tenders.push(tender);
      }

      log.info(`KSATendersGate total: ${tenders.length} tenders scraped`);
      return tenders;
    } catch (err) {
      log.error(`Failed to fetch KSATendersGate JSON: ${String(err)}`);
      this.recordRunError("Failed to fetch KSATendersGate JSON", err);
      return [];
    }
  }
}
