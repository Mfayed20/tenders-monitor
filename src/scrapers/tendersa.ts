import { parse as parseHtml } from "node-html-parser";
import { buildKsaDate, parseDate } from "../dates.js";
import { safeFetchText } from "../http.js";
import type { Tender } from "../models.js";
import { BaseScraper, stripHtml, type ScraperContext } from "./base.js";

const TENDER_ID_RE = /\/tender\/(\d+)\b/i;
const DAY_MONTH_RE = /^(\d{1,2})\/(\d{1,2})$/;
const KSA_OFFSET_MS = 3 * 3600 * 1000;

function parseDayMonth(raw: string, referenceNow: Date): Date | null {
  const match = DAY_MONTH_RE.exec(raw.trim());
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const ksaYear = new Date(referenceNow.getTime() + KSA_OFFSET_MS).getUTCFullYear();
  let dt = buildKsaDate(ksaYear, month, day);
  if (!dt) return null;
  // Year rollover guard: e.g. on Jan 2, "31/12" belongs to the previous year.
  if (dt.getTime() - referenceNow.getTime() > 7 * 24 * 3600 * 1000) {
    dt = buildKsaDate(ksaYear - 1, month, day);
  }
  return dt;
}

/**
 * Scraper for tendersa.com via its robots.txt-allowed homepage (GET /Default.aspx).
 *
 * robots.txt explicitly disallows /api/ while allowing /Default.aspx, which server-renders:
 * - "Latest tenders" (ul.tg-latest-list li): 20 freshest Saudi tenders with DD/MM publish dates.
 * - "Exclusive with us" (h6.box-title with 2 <small> tags): 10 Saudi tenders with DD/MM/YYYY + publisher.
 * (1-<small> "Most Viewed" / "Free Tenders" cards include non-Saudi regional notices and are skipped.)
 */
export class TendersaScraper extends BaseScraper {
  readonly siteName = "TenderSA";
  readonly baseUrl = "https://www.tendersa.com";
  readonly allowedHosts = ["www.tendersa.com", "tendersa.com"] as const;
  readonly listingUrl = "https://www.tendersa.com/Default.aspx";

  parsePage(html: string, referenceNow: Date = new Date()): Tender[] {
    if (!html || !html.trim()) return [];
    const root = parseHtml(html);
    const tenders: Tender[] = [];
    const seen = new Set<string>();

    const addTender = (tender: Tender): void => {
      const dedupKey = tender.refNumber || tender.link;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      tenders.push(tender);
    };

    for (const item of root.querySelectorAll("ul.tg-latest-list li")) {
      const linkEl = item.querySelector('a[href*="/tender/"]');
      if (!linkEl) continue;

      const title = stripHtml(linkEl.textContent);
      if (!title || title.length < 5) continue;

      const href = (linkEl.getAttribute("href") ?? "").trim();
      const link = this.buildSourceUrl(href);
      if (!link) continue;

      const refNumber = TENDER_ID_RE.exec(href)?.[1] ?? "";
      const dateRaw = stripHtml(item.querySelector("bdi.tg-latest-date")?.textContent ?? "");
      const publishDate = dateRaw ? parseDayMonth(dateRaw, referenceNow) : null;

      addTender({
        site: this.siteName,
        title,
        refNumber,
        publishDate,
        closeDate: null,
        publishDateRaw: dateRaw,
        closeDateRaw: "",
        link,
        description: "",
        rawData: {},
      });
    }

    for (const box of root.querySelectorAll("h6.box-title")) {
      const smalls = box.querySelectorAll("small");
      // Require 2 <small> tags (date + publisher) to skip non-Saudi 1-<small> regional cards.
      if (smalls.length < 2) continue;

      const linkEl = box.querySelector('a[href*="/tender/"]');
      if (!linkEl) continue;

      const title = stripHtml(linkEl.textContent);
      if (!title || title.length < 5) continue;

      const href = (linkEl.getAttribute("href") ?? "").trim();
      const link = this.buildSourceUrl(href);
      if (!link) continue;

      const refNumber = TENDER_ID_RE.exec(href)?.[1] ?? "";
      const publishDateRaw = stripHtml(smalls[0]!.textContent);
      const agency = stripHtml(smalls[1]!.textContent);
      const publishDate = publishDateRaw ? parseDate(publishDateRaw, { allowAmbiguousDayFirst: true }) : null;

      addTender({
        site: this.siteName,
        title,
        refNumber,
        publishDate,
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
    const now = ctx.now?.() ?? new Date();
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

      const tenders = this.parsePage(response.text, now);
      log.info(`TenderSA total: ${tenders.length} tenders scraped`);
      return tenders;
    } catch (err) {
      log.error(`Failed to scrape TenderSA homepage: ${String(err)}`);
      this.recordRunError("Failed to scrape TenderSA homepage", err);
      return [];
    }
  }
}
