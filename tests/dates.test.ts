import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  endOfCloseDayKsa,
  formatKsaDate,
  formatKsaIso,
  isClosingSoon,
  isNewTender,
  parseDate,
} from "../src/dates.js";

describe("dates", () => {
  it("rejects ambiguous numeric dates by default and parses when day-first is allowed", () => {
    assert.equal(parseDate("04/05/2026"), null);

    const parsed = parseDate("05/07/2026 02:30 PM", { allowAmbiguousDayFirst: true });
    assert.ok(parsed);
    assert.equal(formatKsaIso(parsed), "2026-07-05T14:30:00+03:00");
  });

  it("parses ISO dates year-first without day-first inversion", () => {
    const simple = parseDate("2026-04-05");
    assert.ok(simple);
    assert.equal(formatKsaDate(simple), "2026-04-05");

    const ksaIso = parseDate("2026-10-11T10:46:23");
    assert.ok(ksaIso);
    assert.equal(formatKsaIso(ksaIso), "2026-10-11T10:46:23+03:00");

    const utcIso = parseDate("2026-10-11T10:46:23Z");
    assert.ok(utcIso);
    assert.equal(utcIso.toISOString(), "2026-10-11T10:46:23.000Z");

    const offsetIso = parseDate("2026-12-08T14:00:00-05:00");
    assert.ok(offsetIso);
    assert.equal(offsetIso.toISOString(), "2026-12-08T19:00:00.000Z");
  });

  it("parses day-first AM/PM, 12 AM/PM edge cases, and Arabic numerals/months/meridiems", () => {
    const pm = parseDate("14/06/2026 02:30 PM");
    assert.ok(pm);
    assert.equal(formatKsaIso(pm), "2026-06-14T14:30:00+03:00");

    const midnight = parseDate("14/06/2026 12:00 AM");
    assert.ok(midnight);
    assert.equal(formatKsaIso(midnight), "2026-06-14T00:00:00+03:00");

    const noon = parseDate("14/06/2026 12:00 PM");
    assert.ok(noon);
    assert.equal(formatKsaIso(noon), "2026-06-14T12:00:00+03:00");

    assert.equal(parseDate("14/06/2026 13:00 PM"), null);

    const ar = parseDate("الأحد ٢٩ أكتوبر ٢٠٢٦ م");
    assert.ok(ar);
    assert.equal(formatKsaDate(ar), "2026-10-29");

    const arMorning = parseDate("14/06/2026 10:00 ص");
    assert.ok(arMorning);
    assert.equal(formatKsaIso(arMorning), "2026-06-14T10:00:00+03:00");

    const arEvening = parseDate("14/06/2026 03:45 م");
    assert.ok(arEvening);
    assert.equal(formatKsaIso(arEvening), "2026-06-14T15:45:00+03:00");
  });

  it("parses hyphenated month-name dates and rejects calendar rollovers across all formats", () => {
    const pub = parseDate("24-Nov-2026");
    const close = parseDate("04-Jan-2027");
    assert.ok(pub);
    assert.ok(close);
    assert.equal(formatKsaDate(pub), "2026-11-24");
    assert.equal(formatKsaDate(close), "2027-01-04");

    const invalidDates = [
      "2026-02-30T10:00:00Z",
      "2026-02-30T10:00:00",
      "2026-02-30",
      "2026-02-29", // non-leap year
      "2026-04-31",
      "2026-04-31T09:00:00Z",
      "2026-06-31",
      "2026-09-31",
      "2026-11-31",
      "30/02/2026",
      "31/04/2026",
      "31-Apr-2026",
      "Feb 30, 2026",
      "1447-10-05", // Hijri year (<1900)
    ];
    for (const raw of invalidDates) {
      assert.equal(parseDate(raw), null, `Expected invalid calendar date to return null: ${raw}`);
    }

    const leapDay = parseDate("2028-02-29");
    assert.ok(leapDay);
    assert.equal(formatKsaDate(leapDay), "2028-02-29");
  });

  it("extends date-only KSA midnight close dates to 23:59:59 KSA without altering explicit close times", () => {
    const dateOnlyClose = parseDate("2026-12-18");
    assert.ok(dateOnlyClose);
    assert.equal(dateOnlyClose.toISOString(), "2026-12-17T21:00:00.000Z");

    const effective = endOfCloseDayKsa(dateOnlyClose);
    assert.equal(formatKsaIso(effective), "2026-12-18T23:59:59+03:00");
    assert.equal(effective.toISOString(), "2026-12-18T20:59:59.000Z");

    // 23:59:58 KSA is still open; 00:00:00 KSA next day is closed.
    assert.equal(effective.getTime() >= Date.parse("2026-12-18T20:59:58Z"), true);
    assert.equal(effective.getTime() < Date.parse("2026-12-18T21:00:00Z"), true);

    const timedClose = parseDate("2026-12-18T14:00:00");
    assert.ok(timedClose);
    assert.equal(formatKsaIso(endOfCloseDayKsa(timedClose)), "2026-12-18T14:00:00+03:00");
  });

  it("evaluates publish and closing windows conservatively when dates are missing", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const future = new Date(now.getTime() + 24 * 3600 * 1000);
    const old = new Date(now.getTime() - 10 * 24 * 3600 * 1000);

    assert.equal(isNewTender(future, 168, now), false);
    assert.equal(isNewTender(old, 168, now), false);
    assert.equal(isNewTender(null, 168, now), true);
    assert.equal(isClosingSoon(null, 30, now), true);
  });
});
