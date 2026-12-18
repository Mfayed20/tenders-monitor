import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { formatKsaDate } from "../src/dates.js";
import { PROJECT_ROOT } from "../src/models.js";
import { BidDetailScraper } from "../src/scrapers/biddetail.js";
import { EtimadScraper, type EtimadApiRecord } from "../src/scrapers/etimad.js";
import { GlobalTendersScraper } from "../src/scrapers/globaltenders.js";
import { availableScraperNames } from "../src/scrapers/index.js";
import { KSAGateScraper } from "../src/scrapers/ksagate.js";
import { NextBidSaScraper } from "../src/scrapers/nextbidsa.js";
import { SamGovScraper } from "../src/scrapers/samgov.js";
import { TendersaScraper } from "../src/scrapers/tendersa.js";
import { TendersInfoScraper, type TendersInfoRecord } from "../src/scrapers/tendersinfo.js";
import { TendersOnTimeScraper, type TendersOnTimeRecord } from "../src/scrapers/tendersontime.js";

const FIXTURES = path.join(PROJECT_ROOT, "tests", "fixtures");
const readFixtureText = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");
const readFixtureJson = <T>(name: string) => JSON.parse(readFixtureText(name)) as T;

function makeEtimadRec(now: Date, id: number, hoursAgo: number, overrides: Partial<EtimadApiRecord> = {}): EtimadApiRecord {
  const dt = new Date(now.getTime() - hoursAgo * 3600_000 + 3 * 3600_000);
  const stamp = dt.toISOString().slice(0, 19);
  return {
    tenderId: id,
    tenderIdString: `id${id}==`,
    referenceNumber: String(id),
    tenderName: `Tender ${id}`,
    submitionDate: stamp,
    lastOfferPresentationDate: "0001-01-01T00:00:00",
    ...overrides,
  };
}

describe("scraper registry", () => {
  it("registers all 9 active plain-HTTPS sources within CRM's 20-source limit and excludes deprecated METenders", () => {
    const names = availableScraperNames();
    assert.equal(names.size, 9);
    assert.ok(names.size <= 20);
    assert.equal(names.has("METenders"), false);
    for (const expected of [
      "Etimad",
      "KSATendersGate",
      "TenderSA",
      "TendersInfo",
      "TendersOnTime",
      "NextBidSA",
      "GlobalTenders",
      "BidDetail",
      "SAMGov",
    ]) {
      assert.equal(names.has(expected), true, `Missing registered scraper: ${expected}`);
    }
  });
});

