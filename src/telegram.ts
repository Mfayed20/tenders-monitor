import { HttpStatusError, redactSecret, safeFetchText, type FetchLike } from "./http.js";
import type { Logger } from "./logger.js";
import type { TenderRow } from "./models.js";

const TELEGRAM_HOST = "api.telegram.org";
const MAX_MESSAGE_LEN = 4096; // Telegram Bot API hard limit per message
const MAX_DESCRIPTION_LEN = 180;
const TELEGRAM_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export interface TelegramOptions {
  botToken?: string;
  chatId?: string;
  logger?: Logger;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
}

function resolveCredentials(botToken?: string, chatId?: string): [string, string] {
  const token = (botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const cid = (chatId ?? process.env.TELEGRAM_CHAT_ID ?? "").trim();
  return [token, cid];
}

export function telegramCredentialsConfigured(botToken?: string, chatId?: string): boolean {
  const [token, cid] = resolveCredentials(botToken, chatId);
  return Boolean(token && cid);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function urgencyLabel(daysLeft: number | null): string {
  if (daysLeft === null) return "";
  if (daysLeft <= 3) return " [URGENT]";
  if (daysLeft <= 7) return " [Soon]";
  return "";
}

function clipText(text: string, limit = MAX_DESCRIPTION_LEN): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, limit);
  const spaceIdx = cut.lastIndexOf(" ");
  return (spaceIdx > 0 ? cut.slice(0, spaceIdx) : cut) + "...";
}

function formatTender(t: TenderRow, index: number): string {
  const urgency = urgencyLabel(t.daysLeft);
  const deadline = t.closeDate || "Unknown";
  const days = t.daysLeft !== null ? ` (${t.daysLeft}d left)` : "";

  const lines = [
    `<b>${index}.${escapeHtml(urgency)} [${escapeHtml(t.companyMatch)}]</b>`,
    escapeHtml(t.title),
    `Source: ${escapeHtml(t.site)} | Ref: ${escapeHtml(t.refNumber)}`,
    `Deadline: ${escapeHtml(`${deadline}${days}`)}`,
  ];
  if (t.description) {
    lines.push(`Scope: ${escapeHtml(clipText(t.description))}`);
  }
  if (t.link) {
    lines.push(`<a href="${escapeHtml(t.link)}">View tender</a>`);
  }
  return lines.join("\n");
}

export function buildMessages(tenders: readonly TenderRow[], dateStr: string): string[] {
  const climatech = tenders.filter((t) => t.companyMatch === "Climatech" || t.companyMatch === "Both");
  const evs = tenders.filter((t) => t.companyMatch === "EVS" || t.companyMatch === "Both");

  const parts: string[] = [
    `<b>KSA EV Tenders - ${escapeHtml(dateStr)}</b>\n${tenders.length} new match${tenders.length === 1 ? "" : "es"} found`,
  ];

  if (climatech.length > 0) {
    parts.push(`\n<b>Climatech Charger (${climatech.length})</b>`);
    climatech.forEach((t, idx) => parts.push("\n" + formatTender(t, idx + 1)));
  }
  if (evs.length > 0) {
    parts.push(`\n<b>EVS (${evs.length})</b>`);
    evs.forEach((t, idx) => parts.push("\n" + formatTender(t, idx + 1)));
  }

  const fullText = parts.join("\n");
  if (fullText.length <= MAX_MESSAGE_LEN) {
    return [fullText];
  }

  const messages: string[] = [];
  let current = "";
  for (const part of parts) {
    if (current.length + part.length + 1 > MAX_MESSAGE_LEN) {
      if (current) messages.push(current);
      current = part.trimStart();
    } else {
      current = current ? `${current}\n${part}` : part.trimStart();
    }
  }
  if (current) messages.push(current);
  return messages;
}

async function postTelegramMessage(
  url: string,
  payload: Record<string, unknown>,
  token: string,
  opts: TelegramOptions,
): Promise<boolean> {
  try {
    await safeFetchText(url, {
      method: "POST",
      allowedHosts: [TELEGRAM_HOST],
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
      maxAttempts: 3,
      baseDelayMs: 1000,
      maxDelayMs: 30_000,
      retryableStatuses: TELEGRAM_RETRYABLE_STATUSES,
      secretToRedact: token,
      logger: opts.logger,
      fetchImpl: opts.fetchImpl,
      sleepImpl: opts.sleepImpl,
    });
    return true;
  } catch (err) {
    if (err instanceof HttpStatusError) {
      const excerpt = redactSecret(err.bodyText.replace(/\s+/g, " ").slice(0, 300), token);
      opts.logger?.error(`Telegram API error: ${err.status} — ${excerpt}`);
      return false;
    }
    const name = err instanceof Error ? err.name : "Error";
    opts.logger?.error(`Telegram send failed with ${name}`);
    return false;
  }
}

export async function sendTelegramAlert(
  tenders: readonly TenderRow[],
  dateStr: string,
  opts: TelegramOptions = {},
): Promise<boolean> {
  const [token, cid] = resolveCredentials(opts.botToken, opts.chatId);
  if (!token || !cid) {
    opts.logger?.warning("Telegram not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing)");
    return false;
  }
  if (tenders.length === 0) {
    opts.logger?.info("No matched tenders; Telegram digest not sent");
    return false;
  }

  const url = `https://${TELEGRAM_HOST}/bot${token}/sendMessage`;
  const messages = buildMessages(tenders, dateStr);
  const sleep = opts.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let allSent = true;

  for (let i = 0; i < messages.length; i += 1) {
    const text = messages[i]!;
    const ok = await postTelegramMessage(
      url,
      {
        chat_id: cid,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      },
      token,
      opts,
    );
    if (ok) {
      opts.logger?.info(`Telegram message sent (${text.length} chars)`);
      if (i < messages.length - 1) await sleep(500);
    } else {
      allSent = false;
    }
  }
  return allSent;
}

export async function sendTelegramTestMessage(opts: TelegramOptions = {}): Promise<boolean> {
  const [token, cid] = resolveCredentials(opts.botToken, opts.chatId);
  if (!token || !cid) {
    opts.logger?.warning("Telegram not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing)");
    return false;
  }

  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)} ${now.toISOString().slice(11, 16)} UTC`;
  const text = `<b>KSA EV Tender Monitor test</b>\nTelegram is connected.\nGenerated at: ${escapeHtml(stamp)}`;
  const url = `https://${TELEGRAM_HOST}/bot${token}/sendMessage`;
  const ok = await postTelegramMessage(
    url,
    {
      chat_id: cid,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    token,
    opts,
  );
  if (ok) {
    opts.logger?.info("Telegram test message sent");
  }
  return ok;
}
