import { buildKsaDate, formatKsaIso } from "../dates.js";
import { CookieJar, HttpStatusError, safeFetchText } from "../http.js";
import type { Tender, TenderExtraData } from "../models.js";
import { BaseScraper, type ScraperContext } from "./base.js";

const WS_RE = /\s+/g;
const API_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/;

export interface EtimadApiRecord {
  tenderId?: number | string | null;
  tenderIdString?: string | null;
  referenceNumber?: string | null;
  tenderName?: string | null;
  tenderNumber?: string | null;
  tenderStatusName?: string | null;
  tenderTypeName?: string | null;
  agencyName?: string | null;
  branchName?: string | null;
  tenderActivityName?: string | null;
  submitionDate?: string | null;
  lastOfferPresentationDate?: string | null;
  lastEnqueriesDate?: string | null;
  offersOpeningDate?: string | null;
  condetionalBookletPrice?: number | null;
  buyingCost?: number | null;
}

/**
 * Scraper for tenders.etimad.sa via AllSupplierTendersForVisitorAsync (plain HTTP/1.1).
 *
 * External constraints discovered from live probes (2026-12-18):
 * - Server caps responses at 24 records/page regardless of PageSize.
 * - Pages MUST be fetched sequentially starting at page 1 on one cookie-preserving client
 *   (concurrent requests or cold jumps to page > 1 return HTTP 400).
 * - Server returns exact X-Rate-Limit-Remaining / X-Rate-Limit-Reset headers (20 req/min).
 *   A normal 12-14 page lookback fits inside one bucket without 3.5s sleeps.
 */
export class EtimadScraper extends BaseScraper {
  readonly siteName = "Etimad";
  readonly baseUrl = "https://tenders.etimad.sa";
  readonly allowedHosts = ["tenders.etimad.sa"] as const;

  readonly apiUrl = "https://tenders.etimad.sa/Tender/AllSupplierTendersForVisitorAsync";
  apiPageSize = 24;
  apiMaxPages = 80;
  lookbackHours = 96;
  normalBreatherMs = 300;
  lowQuotaThreshold = 2;

  static parseApiDate(value: string | null | undefined): Date | null {
    if (!value) return null;
    const match = API_DATE_RE.exec(value);
    if (!match || match[1] === "0001") return null;
    return buildKsaDate(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    );
  }

