import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { PROJECT_ROOT, type CompanyMatch } from "./models.js";

export interface MatchResult {
  matched: boolean;
  company: CompanyMatch | "";
  matchedKeywords: string[];
  rejectReason: string;
}

const DEFAULT_YAML_PATH = path.join(PROJECT_ROOT, "config", "keywords.yaml");

const AR_DIACRITICS_RE = /[\u064B-\u0652\u0670\u0640]/g;
const AR_FOLD_MAP: Record<string, string> = {
  أ: "ا",
  إ: "ا",
  آ: "ا",
  ٱ: "ا",
  ة: "ه",
  ى: "ي",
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
const AR_FOLD_RE = /[أإآٱةى٠-٩]/g;
const WS_SEP_RE = /[-_/\\\s]+/g;
const AR_CHAR_RE = /[\u0600-\u06FF]/;
const ASCII_LETTER_RE = /[a-z]/;
const NON_ASCII_RE = /[\u0080-\uFFFF]/;

// Arabic words may carry the article or a joined letter (السيارات, وشواحن, للشحن).
const AR_PREFIX = "(?<![\\u0621-\\u064A])(?:[وفبلك]?(?:ال|لل)|[وفبلك])?";
// Endings that turn a keyword into another word: شاحنات / شاحنة are trucks, not chargers.
const AR_NOT_ENDING: Record<string, string> = { شاحن: "ات|ه" };

// Words that tie a charging phrase to vehicles or charging sites (Layer 3 override).
export const EV_CONTEXT: readonly string[] = [
  "ev", "evs", "evse", "electric vehicle", "electric car", "electric bus", "electric truck", "vehicle", "car",
  "charging station", "charging hub", "charge point", "chargepoint", "wallbox", "parking",
  "سيار", "مركب", "حافلات", "شاحنات كهربائيه", "محطه شحن", "محطات شحن", "نقاط شحن", "مواقف",
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Fold text for matching: lowercase, unified Arabic letters, no diacritics.
 * Etimad titles mix spellings (سيارة / سياره, إصلاح / اصلاح) and sometimes use
 * Arabic presentation forms, so both text and keywords are NFKC-folded the same way.
 */
export function normalizeText(text: string): string {
  if (!text) return "";
  let out: string;
  if (NON_ASCII_RE.test(text)) {
    out = text
      .normalize("NFKC")
      .toLowerCase()
      .replace(AR_DIACRITICS_RE, "")
      .replace(AR_FOLD_RE, (ch) => AR_FOLD_MAP[ch] ?? ch);
  } else {
    out = text.toLowerCase();
  }
  return out.replace(WS_SEP_RE, " ").trim();
}

function arStem(word: string): string {
  return word.startsWith("ال") && word.length > 3 ? word.slice(2) : word;
}

function arWordPattern(word: string): string {
  const stem = arStem(word);
  const notEnding = AR_NOT_ENDING[stem];
  return AR_PREFIX + escapeRegex(stem) + (notEnding ? `(?!${notEnding})` : "");
}

interface CompiledWord {
  readonly raw: string;
  readonly anchor: string;
  readonly extraStems: readonly string[];
  readonly pattern: RegExp;
  readonly hasArabic: boolean;
  readonly hasAsciiLetter: boolean;
}

const wordCache = new Map<string, CompiledWord>();

function compileWord(word: string): CompiledWord {
  const cached = wordCache.get(word);
  if (cached) return cached;

  const folded = normalizeText(word);
  const hasArabic = AR_CHAR_RE.test(folded);
  const hasAsciiLetter = ASCII_LETTER_RE.test(folded);
  let compiled: CompiledWord;

  if (hasArabic) {
    const parts = folded.split(" ").filter(Boolean);
    const stems = parts.map((part) => (AR_CHAR_RE.test(part[0] ?? "") ? arStem(part) : part));
    const source = parts
      .map((part) => (AR_CHAR_RE.test(part[0] ?? "") ? arWordPattern(part) : escapeRegex(part)))
      .join("\\s+");
    const uniqueStems = [...new Set(stems)].sort((a, b) => b.length - a.length);
    compiled = {
      raw: word,
      anchor: uniqueStems[0] ?? folded,
      extraStems: uniqueStems.slice(1),
      pattern: new RegExp(source),
      hasArabic,
      hasAsciiLetter,
    };
  } else {
    compiled = {
      raw: word,
      anchor: folded,
      extraStems: [],
      pattern: new RegExp(`\\b${escapeRegex(folded)}(?:s|es)?\\b`),
      hasArabic,
      hasAsciiLetter,
    };
  }

  wordCache.set(word, compiled);
  return compiled;
}

function matchesCompiledWord(item: CompiledWord, text: string, hasAr: boolean, hasEn: boolean): boolean {
  if (item.hasArabic && !hasAr) return false;
  if (item.hasAsciiLetter && !hasEn) return false;
  if (!text.includes(item.anchor)) return false;
  for (let i = 0; i < item.extraStems.length; i += 1) {
    if (!text.includes(item.extraStems[i]!)) return false;
  }
  return item.pattern.test(text);
}

class WordSet {
  private readonly items: readonly CompiledWord[];

  constructor(keywords: readonly string[]) {
    this.items = keywords.filter(Boolean).map(compileWord);
  }

  anyMatch(text: string, hasAr: boolean, hasEn: boolean): boolean {
    for (let i = 0; i < this.items.length; i += 1) {
      if (matchesCompiledWord(this.items[i]!, text, hasAr, hasEn)) return true;
    }
    return false;
  }

  findHits(text: string, hasAr: boolean, hasEn: boolean): string[] {
    const hits: string[] = [];
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      if (matchesCompiledWord(item, text, hasAr, hasEn)) {
        hits.push(item.raw);
      }
    }
    return hits;
  }
}

interface CompoundEntry {
  readonly keyword: CompiledWord;
  readonly context: WordSet;
}

class CompoundSet {
  private readonly entries: readonly CompoundEntry[];

  constructor(compounds: readonly [string, readonly string[]][]) {
    const contextCache = new Map<string, WordSet>();
    const built: CompoundEntry[] = [];
    for (const [kw, contexts] of compounds) {
      const cacheKey = contexts.join("\u0000");
      let ctxSet = contextCache.get(cacheKey);
      if (!ctxSet) {
        ctxSet = new WordSet(contexts);
        contextCache.set(cacheKey, ctxSet);
      }
      built.push({ keyword: compileWord(kw), context: ctxSet });
    }
    this.entries = built;
  }

  findHits(text: string, hasAr: boolean, hasEn: boolean): string[] {
    const ctxMemo = new Map<WordSet, boolean>();
    const hits: string[] = [];
    for (let i = 0; i < this.entries.length; i += 1) {
      const entry = this.entries[i]!;
      if (!matchesCompiledWord(entry.keyword, text, hasAr, hasEn)) continue;
      let ctxOk = ctxMemo.get(entry.context);
      if (ctxOk === undefined) {
        ctxOk = entry.context.anyMatch(text, hasAr, hasEn);
        ctxMemo.set(entry.context, ctxOk);
      }
      if (ctxOk) {
        hits.push(entry.keyword.raw);
      }
    }
    return hits;
  }
}

export interface KeywordRules {
  readonly climatechSimple: WordSet;
  readonly climatechCompound: CompoundSet;
  readonly evsSimple: WordSet;
  readonly evsCompound: CompoundSet;
  readonly evsEvAnchors: WordSet;
  readonly evsVehicleAnchors: WordSet;
  readonly evsScopeAnchors: WordSet;
  readonly evsSupplyNegative: WordSet;
  readonly generalEv: WordSet;
  readonly negative: WordSet;
  readonly evContext: WordSet;
}

interface RawCompound {
  keyword?: unknown;
  context?: unknown;
}

interface RawKeywordsYaml {
  negative?: unknown;
  general_ev?: unknown;
  climatech?: {
    simple_en?: unknown;
    simple_ar?: unknown;
    compound_en?: unknown;
    compound_ar?: unknown;
  };
  evs?: {
    simple_en?: unknown;
    simple_ar?: unknown;
    compound_en?: unknown;
    compound_ar?: unknown;
    ev_anchors_en?: unknown;
    ev_anchors_ar?: unknown;
    vehicle_anchors_en?: unknown;
    vehicle_anchors_ar?: unknown;
    service_anchors_en?: unknown;
    service_anchors_ar?: unknown;
    supply_negative?: unknown;
  };
}

function cleanList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.map((v) => String(v ?? "").trim()).filter(Boolean);
}