describe("EtimadScraper (plain HTTPS JSON API)", () => {
  it("parses agency, dates, all PR #19 CRM fields (including buyingCost fallback and branch), and percent-encoded STenderId links", () => {
    const data = readFixtureJson<{ data: EtimadApiRecord[] }>("etimad_api.json");
    const scraper = new EtimadScraper();

    const general = scraper.parseApiRecord({
      ...data.data[1]!,
      branchName: "إدارة المشتريات والمنافسات",
    });
    assert.ok(general);
    assert.equal(general.title, "توريد وتركيب شواحن للسيارات الكهربائية بمقر الهيئة");
    assert.equal(general.refNumber, data.data[1]!.referenceNumber);
    assert.ok(general.publishDate);
    assert.ok(general.closeDate && general.closeDate > general.publishDate);
    assert.ok(general.link.startsWith("https://tenders.etimad.sa/Tender/DetailsForVisitor?STenderId="));
    assert.equal(general.rawData.agency, data.data[1]!.agencyName);
    assert.ok(general.rawData.questions_by?.startsWith("2026-11-08T15:02:49+03:00"));
    assert.ok(general.rawData.opens?.startsWith("2026-11-29T10:00:00+03:00"));
    assert.equal(general.rawData.documents_price, 500);
    assert.equal(general.rawData.tender_type, "منافسة عامة");
    assert.equal(general.rawData.branch, "إدارة المشتريات والمنافسات");

    // buyingCost fallback when condetionalBookletPrice is 0/null
    const fallbackPrice = scraper.parseApiRecord({
      ...data.data[0]!,
      condetionalBookletPrice: 0,
      buyingCost: 250,
    });
    assert.ok(fallbackPrice);
    assert.equal(fallbackPrice.rawData.documents_price, 250);

    // 0001-01-01 sentinel dates become null/undefined and spaces in STenderId are percent-encoded
    const direct = scraper.parseApiRecord(data.data[0]!);
    assert.ok(direct);
    assert.ok(!direct.link.includes(" "));
    assert.equal(direct.rawData.opens, undefined);
    assert.equal(direct.rawData.documents_price, undefined);

    // Special Etimad token characters (% * = @) stay intact while spaces/+ are encoded
    assert.equal(EtimadScraper.encodeStenderId("abc*@@** 12+3=="), "abc*@@**%2012%2B3==");
    // Pre-encoded / double-escaped sequences must never be double-unescaped (e.g. %2A stays %2A, not *)
    assert.equal(EtimadScraper.encodeStenderId("%2A%3D%40%252A"), "%2A%3D%40%252A");
    assert.equal(EtimadScraper.encodeStenderId("a%2F%3D%40%2A%25b&x=1#frag"), "a%2F%3D%40%2A%25b%26x=1%23frag");
  });

  it("paces using X-Rate-Limit-Remaining <= 2 (reset header + 60s fallback), deduplicates across pages, stops at lookback, and preserves cookies", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const pages: Record<number, EtimadApiRecord[]> = {
      1: [makeEtimadRec(now, 1, 1), makeEtimadRec(now, 2, 30)],
      2: [makeEtimadRec(now, 2, 30), makeEtimadRec(now, 3, 60)], // duplicate id 2 shifted across pages
      3: [makeEtimadRec(now, 4, 100)], // older than 96h lookback -> stops after page 3
      4: [makeEtimadRec(now, 5, 200)],
    };
    const slept: number[] = [];
    const seenCookies: string[] = [];
    const fetchedPages: number[] = [];

    const scraper = new EtimadScraper();
    scraper.normalBreatherMs = 300;

    const tenders = await scraper.scrape({
      now: () => now,
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
      fetchImpl: async (input, init) => {
        const page = Number(new URL(String(input)).searchParams.get("PageNumber"));
        fetchedPages.push(page);
        seenCookies.push(new Headers(init?.headers).get("cookie") ?? "");
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (page === 1) {
          headers["x-rate-limit-remaining"] = "2";
          headers["x-rate-limit-reset"] = new Date(now.getTime() + 12_000).toISOString();
          headers["set-cookie"] = "TS_ETIMAD=session1; Path=/";
        } else if (page === 2) {
          headers["x-rate-limit-remaining"] = "1";
          // No reset header -> must wait 60_000ms fallback
        } else {
          headers["x-rate-limit-remaining"] = "18";
        }
        return new Response(JSON.stringify({ data: pages[page] ?? [] }), { status: 200, headers });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["1", "2", "3", "4"],
    );
    assert.deepEqual(fetchedPages, [1, 2, 3]);
    assert.equal(seenCookies[1], "TS_ETIMAD=session1");
    assert.deepEqual(slept, [13_000, 60_000]);
    assert.deepEqual(scraper.runErrors, []);
  });

  it("retries 429 honoring X-Rate-Limit-Reset and preserves partial pages if a later page exhausts 429 retries", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const slept: number[] = [];
    let page1Attempts = 0;
    let page2Attempts = 0;

    const scraper = new EtimadScraper();
    scraper.normalBreatherMs = 0;

    const tenders = await scraper.scrape({
      now: () => now,
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
      fetchImpl: async (input) => {
        const page = Number(new URL(String(input)).searchParams.get("PageNumber"));
        if (page === 1) {
          page1Attempts += 1;
          if (page1Attempts === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "x-rate-limit-reset": new Date(now.getTime() + 5000).toISOString() },
            });
          }
          return new Response(JSON.stringify({ data: [makeEtimadRec(now, 10, 2)] }), { status: 200 });
        }
        page2Attempts += 1;
        return new Response("still rate limited", { status: 429 });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["10"],
    );
    assert.equal(page1Attempts, 2);
    assert.equal(page2Attempts, 3); // 1 initial + 2 retries ([30_000, 65_000])
    assert.deepEqual(slept, [6000, 30_000, 65_000]);
    assert.ok(scraper.runErrors.some((e) => e.includes("stopped at page 2 (1 tenders read)")));
  });

  it("retries a transient HTTP 400 once on page > 1, never retries 400 on page 1, and stops on a repeated 400", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const slept: number[] = [];
    const attemptsByPage = new Map<number, number>();

    const scraper = new EtimadScraper();
    scraper.normalBreatherMs = 0;

    const tenders = await scraper.scrape({
      now: () => now,
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
      fetchImpl: async (input) => {
        const page = Number(new URL(String(input)).searchParams.get("PageNumber"));
        const count = (attemptsByPage.get(page) ?? 0) + 1;
        attemptsByPage.set(page, count);

        if (page === 1) {
          return new Response(JSON.stringify({ data: [makeEtimadRec(now, 1, 1)] }), { status: 200 });
        }
        if (page === 2) {
          // Single transient 400 succeeds on retry
          if (count === 1) return new Response("bad request", { status: 400 });
          return new Response(JSON.stringify({ data: [makeEtimadRec(now, 2, 2)] }), { status: 200 });
        }
        // Page 3 keeps returning 400 -> retry once then preserve pages 1-2
        return new Response("bad request", { status: 400 });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["1", "2"],
    );
    assert.equal(attemptsByPage.get(2), 2);
    assert.equal(attemptsByPage.get(3), 2);
    assert.deepEqual(slept, [2000, 2000]);
    assert.ok(scraper.runErrors.some((e) => e.includes("stopped at page 3 (2 tenders read)")));

    // HTTP 400 on page 1 must fail fast without retrying
    const page1Scraper = new EtimadScraper();
    let p1Calls = 0;
    const p1Tenders = await page1Scraper.scrape({
      now: () => now,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        p1Calls += 1;
        return new Response("bad request", { status: 400 });
      },
    });
    assert.deepEqual(p1Tenders, []);
    assert.equal(p1Calls, 1);
    assert.equal(page1Scraper.runErrors.length, 1);
  });

  it("keeps already-read pages when a later page returns an HTML WAF challenge and aborts on schema drift", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const scraper = new EtimadScraper();
    scraper.normalBreatherMs = 0;

    const tenders = await scraper.scrape({
      now: () => now,
      sleepImpl: async () => {},
      fetchImpl: async (input) => {
        const page = Number(new URL(String(input)).searchParams.get("PageNumber"));
        if (page === 1) {
          return new Response(JSON.stringify({ data: [makeEtimadRec(now, 1, 1)] }), { status: 200 });
        }
        return new Response("<html>Please enable JavaScript</html>", { status: 200 });
      },
    });
    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["1"],
    );
    assert.ok(scraper.runErrors.some((e) => e.includes("non-JSON")));

    const driftScraper = new EtimadScraper();
    driftScraper.normalBreatherMs = 0;
    let driftCalls = 0;
    const driftTenders = await driftScraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async () => {
        driftCalls += 1;
        return new Response(JSON.stringify({ data: [{ unexpectedField: "x" }, { other: "y" }] }), { status: 200 });
      },
    });
    assert.deepEqual(driftTenders, []);
    assert.equal(driftCalls, 1);
    assert.ok(driftScraper.runErrors.some((e) => e.includes("0 parsed")));
  });
});

