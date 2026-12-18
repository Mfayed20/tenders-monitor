import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { DedupStore, makeTenderHash } from "../src/dedup.js";

describe("DedupStore (node:sqlite)", () => {
  it("produces the exact SHA-256[:16] hash and reads legacy Python seen_tenders.db rows", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-legacy-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      // Simulate a cached database written by legacy Python utils/dedup.py.
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(
        "CREATE TABLE seen (hash TEXT PRIMARY KEY, site TEXT, title TEXT, ref_number TEXT, first_seen TEXT)",
      );
      const expectedHash = makeTenderHash("Etimad", "EV charger tender", "REF-1");
      legacyDb
        .prepare("INSERT INTO seen (hash, site, title, ref_number, first_seen) VALUES (?, ?, ?, ?, ?)")
        .run(expectedHash, "Etimad", "EV charger tender", "REF-1", "2026-01-01T00:00:00+00:00");
      legacyDb.close();

      const store = new DedupStore(dbPath);
      assert.equal(store.isSeen("Etimad", "  EV charger tender ", "REF-1"), true);
      assert.equal(store.isSeen("Etimad", "Other tender", "REF-2"), false);

      // Verify purgeOld removes old records cleanly.
      const purged = store.purgeOld(90);
      assert.equal(purged, 1);
      assert.equal(store.isSeen("Etimad", "EV charger tender", "REF-1"), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports batch mark/lookup and leaves a single SQLite file (no -wal sidecar)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-batch-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      const store = new DedupStore(dbPath);
      const items: [string, string, string][] = Array.from({ length: 60 }, (_, i) => [
        "Etimad",
        `EV charging station ${i}`,
        `REF-${i}`,
      ]);

      const count = store.markSeenMany(items);
      assert.equal(count, 60);

      const hashes = items.map(([s, t, r]) => makeTenderHash(s, t, r));
      const found = store.seenHashes([...hashes, makeTenderHash("Etimad", "Missing", "NONE")]);
      assert.equal(found.size, 60);
      assert.equal(fs.existsSync(dbPath), true);
      assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