function parseCompounds(entries: unknown): [string, string[]][] {
  if (!Array.isArray(entries)) return [];
  const out: [string, string[]][] = [];
  for (const raw of entries as RawCompound[]) {
    if (!raw || typeof raw !== "object") continue;
    const kw = String(raw.keyword ?? "").trim();
    const ctx = cleanList(raw.context);
    if (kw && ctx.length > 0) {
      out.push([kw, ctx]);
    }
  }
  return out;
}

export function loadKeywordRules(yamlPath: string = DEFAULT_YAML_PATH): KeywordRules {
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`Keyword config not found: ${yamlPath}`);
  }
  const raw = parseYaml(fs.readFileSync(yamlPath, "utf8")) as RawKeywordsYaml;
  if (!raw || typeof raw !== "object") {
    throw new Error(`Invalid keyword config format in ${yamlPath}`);
  }

  const climatech = raw.climatech ?? {};
  const evs = raw.evs ?? {};

  const evsEvAnchors = [...cleanList(evs.ev_anchors_en), ...cleanList(evs.ev_anchors_ar)];
  const evsVehicleAnchors = [...cleanList(evs.vehicle_anchors_en), ...cleanList(evs.vehicle_anchors_ar)];
  const evsServiceAnchors = [...cleanList(evs.service_anchors_en), ...cleanList(evs.service_anchors_ar)];

  return {
    climatechSimple: new WordSet([...cleanList(climatech.simple_en), ...cleanList(climatech.simple_ar)]),
    climatechCompound: new CompoundSet([
      ...parseCompounds(climatech.compound_en),
      ...parseCompounds(climatech.compound_ar),
    ]),
    evsSimple: new WordSet([...cleanList(evs.simple_en), ...cleanList(evs.simple_ar)]),
    evsCompound: new CompoundSet([...parseCompounds(evs.compound_en), ...parseCompounds(evs.compound_ar)]),
    evsEvAnchors: new WordSet(evsEvAnchors),
    evsVehicleAnchors: new WordSet(evsVehicleAnchors),
    evsScopeAnchors: new WordSet([...evsVehicleAnchors, ...evsServiceAnchors]),
    evsSupplyNegative: new WordSet(cleanList(evs.supply_negative)),
    generalEv: new WordSet(cleanList(raw.general_ev)),
    negative: new WordSet(cleanList(raw.negative)),
    evContext: new WordSet(EV_CONTEXT),
  };
}

