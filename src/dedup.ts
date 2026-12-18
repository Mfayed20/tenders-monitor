import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS seen (
    hash TEXT PRIMARY KEY,
    site TEXT,
    title TEXT,
    ref_number TEXT,
    first_seen TEXT
)
`;
const SQLITE_CHUNK = 500;

/** Exact SHA-256[:16] key compatible with legacy Python seen_tenders.db caches. */
export function makeTenderHash(site: string, title: string, refNumber: string): string {
  const raw = `${site}|${title.trim()}|${refNumber.trim()}`.toLowerCase();
  return createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}

/**
 * SQLite deduplication store using Node.js's built-in node:sqlite.
 * Keeps SQLite's default rollback journal mode (not WAL) so GitHub Actions' single-file
 * cache of output/seen_tenders.db never loses sidecar -wal/-shm files.
 */
export class DedupStore {
  readonly dbPath: string;
  private initialized = false;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 30000");
      if (!this.initialized) {
        db.exec(SCHEMA_SQL);
        const cols = db.prepare("PRAGMA table_info(seen)").all() as { name: string }[];
        if (!cols.some((c) => c.name === "ref_number")) {
          db.exec("ALTER TABLE seen ADD COLUMN ref_number TEXT");
        }
        this.initialized = true;
      }
      return fn(db);
    } finally {
      db.close();
    }
  }

  ensureInitialized(): string {
    return this.withDb(() => this.dbPath);
  }

  isSeen(site: string, title: string, refNumber: string): boolean {
    const hash = makeTenderHash(site, title, refNumber);
    return this.withDb((db) => {
      const row = db.prepare("SELECT 1 FROM seen WHERE hash = ?").get(hash);
      return row !== undefined;
    });
  }

  seenHashes(hashes: readonly string[]): Set<string> {
    const unique = [...new Set(hashes)];
    if (unique.length === 0) return new Set();
    return this.withDb((db) => {
      const found = new Set<string>();
      for (let start = 0; start < unique.length; start += SQLITE_CHUNK) {
        const chunk = unique.slice(start, start + SQLITE_CHUNK);
        const placeholders = chunk.map(() => "?").join(",");
        const rows = db.prepare(`SELECT hash FROM seen WHERE hash IN (${placeholders})`).all(...chunk) as {
          hash: string;
        }[];
        for (const row of rows) {
          found.add(row.hash);
        }
      }
      return found;
    });
  }

  markSeen(site: string, title: string, refNumber: string): void {
    this.markSeenMany([[site, title, refNumber]]);
  }

  markSeenMany(items: readonly [string, string, string][]): number {
    if (items.length === 0) return 0;
    const nowIso = new Date().toISOString();
    return this.withDb((db) => {
      const stmt = db.prepare(
        "INSERT OR IGNORE INTO seen (hash, site, title, ref_number, first_seen) VALUES (?, ?, ?, ?, ?)",
      );
      db.exec("BEGIN");
      try {
        for (const [site, title, refNumber] of items) {
          stmt.run(makeTenderHash(site, title, refNumber), site, title.trim(), refNumber.trim(), nowIso);
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return items.length;
    });
  }

  purgeOld(days = 90): number {
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
    return this.withDb((db) => {
      const info = db.prepare("DELETE FROM seen WHERE first_seen < ?").run(cutoff);
      return Number(info.changes);
    });
  }
}
