import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchTender } from "../src/keywords.js";

describe("keywords business classification", () => {
  it("rejects generic electrical spare parts for EVS", () => {
    const result = matchTender("توريد و مواد كهربائية قطع غيار و قواطع");
    assert.equal(result.matched, false);
    assert.equal(result.company, "");
  });

  it("matches explicit electric vehicle spare parts for EVS", () => {
    const result = matchTender("توريد قطع غيار للمركبات الكهربائية");
    assert.equal(result.matched, true);
    assert.equal(result.company, "EVS");
    assert.ok(result.matchedKeywords.includes("قطع غيار"));
  });

  it("matches electric fleet maintenance for EVS", () => {
    const result = matchTender("صيانة أسطول كهربائي");
    assert.equal(result.matched, true);
    assert.equal(result.company, "EVS");
    assert.ok(result.matchedKeywords.includes("أسطول كهربائي"));
  });

  it("matches Climatech charging station deployment", () => {
    const result = matchTender(
      "Supply and installation of EV charging stations",
      "Includes charger installation and commissioning for public parking.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "Climatech");
    assert.ok(
      result.matchedKeywords.includes("charging station") || result.matchedKeywords.includes("charger installation"),
    );
  });

  it("matches Climatech consultation and CPMS scope", () => {
    const result = matchTender(
      "Consultation and site assessment for EV charging network rollout",
      "Includes CPMS SaaS, regulatory approvals, and CPO operations for public charging.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "Climatech");
    assert.ok(result.matchedKeywords.some((kw) => ["consultation", "site assessment", "cpms"].includes(kw)));
  });

  it("matches EVS firmware and HV battery module scope", () => {
    const result = matchTender(
      "EV firmware update and HV battery module repair for electric bus fleet",
      "Includes BMS diagnostics, inverter repair, and extended service packages.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "EVS");
    assert.ok(result.matchedKeywords.some((kw) => ["firmware", "battery module", "bms"].includes(kw)));
  });

  it("classifies combined charging and fleet maintenance as Both", () => {
    const result = matchTender(
      "EV charging station deployment and electric bus fleet maintenance",
      "Includes OCPP chargers and EV workshop servicing.",
    );
    assert.equal(result.matched, true);
    assert.equal(result.company, "Both");
  });

  it("rejects generic motor repair, software dev, and non-EV BESS", () => {
    for (const [title, desc] of [
      ["Electric Motor Repair", "Repair and Rehabilitation of an Electric Motor."],
      ["Website development and mobile application development for customer portal", "Backend analytics and hosting."],
      ["Battery energy storage system with substation and transformer upgrade", "Cable laying and civil works."],
    ]) {
      const result = matchTender(title!, desc!);
      assert.equal(result.matched, false, `Expected reject for: ${title}`);
      assert.equal(result.company, "");
    }
  });
});