describe("KSAGateScraper (/data/tenders.json over HTTPS)", () => {
  it("parses positional AR/EN arrays, merges bilingual metadata, drops copied close-date publish dates, and skips short rows", async () => {
    const fixture = readFixtureJson<{ records: unknown[] }>("ksagate_data.json");
    const augmented = {
      records: [
        ...fixture.records,
        ["SHORT-ROW", "Riyadh"], // malformed (< 12 elements) must be skipped
        [
          "GTG-EN-ONLY",
          "Eastern",
          "Transport",
          "Government",
          "", // empty titleAr -> falls back to titleEn
          "Electric bus depot charging infrastructure",
          "",
          "Install DC fast chargers for municipal buses",
          "",
          "Eastern Province Municipality",
          "2026-12-16",
          "2027-01-10",
          "EV",
        ],
      ],
    };
    const scraper = new KSAGateScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async (input) => {
        assert.equal(String(input), "https://ksatendersgate.com/data/tenders.json");
        return new Response(JSON.stringify(augmented), { status: 200 });
      },
    });

    assert.equal(tenders.length, 3);
    assert.equal(tenders[0]!.refNumber, "GTG-SA-EV001");
    assert.equal(tenders[0]!.link, "https://ksatendersgate.com/tenders.html?q=GTG-SA-EV001");
    assert.ok(tenders[0]!.publishDate);
    assert.ok(tenders[0]!.closeDate);
    assert.ok(tenders[0]!.description.includes("Supply and installation of EV charging stations"));
    assert.ok(tenders[0]!.description.includes("أمانة منطقة الرياض"));
    assert.equal(tenders[0]!.rawData.agency, "أمانة منطقة الرياض");

    // r[10] === r[11] must null out publishDate and clear publishDateRaw
    assert.equal(tenders[1]!.refNumber, "GTG-SA-COPYDATE");
    assert.equal(tenders[1]!.publishDate, null);
    assert.equal(tenders[1]!.publishDateRaw, "");
    assert.ok(tenders[1]!.closeDate);

    // English-only row falls back to titleEn and agencyEn
    assert.equal(tenders[2]!.refNumber, "GTG-EN-ONLY");
    assert.equal(tenders[2]!.title, "Electric bus depot charging infrastructure");
    assert.equal(tenders[2]!.rawData.agency, "Eastern Province Municipality");
  });

  it("records a run error when payload is missing records array", async () => {
    const scraper = new KSAGateScraper();
    const tenders = await scraper.scrape({
      fetchImpl: async () => new Response(JSON.stringify({ message: "down" }), { status: 200 }),
    });
    assert.deepEqual(tenders, []);
    assert.ok(scraper.runErrors.some((e) => e.includes("missing records")));
  });
});

