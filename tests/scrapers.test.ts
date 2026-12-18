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
  it("parses agency, dates, PR #19 CRM fields, and percent-encoded STenderId links", () => {
    const data = readFixtureJson<{ data: EtimadApiRecord[] }>("etimad_api.json");
    const scraper = new EtimadScraper();

    const general = scraper.parseApiRecord(data.data[1]!);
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

    const direct = scraper.parseApiRecord(data.data[0]!);
    assert.ok(direct);
    assert.ok(!direct.link.includes(" "));
    assert.equal(direct.rawData.opens, undefined);
    assert.equal(direct.rawData.documents_price, undefined);
  });

  it("paces using X-Rate-Limit headers, stops at lookback, and preserves cookies", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const makeRec = (id: number, hoursAgo: number): EtimadApiRecord => {
      const dt = new Date(now.getTime() - hoursAgo * 3600_000 + 3 * 3600_000);
      const stamp = dt.toISOString().slice(0, 19);
      return {
        tenderId: id,
        tenderIdString: `id${id}==`,
        referenceNumber: String(id),
        tenderName: `Tender ${id}`,
        submitionDate: stamp,
        lastOfferPresentationDate: "0001-01-01T00:00:00",
      };
    };

    const pages: Record<number, EtimadApiRecord[]> = {
      1: [makeRec(1, 1), makeRec(2, 30)],
      2: [makeRec(3, 60), makeRec(4, 100)],
      3: [makeRec(5, 200)],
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
        const url = new URL(String(input));
        const page = Number(url.searchParams.get("PageNumber"));
        fetchedPages.push(page);
        seenCookies.push(new Headers(init?.headers).get("cookie") ?? "");
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-rate-limit-remaining": page === 1 ? "2" : "19",
          "x-rate-limit-reset": new Date(now.getTime() + 12_000).toISOString(),
        };
        if (page === 1) headers["set-cookie"] = "TS_ETIMAD=session1; Path=/";
        return new Response(JSON.stringify({ data: pages[page] ?? [] }), { status: 200, headers });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["1", "2", "3", "4"],
    );
    assert.deepEqual(fetchedPages, [1, 2]);
    assert.equal(seenCookies[1], "TS_ETIMAD=session1");
    assert.deepEqual(slept, [13_000]);
  });

  it("keeps already-read pages when a later page returns an HTML WAF challenge", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const stamp = "2026-12-18T14:00:00";
    const scraper = new EtimadScraper();
    scraper.normalBreatherMs = 0;

    const tenders = await scraper.scrape({
      now: () => now,
      sleepImpl: async () => {},
      fetchImpl: async (input) => {
        const page = Number(new URL(String(input)).searchParams.get("PageNumber"));
        if (page === 1) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  tenderId: 1,
                  tenderIdString: "id1==",
                  referenceNumber: "1",
                  tenderName: "Tender 1",
                  submitionDate: stamp,
                  lastOfferPresentationDate: "0001-01-01T00:00:00",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("<html>Please enable JavaScript</html>", { status: 200 });
      },
    });

    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["1"],
    );
    assert.ok(scraper.runErrors.length > 0);
  });

  it("aborts with schema-drift error when a page has records but zero parse cleanly", async () => {
    const scraper = new EtimadScraper();
    scraper.normalBreatherMs = 0;
    let calls = 0;

    const tenders = await scraper.scrape({
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ data: [{ unexpectedField: "x" }] }), { status: 200 });
      },
    });

    assert.deepEqual(tenders, []);
    assert.equal(calls, 1);
    assert.ok(scraper.runErrors.some((e) => e.includes("0 parsed")));
  });
});

describe("KSAGateScraper (/data/tenders.json over HTTPS)", () => {
  it("parses positional AR/EN arrays, sets HTTPS links, and drops copied close-date publish dates", async () => {
    const fixture = readFixtureText("ksagate_data.json");
    const scraper = new KSAGateScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async (input) => {
        assert.equal(String(input), "https://ksatendersgate.com/data/tenders.json");
        return new Response(fixture, { status: 200 });
      },
    });

    assert.equal(tenders.length, 2);
    assert.equal(tenders[0]!.refNumber, "GTG-SA-EV001");
    assert.equal(tenders[0]!.link, "https://ksatendersgate.com/tenders.html?q=GTG-SA-EV001");
    assert.ok(tenders[0]!.publishDate);
    assert.ok(tenders[0]!.closeDate);
    assert.ok(tenders[0]!.description.includes("Supply and installation of EV charging stations"));
    assert.equal(tenders[0]!.rawData.agency, "أمانة منطقة الرياض");

    assert.equal(tenders[1]!.refNumber, "GTG-SA-COPYDATE");
    assert.equal(tenders[1]!.publishDate, null);
    assert.ok(tenders[1]!.closeDate);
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
  it("parses tg-latest-list (with DD/MM year rollover) and 2-small Exclusive cards while skipping 1-small regional cards", async () => {
    const fixture = readFixtureText("tendersa_default.html");
    const scraper = new TendersaScraper();

    const tenders = await scraper.scrape({
      now: () => new Date("2026-12-18T12:00:00Z"),
      fetchImpl: async (input) => {
        assert.equal(String(input), "https://www.tendersa.com/Default.aspx");
        return new Response(fixture, { status: 200 });
      },
    });

    // 2 from tg-latest-list + 1 from 2-small Exclusive; 1-small Syria card is skipped.
    assert.deepEqual(
      tenders.map((t) => t.refNumber),
      ["1471910", "1471905", "1465758"],
    );
    assert.equal(formatKsaDate(tenders[0]!.publishDate), "2026-12-18");
    // On 2026-12-18, "31/12" is >7 days in the future so rollover places it in 2025.
    assert.equal(formatKsaDate(tenders[1]!.publishDate), "2025-12-31");
    assert.equal(formatKsaDate(tenders[2]!.publishDate), "2026-12-14");
    assert.equal(tenders[2]!.rawData.agency, "Private Sector");
  });
});

