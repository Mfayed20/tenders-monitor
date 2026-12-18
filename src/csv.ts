import fs from "node:fs";
import path from "node:path";
import type { Logger } from "./logger.js";
import type { TenderRow } from "./models.js";

export const CSV_HEADER = [
  "Site",
  "Title",
  "Ref#",
  "Published",
  "Deadline",
  "Days Left",
  "Link",
  "Match (Company)",
  "Keywords",
  "Description",
] as const;

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function csvSafeValue(value: string | number): string {
  const str = String(value);
  return FORMULA_PREFIX_RE.test(str.replace(/^ +/, "")) || FORMULA_PREFIX_RE.test(str.trimStart()) ? `'${str}` : str;
}

function escapeCsvCell(value: string | number): string {
  const safe = csvSafeValue(value);
  if (safe.includes(",") || safe.includes('"') || safe.includes("\n") || safe.includes("\r")) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function formatRow(row: TenderRow): string {
  const values: (string | number)[] = [
    row.site,
    row.title,
    row.refNumber,
    row.publishDate,
    row.closeDate,
    row.daysLeft !== null ? row.daysLeft : "N/A",
    row.link,
    row.companyMatch,
    row.matchedKeywords,
    row.description,
  ];
  return values.map(escapeCsvCell).join(",");
}

/** Write the latest daily CSV snapshot and append non-empty runs to all_tenders.csv. */
export function writeCsv(
  tenders: readonly TenderRow[],
  dateStr: string,
  outputDir: string,
  options?: { appendMaster?: boolean; logger?: Logger },
): string {
  const appendMaster = options?.appendMaster ?? true;
  fs.mkdirSync(outputDir, { recursive: true });
  const csvPath = path.join(outputDir, `tenders_${dateStr}.csv`);

  const headerLine = CSV_HEADER.join(",");
  const bodyLines = tenders.map(formatRow);
  const bom = "\uFEFF";
  const snapshotContent = bom + [headerLine, ...bodyLines].join("\r\n") + "\r\n";
  fs.writeFileSync(csvPath, snapshotContent, "utf8");

  if (bodyLines.length === 0) {
    options?.logger?.info(`Daily CSV snapshot written: ${path.basename(csvPath)} (0 rows)`);
    return csvPath;
  }

  if (!appendMaster) {
    options?.logger?.info(
      `Daily CSV snapshot written: ${path.basename(csvPath)} (${bodyLines.length} rows); master append skipped`,
    );
    return csvPath;
  }

  const masterPath = path.join(outputDir, "all_tenders.csv");
  const masterExists = fs.existsSync(masterPath);
  const chunk = masterExists
    ? bodyLines.join("\r\n") + "\r\n"
    : bom + [headerLine, ...bodyLines].join("\r\n") + "\r\n";
  fs.appendFileSync(masterPath, chunk, "utf8");

  options?.logger?.info(
    `CSV written: ${path.basename(csvPath)} (${bodyLines.length} rows), master: ${path.basename(masterPath)}`,
  );
  return csvPath;
}
