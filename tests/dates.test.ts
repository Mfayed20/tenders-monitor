import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatKsaDate, formatKsaIso, isClosingSoon, isNewTender, parseDate } from "../src/dates.js";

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
  });

  it("parses day-first AM/PM and Arabic numerals/months/meridiems", () => {
    const pm = parseDate("14/06/2026 02:30 PM");
    assert.ok(pm);
    assert.equal(formatKsaIso(pm), "2026-06-14T14:30:00+03:00");

    const ar = parseDate("٢٩ أكتوبر ٢٠٢٦");
    assert.ok(ar);
    assert.equal(formatKsaDate(ar), "2026-10-29");

    const arMorning = parseDate("14/06/2026 10:00 ص");
    assert.ok(arMorning);
    assert.equal(formatKsaIso(arMorning), "2026-06-14T10:00:00+03:00");
  });

  it("parses hyphenated month-name dates (live TendersInfo format) and rejects invalid ISO calendar dates", () => {
    const pub = parseDate("24-Nov-2026");
    const close = parseDate("04-Jan-2027");
    assert.ok(pub);
    assert.ok(close);
    assert.equal(formatKsaDate(pub), "2026-11-24");
    assert.equal(formatKsaDate(close), "2027-01-04");

    assert.equal(parseDate("2026-02-30T10:00:00Z"), null);
    assert.equal(parseDate("2026-02-30T10:00:00"), null);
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
