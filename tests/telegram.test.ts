import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Logger } from "../src/logger.js";
import type { TenderRow } from "../src/models.js";
import {
  buildMessages,
  sendTelegramAlert,
  sendTelegramTestMessage,
  telegramCredentialsConfigured,
} from "../src/telegram.js";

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

function makeRow(overrides: Partial<TenderRow> = {}): TenderRow {
  return {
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
    ...overrides,
  };
}

describe("telegram notifier", () => {
  it("escapes HTML entities, assigns urgency tags, and routes Both matches into both sections", () => {
    const urgentEvs = makeRow({
      site: "EVS & Co",
      title: "EV <Repair> & Firmware Update",
      refNumber: "REF_[1]",
      daysLeft: 2,
      link: "https://example.com/tender?x=1&y=2",
      companyMatch: "EVS",
      description: "Mixed English & Arabic scope <upgrade> for عربي fleet diagnostics.",
    });
    const soonBoth = makeRow({
      title: "EV Charging + Fleet Service",
      refNumber: "REF-2",
      daysLeft: 5,
      companyMatch: "Both",
    });

    const [message] = buildMessages([urgentEvs, soonBoth], "2026-04-05");
    assert.ok(message);
    assert.ok(!message.includes("<Repair>"));
    assert.ok(message.includes("&lt;Repair&gt;"));
    assert.ok(message.includes("EVS &amp; Co"));
    assert.ok(message.includes("[URGENT]"));
    assert.ok(message.includes("[Soon]"));
    assert.ok(message.includes("Climatech Charger (1)"));
    assert.ok(message.includes("EVS (2)"));
    assert.ok(message.includes("عربي"));
    assert.ok(message.includes('href="https://example.com/tender?x=1&amp;y=2"'));
  });

  it("splits long digests cleanly under Telegram's 4096-char limit and returns false on partial delivery failure", async () => {
    const rows = Array.from({ length: 28 }, (_, i) =>
      makeRow({
        refNumber: `REF-${i}`,
        title: `Supply and installation of EV DC fast charging station site ${i} with civil works`,
        description: "A".repeat(160),
      }),
    );

    const chunks = buildMessages(rows, "2026-12-18");
    assert.ok(chunks.length >= 2, `Expected multiple chunks, got ${chunks.length}`);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 4096, `Chunk exceeded 4096 chars: ${chunk.length}`);
      assert.ok(!chunk.startsWith("\n"), "Split chunk should not start with a blank newline");
    }

    const slept: number[] = [];
    let callCount = 0;
    const partialOk = await sendTelegramAlert(rows, "2026-12-18", {
      botToken: "123:tok",
      chatId: "456",
      sleepImpl: async (ms) => {
        slept.push(ms);
      },
      fetchImpl: async () => {
        callCount += 1;
        // First chunk succeeds, second fails with 400 (non-retryable).
        return new Response(callCount === 1 ? '{"ok":true}' : '{"ok":false}', {
          status: callCount === 1 ? 200 : 400,
        });
      },
    });
    assert.equal(partialOk, false);
    assert.equal(slept[0], 500);
  });

  it("checks credential availability cleanly and skips HTTP when tender list is empty or credentials are missing", async () => {
    assert.equal(telegramCredentialsConfigured("", ""), false);
    assert.equal(telegramCredentialsConfigured("tok", "123"), true);

    let called = false;
    const emptyOk = await sendTelegramAlert([], "2026-04-29", {
      botToken: "token",
      chatId: "123",
      fetchImpl: async () => {
        called = true;
        return new Response("ok");
      },
    });
    assert.equal(emptyOk, false);
    assert.equal(called, false);

    const missingCredsOk = await sendTelegramAlert([makeRow()], "2026-04-29", {
      botToken: "",
      chatId: "",
      fetchImpl: async () => {
        called = true;
        return new Response("ok");
      },
    });
    assert.equal(missingCredsOk, false);
    assert.equal(called, false);
  });

  it("retries 429 honoring Telegram retry_after and redacts bot token from error responses, thrown network errors, and test messages", async () => {
    const secret = "999999:SUPER_SECRET_BOT_TOKEN";
    const slept: number[] = [];
    const { logger, messages } = makeMemoryLogger();
    let attempts = 0;

    const ok = await sendTelegramAlert([makeRow()], "2026-10-01", {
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

    // Echoing the bot token in an HTTP 401 response body or network error must never leak it to logs.
    const { logger: errLogger, messages: errLogs } = makeMemoryLogger();
    const httpErrOk = await sendTelegramAlert([makeRow()], "2026-10-01", {
      botToken: secret,
      chatId: "123",
      logger: errLogger,
      fetchImpl: async () => new Response(`Unauthorized bot ${secret}`, { status: 401 }),
    });
    assert.equal(httpErrOk, false);

    const netErrOk = await sendTelegramTestMessage({
      botToken: secret,
      chatId: "123",
      logger: errLogger,
      sleepImpl: async () => {},
      fetchImpl: async (input) => {
        throw new Error(`socket hang up on ${String(input)}`);
      },
    });
    assert.equal(netErrOk, false);

    const combinedLogs = [...messages, ...errLogs].join("\n");
    assert.ok(!combinedLogs.includes(secret), "Bot token leaked into logs");
    assert.ok(combinedLogs.includes("[REDACTED]"));
  });
});