  static encodeStenderId(idString: string): string {
    // Preserve Etimad base64-like tokens (% * = @) while percent-encoding spaces and unsafe chars
    // in a single pass so existing percent sequences (e.g. %2A, %3D, %40) are never double-unescaped.
    return idString
      .trim()
      .replace(/[^A-Za-z0-9\-_.!~'()*%=@]+/g, (segment) => encodeURIComponent(segment));
  }

  static parseApiRecords(text: string): EtimadApiRecord[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("unexpected Etimad response: non-JSON body (possible WAF challenge)");
    }
    const data = (parsed as { data?: unknown })?.data;
    if (!Array.isArray(data)) {
      throw new Error("unexpected Etimad JSON: no data list");
    }
    return data.filter((r): r is EtimadApiRecord => Boolean(r && typeof r === "object"));
  }

  parseApiRecord(record: EtimadApiRecord): Tender | null {
    const title = String(record.tenderName ?? "").replace(WS_RE, " ").trim();
    const idString = String(record.tenderIdString ?? "").trim();
    if (!title || !idString) return null;

    const publishRaw = String(record.submitionDate ?? "");
    const closeRaw = String(record.lastOfferPresentationDate ?? "");
    const agency = String(record.agencyName ?? "").trim();
    const activity = String(record.tenderActivityName ?? "").trim();
    const tenderType = String(record.tenderTypeName ?? "").trim();
    const branch = String(record.branchName ?? "").trim();
    const reference = String(record.referenceNumber ?? "").trim();

    const rawData: TenderExtraData = {
      etimad_stender_id: idString,
      etimad_tender_id: String(record.tenderId ?? ""),
      agency,
      activity,
      tender_type: tenderType,
    };
    if (record.tenderNumber) rawData.etimad_competition_number = String(record.tenderNumber);
    if (record.tenderStatusName) rawData.etimad_status = String(record.tenderStatusName);

    const questionsBy = EtimadScraper.parseApiDate(record.lastEnqueriesDate);
    const opens = EtimadScraper.parseApiDate(record.offersOpeningDate);
    if (questionsBy) rawData.questions_by = formatKsaIso(questionsBy);
    if (opens) rawData.opens = formatKsaIso(opens);

    const price = record.condetionalBookletPrice || record.buyingCost;
    if (typeof price === "number" && Number.isFinite(price) && price > 0) {
      rawData.documents_price = price;
    }
    if (branch) rawData.branch = branch;

    const encodedId = EtimadScraper.encodeStenderId(idString);
    return {
      site: this.siteName,
      title,
      refNumber: reference || idString,
      publishDate: EtimadScraper.parseApiDate(publishRaw),
      closeDate: EtimadScraper.parseApiDate(closeRaw),
      publishDateRaw: publishRaw,
      closeDateRaw: closeRaw,
      link: this.buildSourceUrl(`/Tender/DetailsForVisitor?STenderId=${encodedId}`),
      description: [agency, branch, activity, tenderType].filter(Boolean).join(" | "),
      rawData,
    };
  }

  private rateLimitWaitMs(headers: Headers, nowMs: number): number {
    const remainingRaw = headers.get("x-rate-limit-remaining");
    if (remainingRaw === null) return this.normalBreatherMs;
    const remaining = Number(remainingRaw);
    if (!Number.isFinite(remaining)) return this.normalBreatherMs;
    if (remaining > this.lowQuotaThreshold) return this.normalBreatherMs;

    const resetHeader = headers.get("x-rate-limit-reset");
    if (resetHeader) {
      const resetMs = Date.parse(resetHeader);
      if (!Number.isNaN(resetMs)) {
        const delta = resetMs - nowMs + 1000;
        return Math.min(Math.max(delta, 1000), 65_000);
      }
    }
    return 60_000;
  }

  async scrape(ctx: ScraperContext = {}): Promise<Tender[]> {
    const log = ctx.logger ?? this.log();
    const sleep = ctx.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const nowFn = ctx.now ?? (() => new Date());
    const oldestWantedMs = nowFn().getTime() - this.lookbackHours * 3600 * 1000;

    const jar = new CookieJar();
    const tenders: Tender[] = [];
    const seen = new Set<string>();
    let reachedLookback = false;

    for (let pageNum = 1; pageNum <= this.apiMaxPages; pageNum += 1) {
      const url = `${this.apiUrl}?PageSize=${this.apiPageSize}&PageNumber=${pageNum}`;
      let responseText: string;
      let responseHeaders: Headers;

      try {
        const res = await this.fetchEtimadPage(url, pageNum, jar, ctx, sleep, log);
        responseText = res.text;
        responseHeaders = res.headers;
      } catch (err) {
        if (tenders.length === 0) {
          this.recordRunError(`Etimad JSON list failed on page ${pageNum}`, err);
        } else {
          this.recordRunError(`Etimad JSON list stopped at page ${pageNum} (${tenders.length} tenders read)`, err);
        }
        reachedLookback = true;
        break;
      }

      let records: EtimadApiRecord[];
      try {
        records = EtimadScraper.parseApiRecords(responseText);
      } catch (err) {
        this.recordRunError(
          tenders.length > 0
            ? `Etimad JSON list stopped at page ${pageNum} (${tenders.length} tenders read)`
            : `Etimad JSON list failed on page ${pageNum}`,
          err,
        );
        reachedLookback = true;
        break;
      }

      if (records.length === 0) {
        reachedLookback = true;
        break;
      }

      let oldestMs: number | null = null;
      let parsedOnPage = 0;
      for (const record of records) {
        const tender = this.parseApiRecord(record);
        if (!tender) continue;
        parsedOnPage += 1;
        if (tender.publishDate) {
          const ms = tender.publishDate.getTime();
          if (oldestMs === null || ms < oldestMs) oldestMs = ms;
        }
        const key = tender.rawData.etimad_tender_id || tender.link;
        if (seen.has(key)) continue;
        seen.add(key);
        tenders.push(tender);
      }

      if (parsedOnPage === 0) {
        this.recordRunError(
          `Etimad JSON page ${pageNum} returned ${records.length} records but 0 parsed (possible schema change)`,
        );
        reachedLookback = true;
        break;
      }

      log.info(
        `Etimad JSON page ${pageNum}: ${records.length} records (oldest ${oldestMs ? new Date(oldestMs).toISOString() : "unknown"})`,
      );
      if (oldestMs !== null && oldestMs < oldestWantedMs) {
        reachedLookback = true;
        break;
      }

      if (pageNum < this.apiMaxPages) {
        const waitMs = this.rateLimitWaitMs(responseHeaders, nowFn().getTime());
        if (waitMs > 0) {
          if (waitMs > this.normalBreatherMs) {
            log.warning(`Etimad rate-limit bucket nearly empty; waiting ${(waitMs / 1000).toFixed(1)}s before page ${pageNum + 1}`);
          }
          await sleep(waitMs);
        }
      }
    }

    if (!reachedLookback) {
      this.recordRunError(`Etimad: stopped after ${this.apiMaxPages} pages before reaching ${this.lookbackHours} hours back`);
    }

    log.info(`Etimad total: ${tenders.length} tenders read from JSON API`);
    return tenders;
  }

  private async fetchEtimadPage(
    url: string,
    pageNum: number,
    jar: CookieJar,
    ctx: ScraperContext,
    sleep: (ms: number) => Promise<void>,
    log: ReturnType<BaseScraper["log"]>,
  ) {
    const rateLimitBackoffs = [30_000, 65_000];
    let rateLimitRetries = 0;
    let retried400 = false;

    while (true) {
      try {
        return await safeFetchText(url, {
          allowedHosts: this.allowedHosts,
          headers: {
            Accept: "application/json, text/plain, */*",
            "Accept-Language": "ar-SA,ar;q=0.9,en;q=0.8",
            Referer: "https://tenders.etimad.sa/Tender/AllTendersForVisitor",
          },
          timeoutMs: 45_000,
          maxAttempts: 2,
          baseDelayMs: 1500,
          // Handle 429 and transient 400 explicitly here so we honor X-Rate-Limit-Reset cleanly.
          retryableStatuses: new Set([408, 500, 502, 503, 504]),
          cookieJar: jar,
          logger: log,
          fetchImpl: ctx.fetchImpl,
          sleepImpl: sleep,
        });
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 429 && rateLimitRetries < rateLimitBackoffs.length) {
          const resetHeader = err.headers.get("x-rate-limit-reset");
          let waitMs = rateLimitBackoffs[rateLimitRetries]!;
          if (resetHeader) {
            const resetMs = Date.parse(resetHeader);
            if (!Number.isNaN(resetMs)) {
              waitMs = Math.min(Math.max(resetMs - (ctx.now?.() ?? new Date()).getTime() + 1000, 2000), 65_000);
            }
          }
          rateLimitRetries += 1;
          log.warning(`Etimad returned 429 on page ${pageNum}; waiting ${(waitMs / 1000).toFixed(1)}s`);
          await sleep(waitMs);
          continue;
        }
        // Etimad occasionally returns a transient 400 on page > 1; retry once before preserving partial pages.
        if (err instanceof HttpStatusError && err.status === 400 && pageNum > 1 && !retried400) {
          retried400 = true;
          log.warning(`Etimad returned HTTP 400 on page ${pageNum}; retrying once after 2s`);
          await sleep(2000);
          continue;
        }
        throw err;
      }
    }
  }
}