describe("TendersInfoScraper (country_code=SA + bounded concurrency)", () => {
  it("sends Saudi filter params, parses hyphenated dates, stops at recordsTotal, and bounds concurrent requests", async () => {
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
          const draw = Number(params.get("draw"));
          fetchedDraws.push(draw);
          return new Response(
            JSON.stringify({
              recordsTotal: 120,
              data: [{ ...record, site_tender_id: `TI-${draw}` }],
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
    // Only page 1 attempted (3 retries max), never pages 2..10.
    assert.equal(calls, 3);
    assert.equal(scraper.runErrors.length, 1);
  });
});

describe("TendersOnTimeScraper (concurrent batches + HTML fallback)", () => {
  it("retries transient timeout, preserves page order, and stops early on empty pages", async () => {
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
        if (page <= 3) {
          return new Response(JSON.stringify({ tenderDetails: [{ ...record, ID: `TOT-${page}` }] }), { status: 200 });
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

  it("falls back to visible listing HTML when API page 1 fails", async () => {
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
  });
});

describe("New verified plain-HTTPS Saudi sources", () => {
  it("NextBidSA extracts direct Etimad links, agency, close date, and deduplicates across sectors", async () => {
    const fixture = readFixtureText("nextbidsa_sector.html");
    const scraper = new NextBidSaScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async (input) => {
        assert.ok(!String(input).includes("?")); // robots.txt disallows query strings on /intelligence/tenders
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
  });

  it("GlobalTenders parses Schema.org Event microdata and drops mistagged non-Saudi titles", async () => {
    const fixture = readFixtureText("globaltenders.html");
    const scraper = new GlobalTendersScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async () => new Response(fixture, { status: 200 }),
    });

    assert.equal(tenders.length, 1);
    assert.equal(tenders[0]!.refNumber, "152933971");
    assert.equal(formatKsaDate(tenders[0]!.publishDate), "2026-12-17");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-01");
    assert.equal(tenders[0]!.link, "https://www.globaltenders.com/tender-detail/ev-charging-stations-riyadh-abc123");
  });

  it("BidDetail extracts title, cleaned agency, BDR number, and deadline", async () => {
    const fixture = readFixtureText("biddetail.html");
    const scraper = new BidDetailScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async () => new Response(fixture, { status: 200 }),
    });

    assert.equal(tenders.length, 1);
    assert.equal(tenders[0]!.refNumber, "121905538");
    assert.equal(tenders[0]!.rawData.agency, "Saudi Water Authority");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-01");
    assert.equal(tenders[0]!.link, "https://www.biddetail.com/latest-tenders/121905538$5eca0905-9b49");
  });

  it("SAMGov parses active US-in-Saudi solicitations with HAL Accept header, ISO dates, and agency hierarchy", async () => {
    const fixture = readFixtureText("samgov_api.json");
    const scraper = new SamGovScraper();

    const tenders = await scraper.scrape({
      fetchImpl: async (input, init) => {
        assert.ok(String(input).includes("pop_country=SAU"));
        assert.ok(new Headers(init?.headers).get("accept")?.includes("application/hal+json"));
        return new Response(fixture, { status: 200 });
      },
    });

    assert.equal(tenders.length, 1);
    assert.equal(tenders[0]!.refNumber, "19SA4027Q0001");
    assert.equal(tenders[0]!.rawData.agency, "AMERICAN CONSULATE JEDDAH");
    assert.equal(formatKsaDate(tenders[0]!.publishDate), "2026-12-08");
    assert.equal(formatKsaDate(tenders[0]!.closeDate), "2027-01-15");
    assert.equal(tenders[0]!.link, "https://sam.gov/opp/4995d3d267344999bbdd8984632f16d7/view");
  });
});