let defaultRulesCache: KeywordRules | null = null;

function getDefaultRules(): KeywordRules {
  if (!defaultRulesCache) {
    defaultRulesCache = loadKeywordRules();
  }
  return defaultRulesCache;
}

export function matchTender(title: string, description = "", rules: KeywordRules = getDefaultRules()): MatchResult {
  const combined = normalizeText(`${title} ${description}`);
  const hasAr = NON_ASCII_RE.test(combined) && AR_CHAR_RE.test(combined);
  const hasEn = ASCII_LETTER_RE.test(combined);

  const climatechSimple = rules.climatechSimple.findHits(combined, hasAr, hasEn);
  let climatechHits = [...climatechSimple, ...rules.climatechCompound.findHits(combined, hasAr, hasEn)];

  const evsSimple = rules.evsSimple.findHits(combined, hasAr, hasEn);
  const evsCompound =
    rules.evsEvAnchors.anyMatch(combined, hasAr, hasEn) && rules.evsScopeAnchors.anyMatch(combined, hasAr, hasEn)
      ? rules.evsCompound.findHits(combined, hasAr, hasEn)
      : [];
  let evsHits = [...evsSimple, ...evsCompound];

  let evsRejectReason = "";
  if (
    evsHits.length > 0 &&
    rules.evsSupplyNegative.anyMatch(combined, hasAr, hasEn) &&
    !rules.evsVehicleAnchors.anyMatch(combined, hasAr, hasEn)
  ) {
    evsHits = [];
    evsRejectReason = "evs_supply_negative";
  }

  // Generic EV mentions with no specific scope ("supply of electric vehicles") go to Climatech.
  if (climatechHits.length === 0 && evsHits.length === 0) {
    climatechHits = rules.generalEv.findHits(combined, hasAr, hasEn);
  }

  if (climatechHits.length === 0 && evsHits.length === 0) {
    return {
      matched: false,
      company: "",
      matchedKeywords: [],
      rejectReason: evsRejectReason || "no_business_match",
    };
  }

  // A clear EV/charging simple phrase plus vehicle/site context overrides negative words so
  // large charging hubs with transformers or substations are kept, while phone/laptop chargers stay out.
  const hasClearMatch =
    (climatechSimple.length > 0 || evsSimple.length > 0) && rules.evContext.anyMatch(combined, hasAr, hasEn);
  if (!hasClearMatch && rules.negative.anyMatch(combined, hasAr, hasEn)) {
    return {
      matched: false,
      company: "",
      matchedKeywords: [],
      rejectReason: "shared_negative",
    };
  }

  let company: CompanyMatch;
  if (climatechHits.length > 0 && evsHits.length > 0) {
    company = "Both";
  } else if (climatechHits.length > 0) {
    company = "Climatech";
  } else {
    company = "EVS";
  }

  return {
    matched: true,
    company,
    matchedKeywords: [...new Set([...climatechHits, ...evsHits])],
    rejectReason: "",
  };
}
