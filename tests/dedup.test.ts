import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { DedupStore, makeTenderHash } from "../src/dedup.js";

// Independently computed with Python 3 hashlib.sha256(f"{site}|{title.strip()}|{ref.strip()}".lower().encode("utf-8")).hexdigest()[:16]
const PYTHON_HASH_ASCII = "8c5bf8efa38693ab"; // ("Etimad", "EV charger tender", "REF-1")
const PYTHON_HASH_ARABIC = "58d30f8cf3fe1758"; // ("Etimad", "توريد وتركيب شواحن سيارات كهربائية", "261239000629")
const PYTHON_HASH_KSAGATE = "a0a18015ec77c7bf"; // ("KSATendersGate", "Supply of EV Charging Stations", "GTG-SA-EV001")

describe("DedupStore (node:sqlite)", () => {
  it("matches exact Python SHA-256[:16] hashes for ASCII and Arabic tenders and opens legacy Python 5-col and 4-col schemas", () => {
    assert.equal(makeTenderHash("Etimad", "EV charger tender", "REF-1"), PYTHON_HASH_ASCII);
    assert.equal(makeTenderHash("etimad", "  EV CHARGER TENDER ", " ref-1 "), PYTHON_HASH_ASCII);
    assert.equal(
      makeTenderHash("Etimad", "توريد وتركيب شواحن سيارات كهربائية", "261239000629"),
      PYTHON_HASH_ARABIC,
    );
    assert.equal(
      makeTenderHash("KSATendersGate", "Supply of EV Charging Stations", "GTG-SA-EV001"),
      PYTHON_HASH_KSAGATE,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-legacy-"));
    try {
      // Case 1: Legacy Python 5-column schema (utils/dedup.py)
      const db5Path = path.join(tmpDir, "seen_legacy_5col.db");
      const legacy5 = new DatabaseSync(db5Path);
      legacy5.exec(
        "CREATE TABLE seen (hash TEXT PRIMARY KEY, site TEXT, title TEXT, ref_number TEXT, first_seen TEXT)",
      );
      legacy5
        .prepare("INSERT INTO seen (hash, site, title, ref_number, first_seen) VALUES (?, ?, ?, ?, ?)")
        .run(PYTHON_HASH_ASCII, "Etimad", "EV charger tender", "REF-1", "2026-01-01T00:00:00+00:00");
      legacy5
        .prepare("INSERT INTO seen (hash, site, title, ref_number, first_seen) VALUES (?, ?, ?, ?, ?)")
        .run(
          PYTHON_HASH_ARABIC,
          "Etimad",
          "توريد وتركيب شواحن سيارات كهربائية",
          "261239000629",
          new Date().toISOString(),
        );
      legacy5.close();

      const store5 = new DedupStore(db5Path);
      assert.equal(store5.isSeen("Etimad", "  EV charger tender ", "REF-1"), true);
      assert.equal(store5.isSeen("Etimad", "توريد وتركيب شواحن سيارات كهربائية", "261239000629"), true);
      assert.equal(store5.isSeen("Etimad", "Other tender", "REF-2"), false);

      // purgeOld removes only expired rows and keeps fresh rows intact.
      const purged = store5.purgeOld(90);
      assert.equal(purged, 1);
      assert.equal(store5.isSeen("Etimad", "EV charger tender", "REF-1"), false);
      assert.equal(store5.isSeen("Etimad", "توريد وتركيب شواحن سيارات كهربائية", "261239000629"), true);

      // Case 2: Minimal legacy 4-column schema (hash, first_seen, title, site) without ref_number
      const db4Path = path.join(tmpDir, "seen_legacy_4col.db");
      const legacy4 = new DatabaseSync(db4Path);
      legacy4.exec("CREATE TABLE seen (hash TEXT PRIMARY KEY, first_seen TEXT, title TEXT, site TEXT)");
      legacy4
        .prepare("INSERT INTO seen (hash, first_seen, title, site) VALUES (?, ?, ?, ?)")
        .run(PYTHON_HASH_KSAGATE, "2026-12-10T00:00:00Z", "Supply of EV Charging Stations", "KSATendersGate");
      legacy4.close();

      const store4 = new DedupStore(db4Path);
      assert.equal(store4.isSeen("KSATendersGate", "Supply of EV Charging Stations", "GTG-SA-EV001"), true);
      // Writing new rows to the migrated 4-column DB must succeed cleanly.
      store4.markSeen("Etimad", "EV charger tender", "REF-1");
      assert.equal(store4.isSeen("Etimad", "EV charger tender", "REF-1"), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports multi-chunk (>500) batch mark/lookup and leaves a single SQLite file (no -wal sidecar)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dedup-batch-"));
    try {
      const dbPath = path.join(tmpDir, "seen_tenders.db");
      const store = new DedupStore(dbPath);
      const items: [string, string, string][] = Array.from({ length: 560 }, (_, i) => [
        "Etimad",
        `EV charging station ${i}`,
        `REF-${i}`,
      ]);

      const count = store.markSeenMany(items);
      assert.equal(count, 560);

      const hashes = items.map(([s, t, r]) => makeTenderHash(s, t, r));
      const found = store.seenHashes([...hashes, makeTenderHash("Etimad", "Missing", "NONE")]);
      assert.equal(found.size, 560);
      assert.equal(found.has(hashes[0]!), true);
      assert.equal(found.has(hashes[559]!), true);
      assert.equal(fs.existsSync(dbPath), true);
      assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