describe("TendersaScraper (robots.txt-compliant /Default.aspx)", () => {
  it("parses Latest (20-row list with Dec->Jan year rollover) and 2-small Exclusive Saudi cards, skips 1-small non-Saudi cards, and deduplicates overlap", async () => {
    const fixture = readFixtureText("tendersa_default.html");
    const scraper = new TendersaScraper();

    // Case 1: Mid-December reference (2026-12-18) — "31/12" > 7 days ahead rolls to 2025.
    const decTenders = await scraper.scrape({
      now: () => new Date("2026-12-18T12:00:00Z"),
      fetchImpl: async (input) => {
        assert.equal(String(input), "https://www.tendersa.com/Default.aspx");
        return new Response(fixture, { status: 200 });
      },
    });

    assert.deepEqual(
      decTenders.map((t) => t.refNumber),
      ["1471910", "1471905", "1465758"],
    );
    assert.equal(formatKsaDate(decTenders[0]!.publishDate), "2026-12-18");
    assert.equal(formatKsaDate(decTenders[1]!.publishDate), "2025-12-31");
    assert.equal(formatKsaDate(decTenders[2]!.publishDate), "2026-12-14");
    assert.equal(decTenders[2]!.rawData.agency, "Private Sector");

    // Case 2: Jan 2, 2027 rollover — "31/12" rolls back to 2026-12-31, "02/01" stays 2027-01-02,
    // and duplicate ID appearing in both Latest and 2-small Exclusive is kept once.
    const janHtml = `
      <ul class="tg-latest-list">
        <li><a href="/tender/20001">Supply of EV Chargers in Riyadh</a><bdi class="tg-latest-date">02/01</bdi></li>
        <li><a href="/tender/20002">Electric Bus Depot Infrastructure</a><bdi class="tg-latest-date">31/12</bdi></li>
        <li><a href="https://evil.example/tender/99999">Off-host Phishing Link</a><bdi class="tg-latest-date">02/01</bdi></li>
      </ul>
      <h6 class="box-title"><a href="/tender/20001">Duplicate Exclusive EV Chargers</a><small>02/01/2027</small><small>Ministry of Energy</small></h6>
      <h6 class="box-title"><a href="/tender/20003">Exclusive Saudi EV Fleet Maintenance</a><small>30/12/2026</small><small>Saudi Aramco</small></h6>
      <h6 class="box-title"><a href="/tender/20004">Non-Saudi Jordan Grid Tender</a><small>30/12/2026</small></h6>
    `;
    const janTenders = scraper.parsePage(janHtml, new Date("2027-01-02T09:00:00Z"));
    assert.deepEqual(
      janTenders.map((t) => t.refNumber),
      ["20001", "20002", "20003"],
    );
    assert.equal(formatKsaDate(janTenders[0]!.publishDate), "2027-01-02");
    assert.equal(formatKsaDate(janTenders[1]!.publishDate), "2026-12-31");
    assert.equal(formatKsaDate(janTenders[2]!.publishDate), "2026-12-30");
    assert.equal(janTenders[2]!.rawData.agency, "Saudi Aramco");
  });
});

