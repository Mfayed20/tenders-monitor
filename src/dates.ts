const KSA_OFFSET_MS = 3 * 60 * 60 * 1000;

const ARABIC_MONTHS: Record<string, number> = {
  يناير: 1,
  فبراير: 2,
  مارس: 3,
  أبريل: 4,
  إبريل: 4,
  مايو: 5,
  يونيو: 6,
  يونية: 6,
  يوليو: 7,
  يوليه: 7,
  أغسطس: 8,
  اغسطس: 8,
  سبتمبر: 9,
  أكتوبر: 10,
  اكتوبر: 10,
  نوفمبر: 11,
  ديسمبر: 12,
};

const ENGLISH_MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const ARABIC_DIGIT_MAP: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
};

const ARABIC_DIGIT_RE = /[٠-٩]/g;
const ARABIC_MONTH_RE = new RegExp(Object.keys(ARABIC_MONTHS).join("|"), "g");
const AR_AM_RE = /(\d{1,2}:\d{2})\s*ص\.?/g;
const AR_PM_RE = /(\d{1,2}:\d{2})\s*م\.?/g;
const HIJRI_SUFFIX_RE = /(?<=\d)\s*(?:هـ|ه)(?=\s|$)/gi;
const GREG_SUFFIX_RE = /(?<=\d{4})\s*م\.?(?=\s|$)/g;
const AR_DAY_RE = /(?:الأحد|الاثنين|الثلاثاء|الأربعاء|الخميس|الجمعة|السبت)/g;
const WS_RE = /\s+/g;

const ISO_DT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const YMD_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const NUMERIC_DMY_RE =
  /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i;
const MONTH_DAY_YEAR_RE =
  /^([A-Za-z]+)[\s-]+(\d{1,2}),?[\s-]+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i;
const DAY_MONTH_YEAR_RE =
  /^(\d{1,2})[\s-]+([A-Za-z]+),?[\s-]+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function buildKsaDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - KSA_OFFSET_MS;
  const check = new Date(utcMs + KSA_OFFSET_MS);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return new Date(utcMs);
}

function applyMeridiem(hour: number, meridiem?: string): number | null {
  if (!meridiem) return hour;
  if (hour < 1 || hour > 12) return null;
  const upper = meridiem.toUpperCase();
  if (upper === "AM") return hour === 12 ? 0 : hour;
  if (upper === "PM") return hour === 12 ? 12 : hour + 12;
  return null;
}

export function hasDateText(rawDate: string | null | undefined): boolean {
  return Boolean(rawDate && rawDate.trim());
}

/**
 * Parse Arabic/English/ISO date strings into a UTC Date (interpreting zoneless times as KSA UTC+3).
 * Ambiguous numeric dates like "04/05/2026" return null unless allowAmbiguousDayFirst is true.
 */
