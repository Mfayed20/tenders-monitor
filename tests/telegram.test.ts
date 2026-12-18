import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Logger } from "../src/logger.js";
import type { TenderRow } from "../src/models.js";
import { buildMessages, sendTelegramAlert, telegramCredentialsConfigured } from "../src/telegram.js";

function makeMemoryLogger(): { logger: Logger; messages: string[] } {
  const messages: string[] = [];
  const logger: Logger = {
    debug: (m) => messages.push(m),
    info: (m) => messages.push(m),
    warning: (m) => messages.push(m),
    error: (m) => messages.push(m),
    child: () => logger,
  };
  return { logger, messages };
}

describe("telegram notifier", () => {
  it("escapes HTML entities and includes Arabic/English scope and link", () => {
    const tender: TenderRow = {
      site: "EVS & Co",
      title: "EV <Repair> & Firmware Update",
      refNumber: "REF_[1]",
      publishDate: "2026-04-05",
      closeDate: "2026-04-10",
      daysLeft: 5,
      link: "https://example.com/tender?x=1&y=2",
      companyMatch: "EVS",
      matchedKeywords: "firmware, battery module",
      description: "Mixed English & Arabic scope <upgrade> for عربي fleet diagnostics.",
      dedupTitle: "EV <Repair> & Firmware Update",
      dedupRefNumber: "REF_[1]",
    };

    const [message] = buildMessages([tender], "2026-04-05");
    assert.ok(message);
    assert.ok(!message.includes("<Repair>"));
    assert.ok(message.includes("&lt;Repair&gt;"));
    assert.ok(message.includes("EVS &amp; Co"));
    assert.ok(message.includes("Scope:"));
    assert.ok(message.includes("عربي"));
    assert.ok(message.includes('href="https://example.com/tender?x=1&amp;y=2"'));
  });

  it("checks credential availability cleanly", () => {
    assert.equal(telegramCredentialsConfigured("", ""), false);
    assert.equal(telegramCredentialsConfigured("tok", "123"), true);
  });

  it("skips HTTP call when tender list is empty", async () => {
    let called = false;
    const ok = await sendTelegramAlert([], "2026-04-29", {
      botToken: "token",
      chatId: "123",
      fetchImpl: async () => {
        called = true;
        return new Response("ok");
      },
    });
    assert.equal(ok, false);
    assert.equal(called, false);
  });

  it("retries 429 honoring Telegram retry_after and redacts bot token from logs", async () => {
    const secret = "999999:SUPER_SECRET_BOT_TOKEN";
    const slept: number[] = [];
    const { logger, messages } = makeMemoryLogger();
    let attempts = 0;

    const tender: TenderRow = {
      site: "Etimad",
      title: "EV charger supply",
      refNumber: "R-1",
      publishDate: "2026-10-01",
      closeDate: "2026-11-01",
      daysLeft: 10,
      link: "https://tenders.etimad.sa/x",
      companyMatch: "Climatech",
      matchedKeywords: "ev charger",
      description: "",
      dedupTitle: "EV charger supply",
      dedupRefNumber: "R-1",
    };

    const ok = await sendTelegramAlert([tender], "2026-10-01", {
      botToken: secret,
      chatId: "123",
      logger,
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 3 } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    assert.equal(ok, true);
    assert.equal(attempts, 2);
    assert.deepEqual(slept, [3000]);
    const allLogs = messages.join("\n");
    assert.ok(!allLogs.includes(secret));
    assert.ok(allLogs.includes("[REDACTED]"));
  });
});