describe("TendersInfoScraper (country_code=SA + bounded concurrency)", () => {
  it("sends Saudi filter params, parses hyphenated dates, drops non-Saudi regions, stops at recordsTotal, and bounds concurrency", async () => {
    const record = readFixtureJson<TendersInfoRecord>("tendersinfo_record.json");
    const fetchedDraws: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const scraper = new TendersInfoScraper();
    scraper.maxConcurrency = 2;

    const tenders = await scraper.scrape({
      fetchImpl: async (_input, init) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 15));
          const params = new URLSearchParams(String(init?.body ?? ""));
          assert.equal(params.get("country_code"), "SA");
          assert.equal(params.get("place_txt"), "Saudi Arabia");
          assert.equal(params.get("authoritytxt"), "[]");
          assert.equal(params.get("isGem"), "0");
          assert.equal(params.get("gemtender"), "0");
          const draw = Number(params.get("draw"));
          fetchedDraws.push(draw);
          return new Response(
            JSON.stringify({
              recordsTotal: 120,
              data: [
                { ...record, site_tender_id: `TI-${draw}` },
                { ...record, site_tender_id: `NON-SA-${draw}`, region_name: "India" },
                // duplicate ID from page 1 repeated on page 2
                { ...record, site_tender_id: "TI-1" },
              ],
            }),
            { status: 200 },
          );
        } finally {
          inFlight -= 1;
        }
      },
    });

    assert.deepEqual(
      fetchedDraws.sort((a, b) => a - b),
      [1, 2, 3],
    );
    assert.ok(maxInFlight <= 2);
    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["TI-1", "TI-2", "TI-3"],
    );
    assert.equal(formatKsaDate(tenders[0]!.publishDate), "2026-12-15");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-04");
  });

  it("stops immediately without fetching pages 2..10 when page 1 fails", async () => {
    let calls = 0;
    const scraper = new TendersInfoScraper();

    const tenders = await scraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return new Response("upstream down", { status: 500 });
      },
    });

    assert.deepEqual(tenders, []);
    assert.equal(calls, 3); // only page 1 (3 attempts), never pages 2..10
    assert.equal(scraper.runErrors.length, 1);
  });
});