export function parseDate(dateStr: string | null | undefined, options?: { allowAmbiguousDayFirst?: boolean }): Date | null {
  if (!dateStr) return null;
  let cleaned = dateStr.trim();
  if (!cleaned) return null;

  // Transliterate Arabic digits/months and normalize meridiem (ص/م) before stripping calendar suffixes.
  if (/[\u0080-\uFFFF]/.test(cleaned)) {
    cleaned = cleaned.replace(ARABIC_DIGIT_RE, (ch) => ARABIC_DIGIT_MAP[ch] ?? ch);
    cleaned = cleaned.replace(ARABIC_MONTH_RE, (word) => {
      const monthNum = ARABIC_MONTHS[word];
      if (!monthNum) return word;
      const monthNames = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
      ];
      return monthNames[monthNum - 1] ?? word;
    });
    cleaned = cleaned.replace(AR_AM_RE, "$1 AM");
    cleaned = cleaned.replace(AR_PM_RE, "$1 PM");
    cleaned = cleaned.replace(HIJRI_SUFFIX_RE, "");
    cleaned = cleaned.replace(GREG_SUFFIX_RE, "");
    cleaned = cleaned.replace(AR_DAY_RE, "");
  }
  cleaned = cleaned.replace(WS_RE, " ").trim();
  if (!cleaned) return null;

  // ISO dates are strictly year-month-day (never day-first).
  const isoMatch = ISO_DT_RE.exec(cleaned);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = Number(isoMatch[6] ?? 0);
    if (year < 1900) return null;
    // Validate calendar components so invalid dates like 2026-02-30 never roll over in Date.parse.
    const validated = buildKsaDate(year, month, day, hour, minute, second);
    if (!validated) return null;
    if (isoMatch[7]) {
      const parsed = Date.parse(cleaned);
      return Number.isNaN(parsed) ? null : new Date(parsed);
    }
    return validated;
  }

  const ymdMatch = YMD_RE.exec(cleaned);
  if (ymdMatch) {
    const year = Number(ymdMatch[1]);
    if (year < 1900) return null;
    return buildKsaDate(
      year,
      Number(ymdMatch[2]),
      Number(ymdMatch[3]),
      Number(ymdMatch[4] ?? 0),
      Number(ymdMatch[5] ?? 0),
      Number(ymdMatch[6] ?? 0),
    );
  }

  const numMatch = NUMERIC_DMY_RE.exec(cleaned);
  if (numMatch) {
    const first = Number(numMatch[1]);
    const second = Number(numMatch[2]);
    const year = Number(numMatch[3]);
    if (year < 1900) return null;
    const hour = applyMeridiem(Number(numMatch[4] ?? 0), numMatch[7]);
    if (hour === null) return null;
    const minute = Number(numMatch[5] ?? 0);
    const secondVal = Number(numMatch[6] ?? 0);

    if (first <= 12 && second <= 12 && !options?.allowAmbiguousDayFirst) {
      return null;
    }
    if (second > 12 && first <= 12) {
      return buildKsaDate(year, first, second, hour, minute, secondVal);
    }
    return buildKsaDate(year, second, first, hour, minute, secondVal);
  }

  const mdyMatch = MONTH_DAY_YEAR_RE.exec(cleaned);
  if (mdyMatch) {
    const month = ENGLISH_MONTHS[mdyMatch[1]!.toLowerCase()];
    const hour = applyMeridiem(Number(mdyMatch[4] ?? 0), mdyMatch[7]);
    if (month && hour !== null) {
      return buildKsaDate(Number(mdyMatch[3]), month, Number(mdyMatch[2]), hour, Number(mdyMatch[5] ?? 0), Number(mdyMatch[6] ?? 0));
    }
  }

  const dmyMatch = DAY_MONTH_YEAR_RE.exec(cleaned);
  if (dmyMatch) {
    const month = ENGLISH_MONTHS[dmyMatch[2]!.toLowerCase()];
    const hour = applyMeridiem(Number(dmyMatch[4] ?? 0), dmyMatch[7]);
    if (month && hour !== null) {
      return buildKsaDate(Number(dmyMatch[3]), month, Number(dmyMatch[1]), hour, Number(dmyMatch[5] ?? 0), Number(dmyMatch[6] ?? 0));
    }
  }

  return null;
}

export function formatKsaDate(date: Date | null | undefined): string {
  if (!date) return "N/A";
  const ksa = new Date(date.getTime() + KSA_OFFSET_MS);
  return `${ksa.getUTCFullYear()}-${pad2(ksa.getUTCMonth() + 1)}-${pad2(ksa.getUTCDate())}`;
}

export function formatKsaIso(date: Date): string {
  const ksa = new Date(date.getTime() + KSA_OFFSET_MS);
  return (
    `${ksa.getUTCFullYear()}-${pad2(ksa.getUTCMonth() + 1)}-${pad2(ksa.getUTCDate())}` +
    `T${pad2(ksa.getUTCHours())}:${pad2(ksa.getUTCMinutes())}:${pad2(ksa.getUTCSeconds())}+03:00`
  );
}

/** A date-only closing timestamp (00:00:00 KSA) stays open until 23:59:59 KSA that day. */
export function endOfCloseDayKsa(closeDate: Date): Date {
  const ksa = new Date(closeDate.getTime() + KSA_OFFSET_MS);
  if (ksa.getUTCHours() === 0 && ksa.getUTCMinutes() === 0 && ksa.getUTCSeconds() === 0) {
    return new Date(closeDate.getTime() + (24 * 60 * 60 - 1) * 1000);
  }
  return closeDate;
}

export function isNewTender(publishDate: Date | null, hours = 24, now: Date = new Date()): boolean {
  if (!publishDate) return true;
  const ageMs = now.getTime() - publishDate.getTime();
  return ageMs >= 0 && ageMs <= hours * 3600 * 1000;
}

export function isClosingSoon(closeDate: Date | null, days = 30, now: Date = new Date()): boolean {
  if (!closeDate) return true;
  const remainingMs = closeDate.getTime() - now.getTime();
  return remainingMs >= 0 && remainingMs <= days * 24 * 3600 * 1000;
}