describe("TendersOnTimeScraper (concurrent batches + HTML fallback)", () => {
  it("retries transient timeout, preserves page order across out-of-order concurrent replies, filters non-Saudi, and stops early on empty page", async () => {
    const record = readFixtureJson<TendersOnTimeRecord>("tendersontime_record.json");
    let page1Failures = 0;
    const requestedPages: number[] = [];

    const scraper = new TendersOnTimeScraper();
    scraper.retryBaseDelayMs = 0;
    scraper.maxConcurrency = 4;

    const tenders = await scraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async (_input, init) => {
        const page = Number(String(init?.body ?? "").split("startpage=")[1]);
        requestedPages.push(page);
        if (page === 1 && page1Failures === 0) {
          page1Failures += 1;
          throw new Error("temporary network timeout");
        }
        // Delay page 2 longer than page 3 to verify deterministic page-order assembly
        if (page === 2) await new Promise((r) => setTimeout(r, 25));
        if (page <= 3) {
          return new Response(
            JSON.stringify({
              tenderDetails: [
                { ...record, ID: `TOT-${page}` },
                { ...record, ID: `TOT-NONSA-${page}`, Country_Name: "United Arab Emirates" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ tenderDetails: [] }), { status: 200 });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["TOT-1", "TOT-2", "TOT-3"],
    );
    assert.ok(Math.max(...requestedPages) <= 5);
  });

  it("falls back to visible listing HTML when API page 1 fails and records runError if fallback also fails", async () => {
    const listingHtml = readFixtureText("tendersontime_listing.html");
    const scraper = new TendersOnTimeScraper();
    scraper.retryBaseDelayMs = 0;

    const tenders = await scraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? "GET") === "POST") {
          return new Response("API unavailable", { status: 503 });
        }
        return new Response(listingHtml, { status: 200 });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["140369262"],
    );
    assert.equal(tenders[0]!.link, "https://www.tendersontime.com/tenders-details/ev-battery-diagnostics-85ddd6e/");

    const bothFailScraper = new TendersOnTimeScraper();
    bothFailScraper.retryBaseDelayMs = 0;
    const failed = await bothFailScraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async () => new Response("down", { status: 503 }),
    });
    assert.deepEqual(failed, []);
    assert.ok(bothFailScraper.runErrors.some((e) => e.includes("listing fallback")));
  });
});

describe("New verified plain-HTTPS Saudi sources", () => {
  it("NextBidSA extracts direct Etimad links, deduplicates across sectors, and survives partial sector failures", async () => {
    const fixture = readFixtureText("nextbidsa_sector.html");
    const scraper = new NextBidSaScraper();

    const tenders = await scraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        assert.ok(!url.includes("?")); // robots.txt disallows query strings on /intelligence/tenders
        if (url.endsWith("/trade")) {
          return new Response("sector error", { status: 500 });
        }
        return new Response(fixture, { status: 200 });
      },
    });

    assert.equal(tenders.length, 1);
    assert.equal(tenders[0]!.refNumber, "tzTI8CWer1puF9yMqk03oA==");
    assert.equal(
      tenders[0]!.link,
      "https://tenders.etimad.sa/Tender/DetailsForVisitor?STenderId=tzTI8CWer1puF9yMqk03oA%3D%3D",
    );
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2026-12-27");
    assert.equal(tenders[0]!.rawData.agency, "الهيئة السعودية للمياه");
    assert.ok(scraper.runErrors.some((e) => e.includes("sector trade")));
  });

  it("GlobalTenders parses Schema.org Event ISO dates, drops mistagged non-Saudi suffixes, and keeps explicit Saudi titles", async () => {
    const fixture = readFixtureText("globaltenders.html");
    const extraHtml = `
      ${fixture}
      <div class="tender-wrap" id="tender_999111">
        <span itemprop="address">Saudi Arabia</span>
        <div itemprop="summary"><span itemprop="name">EV Charger Corridor between Riyadh and UAE</span></div>
        <meta itemprop="startDate" content="2026-12-18" />
        <meta itemprop="endDate" content="2027-01-20" />
        <a itemprop="url" href="/tender-detail/ev-riyadh-uae-999111">View</a>
      </div>
      <div class="tender-wrap" id="tender_999222">
        <span itemprop="address">United Arab Emirates</span>
        <div itemprop="summary"><span itemprop="name">EV Charging Stations Dubai</span></div>
        <meta itemprop="startDate" content="2026-12-18" />
        <meta itemprop="endDate" content="2027-01-20" />
        <a itemprop="url" href="/tender-detail/ev-dubai-999222">View</a>
      </div>
    `;
    const scraper = new GlobalTendersScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async () => new Response(extraHtml, { status: 200 }),
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["152933971", "999111"],
    );
    assert.equal(formatKsaDate(tenders[0]!.publishDate), "2026-12-17");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-01");
    assert.equal(tenders[0]!.link, "https://www.globaltenders.com/tender-detail/ev-charging-stations-riyadh-abc123");
  });

  it("BidDetail extracts title, cleaned agency, BDR number (with href ID fallback), deadline, and bounds concurrency", async () => {
    const fixture = readFixtureText("biddetail.html");
    const extraHtml = `
      ${fixture}
      <div class="tender_row">
        <h2><a href="/latest-tenders/777888$abc" title="Ministry of Transport; , Western Asia">Ministry of Transport; , Western Asia</a></h2>
        <p class="workDesc">Supply of Electric Bus Fast Chargers</p>
        <a class="m-notice-text" href="/latest-tenders/777888$abc">View</a>
        <li class="dd">15 Jan 2027</li>
      </div>
    `;
    let inFlight = 0;
    let maxInFlight = 0;
    const scraper = new BidDetailScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 10));
          return new Response(extraHtml, { status: 200 });
        } finally {
          inFlight -= 1;
        }
      },
    });

    assert.ok(maxInFlight <= 2);
    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["121905538", "777888"],
    );
    assert.equal(tenders[0]!.rawData.agency, "Saudi Water Authority");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-01");
    assert.equal(tenders[0]!.link, "https://www.biddetail.com/latest-tenders/121905538$5eca0905-9b49");
    assert.equal(tenders[1]!.rawData.agency, "Ministry of Transport");
    assert.equal(formatKsaDate(tenders[1]!.closeDate), "2027-01-15");
  });

  it("SAMGov parses active US-in-Saudi solicitations, falls back to _id when solicitationNumber is blank, and flags schema drift", async () => {
    const fixture = readFixtureJson<{ _embedded: { results: Record<string, unknown>[] } }>("samgov_api.json");
    const augmented = {
      _embedded: {
        results: [
          ...fixture._embedded.results,
          {
            _id: "fallback-id-99",
            solicitationNumber: "",
            title: "US Embassy Riyadh EV Charging Pedestal Installation",
            type: { value: "Sources Sought" },
            publishDate: "2026-12-15T10:00:00Z",
            responseDate: "2027-01-20T17:00:00+03:00",
            organizationHierarchy: [{ name: "STATE" }, { name: "US EMBASSY RIYADH" }],
          },
        ],
      },
    };
    const scraper = new SamGovScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async (input, init) => {
        assert.ok(String(input).includes("pop_country=SAU"));
        assert.ok(new Headers(init?.headers).get("accept")?.includes("application/hal+json"));
        return new Response(JSON.stringify(augmented), { status: 200 });
      },
    });

    assert.equal(tenders.length, 2);
    assert.equal(tenders[0]!.refNumber, "19SA4027Q0001");
    assert.equal(tenders[0]!.rawData.agency, "AMERICAN CONSULATE JEDDAH");
    assert.equal(formatKsaDate(tenders[0]!.publishDate), "2026-12-08");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-15");
    assert.equal(tenders[0]!.link, "https://sam.gov/opp/4995d3d267344999bbdd8984632f16d7/view");
    assert.equal(tenders[1]!.refNumber, "fallback-id-99");
    assert.equal(tenders[1]!.rawData.agency, "US EMBASSY RIYADH");

    const badScraper = new SamGovScraper();
    const empty = await badScraper.scrape({
      fetchImpl: async () => new Response(JSON.stringify({ _embedded: {} }), { status: 200 }),
    });
    assert.deepEqual(empty, []);
    assert.ok(badScraper.runErrors.some((e) => e.includes("_embedded.results")));
  });
});
