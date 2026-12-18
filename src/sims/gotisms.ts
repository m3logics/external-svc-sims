import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, Env } from "../types";
import { DAY_MS, MINUTE_MS, fmtDateTime, iso, parseIsoMs, parseYmdStartMs } from "../lib/time";
import { fieldStr } from "../lib/http";
import { requireAdminBasic, requireAdminBearer } from "../lib/auth";
import { pages } from "../views";
import { statusClass } from "../views/ui";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface KeyRow {
  vendor: string;
  key: string;
  secret: string | null;
  customer_id: string | null;
  label: string | null;
  enabled: number;
}

interface WalletRow {
  customer_id: string;
  available_minor: number;
  reserved_minor: number;
  low_balance_threshold_minor: number;
  credit_limit_minor: number | null;
}

interface SenderRow {
  customer_id: string;
  value: string;
  label: string;
  masked: number;
  allowed_networks: string | null;
}

interface RateRow {
  category: string;
  masked: number;
  label: string;
  rate_minor: number;
}

export interface BatchRow {
  id: string;
  customer_id: string;
  kind: string; // send | scheduled | campaign
  title: string | null;
  category: string;
  sender_id: string;
  message: string;
  recipients_json: string;
  status: string; // sent | failed | scheduled | pending | cancelled | rejected
  accepted: number;
  rejected: number;
  charged_minor: number;
  reserved_minor: number;
  notice: string | null;
  run_at: number | null;
  executed_at: number | null;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  batch_id: string;
  customer_id: string;
  msisdn: string;
  operator: string | null;
  sender_id: string;
  category: string;
  title: string | null;
  message: string;
  status: string; // queued | sent | delivered | rejected
  supplier_status: string | null;
  charged_minor: number;
  segments: number;
  detail: string | null;
  deliver_at: number | null;
  delivered_at: number | null;
  created_at: number;
}

interface PlanResult {
  msisdn: string;
  operator: string | null;
  status: "accepted" | "rejected";
  chargedMinor: number;
  rateMinor: number;
  segments: number;
  detail: string | null;
}

interface Plan {
  results: PlanResult[];
  accepted: number;
  rejected: number;
  totalCost: number;
  notice: string | null;
  segments: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CATEGORIES = ["transactional", "otp", "promotional"];
const MAX_RECIPIENTS = 1000;
const MAX_MESSAGE_LEN = 1000;
const SEGMENT_LEN = 160;
const DELIVER_DELAY_MS = 5000;
const CAMPAIGN_APPROVE_DELAY_MS = 12_000;
const SCHEDULE_MIN_AHEAD_MS = MINUTE_MS;
const SCHEDULE_MAX_AHEAD_MS = 90 * DAY_MS;
const RATE_LIMIT_PER_MIN = 300;

// Seeded account + wallet defaults (also used by the balance-reset admin action).
export const SEEDED_CUSTOMER_ID = "11111111-2222-4333-8444-555555555555";
export const SEEDED_WALLET_AVAILABLE_MINOR = 49920;
export const SEEDED_WALLET_LOW_BALANCE_THRESHOLD_MINOR = 10000;

const OPERATOR_PREFIXES: Record<string, string> = {
  "013": "grameenphone",
  "017": "grameenphone",
  "018": "robi",
  "016": "airtel",
  "019": "banglalink",
  "015": "teletalk",
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500;

function gsError(
  c: Context<AppEnv>,
  status: ErrorStatus,
  error: string,
  message: string,
  fields?: Record<string, string>
) {
  const body: Record<string, unknown> = { statusCode: status, error, message };
  if (fields && Object.keys(fields).length > 0) body.fields = fields;
  return c.json(body, status);
}

function validationError(c: Context<AppEnv>, fields: Record<string, string>) {
  return gsError(c, 400, "Validation failed", "Please correct the highlighted fields", fields);
}

async function parseJsonObject(c: Context<AppEnv>): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatMinor(minor: number): string {
  return `${(minor / 100).toFixed(2)} BDT`;
}

function segmentsFor(message: string): number {
  return Math.max(1, Math.ceil(message.length / SEGMENT_LEN));
}

type NormalizedMsisdn =
  | { ok: true; msisdn: string; operator: string }
  | { ok: false; error: string };

/** Accepts 01712345678, 8801712345678, +8801712345678 (spaces/dashes tolerated). */
function normalizeMsisdn(raw: string): NormalizedMsisdn {
  const cleaned = raw.trim().replace(/[\s\-()]/g, "");
  const digits = cleaned.replace(/^\+/, "");
  if (!/^\d+$/.test(digits)) return { ok: false, error: "Invalid number" };
  // Local form is 01XXXXXXXXX (11 digits); international is 8801XXXXXXXXX (13 digits).
  const local = digits.startsWith("880") && digits.length === 13 ? `0${digits.slice(3)}` : digits;
  if (!/^01[3-9]\d{8}$/.test(local)) return { ok: false, error: "Invalid number" };
  const operator = OPERATOR_PREFIXES[local.slice(0, 3)] ?? "other";
  return { ok: true, msisdn: `880${local.slice(1)}`, operator };
}

function encodeCursor(createdAt: number, id: string): string {
  const raw = `${createdAt}:${id}`;
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  try {
    const b64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const raw = atob(padded);
    const idx = raw.indexOf(":");
    if (idx <= 0) return null;
    const createdAt = Number(raw.slice(0, idx));
    const id = raw.slice(idx + 1);
    if (!Number.isSafeInteger(createdAt) || !id) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

type ReportRange =
  | { ok: true; from: string; to: string; fromMs: number; toExclusiveMs: number }
  | { ok: false; fields: Record<string, string> };

function parseReportRange(fromRaw: string | undefined, toRaw: string | undefined): ReportRange {
  const fields: Record<string, string> = {};
  const from = (fromRaw ?? "").trim();
  const to = (toRaw ?? "").trim();
  const fromMs = parseYmdStartMs(from);
  const toStart = parseYmdStartMs(to);
  if (!from) fields.from = "Date is required (YYYY-MM-DD)";
  else if (fromMs === null) fields.from = "Use YYYY-MM-DD";
  if (!to) fields.to = "Date is required (YYYY-MM-DD)";
  else if (toStart === null) fields.to = "Use YYYY-MM-DD";
  if (Object.keys(fields).length === 0 && fromMs !== null && toStart !== null) {
    if (toStart < fromMs) {
      fields.to = "to must be on or after from";
    } else {
      const toExclusiveMs = toStart + DAY_MS;
      if (toExclusiveMs - fromMs > 92 * DAY_MS) fields.to = "Date range covers at most 92 days";
      else return { ok: true, from, to, fromMs, toExclusiveMs };
    }
  }
  return { ok: false, fields };
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

async function getWallet(db: D1Database, customerId: string): Promise<WalletRow | null> {
  return db.prepare("SELECT * FROM gotisms_wallets WHERE customer_id = ?").bind(customerId).first<WalletRow>();
}

/** Public wallet JSON shape (minor amounts serialized as strings). */
function walletResponse(w: WalletRow) {
  return {
    customerId: w.customer_id,
    availableMinor: String(w.available_minor),
    reservedMinor: String(w.reserved_minor),
    totalMinor: String(w.available_minor + w.reserved_minor),
    creditLimitMinor: w.credit_limit_minor === null ? null : String(w.credit_limit_minor),
    lowBalanceThresholdMinor: String(w.low_balance_threshold_minor),
    isLow: w.available_minor <= w.low_balance_threshold_minor,
  };
}

/**
 * Balance reset (admin maintenance): restores the seeded account's wallet to the
 * seed state — 49,920 poisha available (BDT 499.20), 0 reserved. Upserts the row
 * if it was deleted. Other wallets (if any were added) are untouched.
 */
export async function resetSeededWallet(env: Env): Promise<WalletRow> {
  await env.DB.prepare(
    "INSERT INTO gotisms_wallets (customer_id, available_minor, reserved_minor, low_balance_threshold_minor, credit_limit_minor) " +
      "VALUES (?, ?, 0, ?, NULL) " +
      "ON CONFLICT(customer_id) DO UPDATE SET available_minor = excluded.available_minor, reserved_minor = 0"
  )
    .bind(SEEDED_CUSTOMER_ID, SEEDED_WALLET_AVAILABLE_MINOR, SEEDED_WALLET_LOW_BALANCE_THRESHOLD_MINOR)
    .run();
  const w = await getWallet(env.DB, SEEDED_CUSTOMER_ID);
  if (!w) throw new Error("Wallet reset failed");
  return w;
}

async function loadRates(db: D1Database): Promise<Map<string, RateRow>> {
  const rows = await db.prepare("SELECT * FROM gotisms_rates").all<RateRow>();
  const map = new Map<string, RateRow>();
  for (const r of rows.results) map.set(`${r.category}:${r.masked}`, r);
  return map;
}

/** Ensures every route this sender+category can take has a configured rate. */
function rateError(rates: Map<string, RateRow>, category: string, sender: SenderRow): string | null {
  if (sender.masked === 1) {
    if (category === "promotional") {
      if (!rates.has("promotional:1")) return "No rate configured for this sender and category";
    } else if (!rates.has(`${category}:1`) || !rates.has(`${category}:0`)) {
      return "No rate configured for this sender and category";
    }
  } else if (!rates.has(`${category}:0`)) {
    return "No rate configured for this sender and category";
  }
  return null;
}

/**
 * Mirrors GotiSMS routing/pricing:
 * - recipients normalised + de-duplicated;
 * - invalid numbers and DND (magic: numbers ending 0000) rejected pre-send;
 * - masked sender: promotional only on assigned networks (else rejected — never switched),
 *   transactional/otp fall back to non-masking on unassigned networks with a `notice` count.
 */
function planRecipients(
  rates: Map<string, RateRow>,
  sender: SenderRow,
  category: string,
  message: string,
  recipients: unknown[]
): Plan {
  const segments = segmentsFor(message);
  const allowed =
    sender.allowed_networks === null
      ? null
      : new Set(
          sender.allowed_networks
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        );
  const senderIsMasked = sender.masked === 1;
  const seen = new Set<string>();
  const results: PlanResult[] = [];
  let fallback = 0;

  const reject = (msisdn: string, operator: string | null, detail: string) => {
    results.push({
      msisdn,
      operator,
      status: "rejected",
      chargedMinor: 0,
      rateMinor: 0,
      segments,
      detail,
    });
  };

  for (const raw of recipients) {
    const rawStr = fieldStr(raw).trim();
    const norm = normalizeMsisdn(rawStr);
    const dedupeKey = norm.ok ? norm.msisdn : `invalid:${rawStr}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (!norm.ok) {
      reject(rawStr, null, norm.error);
      continue;
    }
    const operator = norm.operator;
    if (norm.msisdn.endsWith("0000")) {
      reject(norm.msisdn, operator, "Number is on the DND list");
      continue;
    }

    let useMaskedRate = false;
    if (senderIsMasked) {
      const onNetwork = allowed === null || allowed.has(operator);
      if (category === "promotional") {
        if (!onNetwork) {
          reject(norm.msisdn, operator, "Masking is not available for this network");
          continue;
        }
        useMaskedRate = true;
      } else if (onNetwork) {
        useMaskedRate = true;
      } else {
        useMaskedRate = false;
        fallback++;
      }
    }

    const rate = rates.get(`${category}:${useMaskedRate ? 1 : 0}`);
    if (!rate) throw new Error(`Rate missing for ${category}:${useMaskedRate ? 1 : 0}`);
    const cost = rate.rate_minor * segments;
    results.push({
      msisdn: norm.msisdn,
      operator,
      status: "accepted",
      chargedMinor: cost,
      rateMinor: rate.rate_minor,
      segments,
      detail: null,
    });
  }

  const accepted = results.filter((r) => r.status === "accepted").length;
  const rejected = results.length - accepted;
  const totalCost = results.reduce((sum, r) => sum + r.chargedMinor, 0);
  const notice =
    fallback > 0
      ? `${fallback} recipient${fallback === 1 ? "" : "s"} sent as non-masking because masking is unavailable on their network`
      : null;
  return { results, accepted, rejected, totalCost, notice, segments };
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

interface ValidatedSend {
  sender: SenderRow;
  senderId: string;
  title: string | null;
  recipients: string[];
  message: string;
  category: string;
  scheduledAtIso?: string;
  runAt?: number;
}

type ValidateResult = { ok: true; data: ValidatedSend } | { ok: false; response: Response };

async function validateSendRequest(
  c: Context<AppEnv>,
  customerId: string,
  body: Record<string, unknown>,
  opts: { campaign?: boolean; schedule?: boolean }
): Promise<ValidateResult> {
  const fields: Record<string, string> = {};

  const rawRecipients = body.recipients;
  let recipients: string[] = [];
  if (!Array.isArray(rawRecipients) || rawRecipients.length === 0) {
    fields.recipients = "Add at least one recipient";
  } else if (rawRecipients.length > MAX_RECIPIENTS) {
    fields.recipients = `At most ${MAX_RECIPIENTS} recipients are allowed`;
  } else if (!rawRecipients.every((r) => typeof r === "string")) {
    fields.recipients = "Recipients must be strings";
  } else {
    recipients = rawRecipients as string[];
  }

  const message = typeof body.message === "string" ? body.message : "";
  if (!message) fields.message = "Message is required";
  else if (message.length > MAX_MESSAGE_LEN) {
    fields.message = `Message must be at most ${MAX_MESSAGE_LEN} characters`;
  }

  let title: string | null = null;
  if (body.title !== undefined && body.title !== null) {
    if (typeof body.title !== "string") fields.title = "Title must be a string";
    else title = body.title;
  }

  const senderId = typeof body.senderId === "string" ? body.senderId.trim() : "";
  let sender: SenderRow | null = null;
  if (!senderId) {
    fields.senderId = "Choose a sender ID";
  } else {
    sender = await c.env.DB.prepare(
      "SELECT * FROM gotisms_senders WHERE customer_id = ? AND value = ?"
    )
      .bind(customerId, senderId)
      .first<SenderRow>();
    if (!sender) fields.senderId = "Choose a sender ID";
  }

  let category = "promotional";
  if (!opts.campaign) {
    category = typeof body.category === "string" ? body.category.trim() : "";
    if (!CATEGORIES.includes(category)) {
      fields.category = "Category must be transactional, otp, or promotional";
    }
  }

  let scheduledAtIso: string | undefined;
  let runAt: number | undefined;
  if (opts.schedule) {
    const raw = typeof body.scheduledAt === "string" ? body.scheduledAt.trim() : "";
    if (!raw) {
      fields.scheduledAt = "Scheduled time must be an ISO instant at least 1 minute ahead";
    } else {
      const ms = parseIsoMs(raw);
      const now = Date.now();
      if (ms === null) {
        fields.scheduledAt = "Scheduled time must be an ISO instant at least 1 minute ahead";
      } else if (ms < now + SCHEDULE_MIN_AHEAD_MS) {
        fields.scheduledAt = "Scheduled time must be at least 1 minute in the future";
      } else if (ms > now + SCHEDULE_MAX_AHEAD_MS) {
        fields.scheduledAt = "Scheduled time must be at most 90 days ahead";
      } else {
        runAt = ms;
        scheduledAtIso = new Date(ms).toISOString();
      }
    }
  }

  if (Object.keys(fields).length > 0 || !sender) {
    return { ok: false, response: validationError(c, fields) };
  }

  return {
    ok: true,
    data: { sender, senderId, title, recipients, message, category, scheduledAtIso, runAt },
  };
}

// ---------------------------------------------------------------------------
// Message row creation (shared by send / scheduled execution / campaign)
// ---------------------------------------------------------------------------

interface MessageCtx {
  batchId: string;
  customerId: string;
  senderId: string;
  category: string;
  title: string | null;
  message: string;
}

function buildMessageStatements(
  db: D1Database,
  ctx: MessageCtx,
  results: PlanResult[],
  now: number,
  mode: "send" | "queued"
): D1PreparedStatement[] {
  return results.map((r) => {
    const accepted = r.status === "accepted";
    const status = accepted ? (mode === "send" ? "sent" : "queued") : "rejected";
    const supplierStatus = accepted && mode === "send" ? "SUCCESS" : null;
    // Magic: accepted recipients ending 9999 never get a delivery receipt (stay "sent").
    const deliverAt = accepted && mode === "send" && !r.msisdn.endsWith("9999") ? now + DELIVER_DELAY_MS : null;
    return db
      .prepare(
        "INSERT INTO gotisms_messages (id, batch_id, customer_id, msisdn, operator, sender_id, category, title, message, status, supplier_status, charged_minor, segments, detail, deliver_at, delivered_at, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)"
      )
      .bind(
        crypto.randomUUID(),
        ctx.batchId,
        ctx.customerId,
        r.msisdn,
        r.operator,
        ctx.senderId,
        ctx.category,
        ctx.title,
        ctx.message,
        status,
        supplierStatus,
        r.chargedMinor,
        r.segments,
        r.detail,
        deliverAt,
        now
      );
  });
}

function mapResultsForApi(results: PlanResult[]) {
  return results.map((r) => ({
    msisdn: r.msisdn,
    operator: r.operator,
    status: r.status,
    supplierStatus: r.status === "accepted" ? "SUCCESS" : null,
    chargedMinor: String(r.chargedMinor),
    detail: r.detail,
  }));
}

// ---------------------------------------------------------------------------
// DLR progression + scheduled sends + campaign approval (lazy + cron)
// ---------------------------------------------------------------------------

/**
 * Flips due `sent` messages to `delivered` and releases their reserved funds.
 * Called lazily by read endpoints (so polling sees DLRs promptly) and by cron.
 */
export async function progressDlrs(db: D1Database, now: number): Promise<void> {
  const due = await db
    .prepare(
      "SELECT id, batch_id, customer_id, charged_minor FROM gotisms_messages " +
        "WHERE status = 'sent' AND deliver_at IS NOT NULL AND deliver_at <= ? ORDER BY deliver_at ASC LIMIT 200"
    )
    .bind(now)
    .all<{ id: string; batch_id: string; customer_id: string; charged_minor: number }>();
  if (due.results.length === 0) return;

  const stmts: D1PreparedStatement[] = [];
  const batchTotals = new Map<string, number>();
  const walletTotals = new Map<string, number>();

  for (const m of due.results) {
    stmts.push(
      db
        .prepare("UPDATE gotisms_messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'sent'")
        .bind(now, m.id)
    );
    batchTotals.set(m.batch_id, (batchTotals.get(m.batch_id) ?? 0) + m.charged_minor);
    walletTotals.set(m.customer_id, (walletTotals.get(m.customer_id) ?? 0) + m.charged_minor);
  }
  for (const [batchId, amount] of batchTotals) {
    stmts.push(
      db
        .prepare("UPDATE gotisms_batches SET reserved_minor = MAX(0, reserved_minor - ?), updated_at = ? WHERE id = ?")
        .bind(amount, now, batchId)
    );
  }
  for (const [customerId, amount] of walletTotals) {
    stmts.push(
      db
        .prepare("UPDATE gotisms_wallets SET reserved_minor = MAX(0, reserved_minor - ?) WHERE customer_id = ?")
        .bind(amount, customerId)
    );
  }
  await db.batch(stmts);
}

async function executeScheduledBatch(env: Env, batch: BatchRow, now: number): Promise<void> {
  const fail = async (notice: string) => {
    await env.DB.prepare(
      "UPDATE gotisms_batches SET status = 'failed', notice = ?, executed_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'"
    )
      .bind(notice, now, now, batch.id)
      .run();
  };

  const sender = await env.DB.prepare(
    "SELECT * FROM gotisms_senders WHERE customer_id = ? AND value = ?"
  )
    .bind(batch.customer_id, batch.sender_id)
    .first<SenderRow>();
  if (!sender) return fail("Sender ID no longer exists");

  const rates = await loadRates(env.DB);
  const re = rateError(rates, batch.category, sender);
  if (re) return fail(re);

  let recipients: unknown[];
  try {
    const parsed = JSON.parse(batch.recipients_json);
    recipients = Array.isArray(parsed) ? parsed : [];
  } catch {
    return fail("Stored recipients were invalid");
  }

  const plan = planRecipients(rates, sender, batch.category, batch.message, recipients);
  const wallet = await getWallet(env.DB, batch.customer_id);
  if (!wallet || wallet.available_minor < plan.totalCost) {
    return fail(
      `Insufficient balance at scheduled time: need ${plan.totalCost} poisha, have ${wallet?.available_minor ?? 0} available`
    );
  }

  const stmts: D1PreparedStatement[] = [
    ...buildMessageStatements(
      env.DB,
      {
        batchId: batch.id,
        customerId: batch.customer_id,
        senderId: batch.sender_id,
        category: batch.category,
        title: batch.title,
        message: batch.message,
      },
      plan.results,
      now,
      "send"
    ),
    env.DB.prepare(
      "UPDATE gotisms_batches SET status = 'sent', accepted = ?, rejected = ?, charged_minor = ?, reserved_minor = ?, " +
        "notice = ?, executed_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'"
    ).bind(plan.accepted, plan.rejected, plan.totalCost, plan.totalCost, plan.notice, now, now, batch.id),
    env.DB.prepare(
      "UPDATE gotisms_wallets SET available_minor = available_minor - ?, reserved_minor = reserved_minor + ? WHERE customer_id = ?"
    ).bind(plan.totalCost, plan.totalCost, batch.customer_id),
  ];
  await env.DB.batch(stmts);
}

async function processDueScheduled(env: Env, now: number): Promise<void> {
  const due = await env.DB.prepare(
    "SELECT * FROM gotisms_batches WHERE kind = 'scheduled' AND status = 'scheduled' AND run_at IS NOT NULL AND run_at <= ? " +
      "ORDER BY run_at ASC LIMIT 20"
  )
    .bind(now)
    .all<BatchRow>();
  for (const batch of due.results) {
    await executeScheduledBatch(env, batch, now);
  }
}

async function processPendingCampaigns(env: Env, now: number): Promise<void> {
  const due = await env.DB.prepare(
    "SELECT * FROM gotisms_batches WHERE kind = 'campaign' AND status = 'pending' AND run_at IS NOT NULL AND run_at <= ? " +
      "ORDER BY run_at ASC LIMIT 20"
  )
    .bind(now)
    .all<BatchRow>();

  for (const batch of due.results) {
    // Magic: campaign messages containing "REJECTME" are rejected by the "operator" on approval (full refund).
    if (/rejectme/i.test(batch.message)) {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE gotisms_batches SET status = 'rejected', reserved_minor = 0, notice = ?, updated_at = ? WHERE id = ? AND status = 'pending'"
        ).bind("Campaign rejected by operator (magic REJECTME)", now, batch.id),
        env.DB.prepare("DELETE FROM gotisms_messages WHERE batch_id = ? AND status = 'queued'").bind(batch.id),
        env.DB.prepare(
          "UPDATE gotisms_wallets SET available_minor = available_minor + ?, reserved_minor = MAX(0, reserved_minor - ?) WHERE customer_id = ?"
        ).bind(batch.reserved_minor, batch.reserved_minor, batch.customer_id),
      ]);
      continue;
    }

    const queued = await env.DB.prepare(
      "SELECT id, msisdn FROM gotisms_messages WHERE batch_id = ? AND status = 'queued'"
    )
      .bind(batch.id)
      .all<{ id: string; msisdn: string }>();

    const stmts: D1PreparedStatement[] = queued.results.map((m) => {
      const deliverAt = m.msisdn.endsWith("9999") ? null : now + DELIVER_DELAY_MS;
      return env.DB.prepare(
        "UPDATE gotisms_messages SET status = 'sent', supplier_status = 'SUCCESS', deliver_at = ? WHERE id = ? AND status = 'queued'"
      ).bind(deliverAt, m.id);
    });
    stmts.push(
      env.DB.prepare(
        "UPDATE gotisms_batches SET status = 'sent', charged_minor = reserved_minor, executed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'"
      ).bind(now, now, batch.id)
    );
    await env.DB.batch(stmts);
  }
}

/** Cron entrypoint for all GotiSMS background work. Idempotent and safe to call often. */
export async function runGotismsJobs(env: Env, now: number): Promise<void> {
  await processDueScheduled(env, now);
  await processPendingCampaigns(env, now);
  await progressDlrs(env.DB, now);
  // Idempotency responses kept for 7 days.
  await env.DB.prepare("DELETE FROM gotisms_idempotency WHERE created_at < ?").bind(now - 7 * DAY_MS).run();
}

// ---------------------------------------------------------------------------
// Rate limiting (best-effort per isolate, documented) + API key auth
// ---------------------------------------------------------------------------

interface RateBucket {
  start: number;
  count: number;
}
const rateBuckets = new Map<string, RateBucket>();

function takeRateLimit(ip: string, now: number): { allowed: boolean; remaining: number; resetSec: number } {
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets) {
      if (now - v.start >= MINUTE_MS) rateBuckets.delete(k);
    }
  }
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start >= MINUTE_MS) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count++;
  const resetSec = Math.max(1, Math.ceil((bucket.start + MINUTE_MS - now) / 1000));
  const allowed = bucket.count <= RATE_LIMIT_PER_MIN;
  return { allowed, remaining: Math.max(0, RATE_LIMIT_PER_MIN - bucket.count), resetSec };
}

// ---------------------------------------------------------------------------
// Sub-app
// ---------------------------------------------------------------------------

export const gotisms = new Hono<AppEnv>({ strict: false });

gotisms.get("/", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.html(
    pages.simInfo({
      title: "GotiSMS Simulator",
      tagline:
        "Mock cloud staging for GotiSMS: SMS send, campaign approval flow, scheduled sends, wallet ledger, pricing, " +
        "reports, rate limits and delayed delivery receipts. Mirrors https://api.gotisms.com.",
      baseUrl: `${origin}/gotisms`,
      docsUrl: "https://gotisms.com/docs/sms-api",
      endpoints: [
        { method: "POST", path: "/api/messages/send", note: "Immediate send. Supports Idempotency-Key. category=promotional is refused (409) — use campaign-requests." },
        { method: "POST", path: "/api/messages/campaign-requests", note: "Submit a promotional campaign for operator approval (funds held; pending status)." },
        { method: "GET", path: "/api/messages/campaign-requests", note: "List your campaign requests with their status." },
        { method: "DELETE", path: "/api/messages/campaign-requests/:id", note: "Cancel a pending campaign request and refund the hold." },
        { method: "POST", path: "/api/messages/scheduled", note: "Schedule an immediate-send body for later (scheduledAt ISO, 1 minute to 90 days ahead)." },
        { method: "GET", path: "/api/messages/scheduled", note: "List scheduled sends with current status." },
        { method: "DELETE", path: "/api/messages/scheduled/:id", note: "Cancel a scheduled send that has not run yet." },
        { method: "GET", path: "/api/wallet", note: "Available/reserved/total balances in poisha (strings)." },
        { method: "GET", path: "/api/pricing", note: "Price list per segment by category and masking." },
        { method: "POST", path: "/api/pricing/preview", note: "Price a message (optionally for a list of msisdns) using the same calculation as send." },
        { method: "GET", path: "/api/sender-ids/usable", note: "Sender IDs your account may use right now." },
        { method: "GET", path: "/api/reports/campaigns", note: "One row per send with delivered/failed/pending counts (from/to YYYY-MM-DD, optional category)." },
        { method: "GET", path: "/api/reports/campaigns/:batchId/failures", note: "Numbers a send did not reach, with operator reasons." },
        { method: "GET", path: "/api/reports/transactional", note: "Every non-promotional message, newest first (from/to, limit, cursor; range ≤ 92 days)." },
      ],
      notes: [
        "Auth: Authorization: Bearer gs_live_sim_ess_0001 (fake seeded key — see the admin dashboard). Missing/invalid key returns 401.",
        "Money is integer poisha serialized as strings (\"40\" = 0.40 BDT). totalMinor = availableMinor + reservedMinor. Send responses report chargedMinor and reservedMinor equal to the accepted cost; reserved is released as messages get their delivery receipt.",
        "Accepted messages start as sent (supplierStatus SUCCESS, results[].status accepted) and flip sent -> delivered about 5 seconds later via DLR progression (lazy on reads + cron). Recipients ending 9999 never receive a receipt and stay sent; recipients ending 0000 are rejected pre-send as DND (charged 0).",
        "Recipients are normalised (017... / 88017... / +88017...) and de-duplicated. Costs are per 160-character segment: rate x ceil(length / 160). Messages up to 1000 characters, up to 1000 recipients per request.",
        "Idempotency-Key on POST /api/messages/send returns the stored original response without re-sending or re-charging.",
        "Promotional sends must use POST /api/messages/campaign-requests (category promotional on /api/messages/send returns 409). The estimate is held from your balance at submission; campaigns auto-approve after ~12 seconds (cron). A campaign message containing REJECTME is rejected by the operator on approval with a full refund. Cancelling a pending campaign via DELETE refunds the hold.",
        "Scheduled sends: scheduledAt must be an ISO instant at least 1 minute ahead and at most 90 days ahead. Nothing is charged at schedule time — the balance is checked when it runs, and an insufficient balance fails the batch.",
        "Masked senders: GOTITEST reaches grameenphone and robi; ACMETRADE reaches grameenphone, robi, airtel and banglalink. Transactional/otp from a masked sender to an unreachable operator falls back to non-masking at the non-masking rate and the response notice says how many recipients switched. Promotional messages never switch — unreachable recipients are rejected.",
        "Rate limit: 300 requests per minute per IP (best-effort per isolate). Every response carries X-RateLimit-Limit, X-RateLimit-Remaining and X-RateLimit-Reset (seconds until reset); over the limit returns 429.",
        "Human inbox: GET /gotisms/__inbox (HTTP Basic, password = ADMIN_TOKEN). CI OTP fetch: GET /gotisms/__api/messages?to=01712345678 with Authorization: Bearer <ADMIN_TOKEN>.",
        "Balance reset: POST /gotisms/__api/wallet/reset with Authorization: Bearer <ADMIN_TOKEN> restores the seeded account's wallet to 49,920 poisha available / 0 reserved (returns {reset:true, ...wallet}). The /__admin dashboard has a Reset GotiSMS balance button for the same action.",
        "Response envelopes not specified by the public docs are sim contracts documented here: campaign list {campaigns:[...]}, scheduled list {scheduled:[...]}, reports {from,to,campaigns:[...]}, transactional {messages:[...],nextCursor}, failures {batchId,failures:[...]}.",
        "This simulator never calls api.gotisms.com; all state lives in local D1.",
      ],
      links: [
        { label: "Read SMS inbox", href: "/gotisms/__inbox" },
        { label: "Admin dashboard", href: "/__admin" },
        { label: "Home", href: "/" },
      ],
    })
  );
});

// Rate limit + bearer API key auth for all /api/* routes.
gotisms.use("/api/*", async (c, next) => {
  const now = Date.now();
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const rl = takeRateLimit(ip, now);
  c.header("X-RateLimit-Limit", String(RATE_LIMIT_PER_MIN));
  c.header("X-RateLimit-Remaining", String(rl.remaining));
  c.header("X-RateLimit-Reset", String(rl.resetSec));
  if (!rl.allowed) {
    return gsError(c, 429, "Too many requests", "Wait for X-RateLimit-Reset seconds, then retry.");
  }

  const header = c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header);
  const token = m ? m[1].trim() : "";
  if (!token) return gsError(c, 401, "Unauthorized", "Invalid API key");

  const key = await c.env.DB.prepare(
    "SELECT * FROM api_keys WHERE vendor = 'gotisms' AND key = ? AND enabled = 1"
  )
    .bind(token)
    .first<KeyRow>();
  if (!key || !key.customer_id) return gsError(c, 401, "Unauthorized", "Invalid API key");

  c.set("customerId", key.customer_id);
  await next();
});

// ---------------------------------------------------------------------------
// POST /api/messages/send
// ---------------------------------------------------------------------------

gotisms.post("/api/messages/send", async (c) => {
  const customerId = c.get("customerId");
  const body = await parseJsonObject(c);
  if (!body) return validationError(c, {});

  const idemKey = (c.req.header("idempotency-key") ?? "").trim();
  if (idemKey) {
    const cached = await c.env.DB.prepare(
      "SELECT response_json FROM gotisms_idempotency WHERE customer_id = ? AND idem_key = ?"
    )
      .bind(customerId, idemKey)
      .first<{ response_json: string }>();
    if (cached) {
      return c.newResponse(cached.response_json, 200, {
        "Content-Type": "application/json; charset=UTF-8",
        "Idempotent-Replayed": "true",
      });
    }
  }

  const v = await validateSendRequest(c, customerId, body, {});
  if (!v.ok) return v.response;
  const data = v.data;

  if (data.category === "promotional") {
    return gsError(c, 409, "Refused", "Promotional messages must be submitted via /api/messages/campaign-requests");
  }

  const rates = await loadRates(c.env.DB);
  const re = rateError(rates, data.category, data.sender);
  if (re) return gsError(c, 409, "Refused", re);

  const plan = planRecipients(rates, data.sender, data.category, data.message, data.recipients);
  const wallet = await getWallet(c.env.DB, customerId);
  if (!wallet) return gsError(c, 500, "Internal server error", "Wallet not found for this account");
  if (wallet.available_minor < plan.totalCost) {
    return gsError(
      c,
      409,
      "Refused",
      `Insufficient balance: need ${plan.totalCost} poisha, have ${wallet.available_minor} available`
    );
  }

  const now = Date.now();
  const batchId = crypto.randomUUID();
  const response = {
    batchId,
    title: data.title,
    accepted: plan.accepted,
    rejected: plan.rejected,
    chargedMinor: String(plan.totalCost),
    reservedMinor: String(plan.totalCost),
    results: mapResultsForApi(plan.results),
    notice: plan.notice,
  };

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "INSERT INTO gotisms_batches (id, customer_id, kind, title, category, sender_id, message, recipients_json, status, " +
        "accepted, rejected, charged_minor, reserved_minor, notice, run_at, executed_at, created_at, updated_at) " +
        "VALUES (?, ?, 'send', ?, ?, ?, ?, ?, 'sent', ?, ?, ?, ?, ?, NULL, ?, ?, ?)"
    ).bind(
      batchId,
      customerId,
      data.title,
      data.category,
      data.senderId,
      data.message,
      JSON.stringify(data.recipients),
      plan.accepted,
      plan.rejected,
      plan.totalCost,
      plan.totalCost,
      plan.notice,
      now,
      now,
      now
    ),
    ...buildMessageStatements(
      c.env.DB,
      {
        batchId,
        customerId,
        senderId: data.senderId,
        category: data.category,
        title: data.title,
        message: data.message,
      },
      plan.results,
      now,
      "send"
    ),
    c.env.DB.prepare(
      "UPDATE gotisms_wallets SET available_minor = available_minor - ?, reserved_minor = reserved_minor + ? WHERE customer_id = ?"
    ).bind(plan.totalCost, plan.totalCost, customerId),
  ];
  if (idemKey) {
    stmts.push(
      c.env.DB.prepare(
        "INSERT OR REPLACE INTO gotisms_idempotency (customer_id, idem_key, response_json, created_at) VALUES (?, ?, ?, ?)"
      ).bind(customerId, idemKey, JSON.stringify(response), now)
    );
  }
  await c.env.DB.batch(stmts);
  return c.json(response, 200);
});

// ---------------------------------------------------------------------------
// Campaign requests
// ---------------------------------------------------------------------------

gotisms.post("/api/messages/campaign-requests", async (c) => {
  const customerId = c.get("customerId");
  const body = await parseJsonObject(c);
  if (!body) return validationError(c, {});

  const v = await validateSendRequest(c, customerId, body, { campaign: true });
  if (!v.ok) return v.response;
  const data = v.data;

  const rates = await loadRates(c.env.DB);
  const re = rateError(rates, "promotional", data.sender);
  if (re) return gsError(c, 409, "Refused", re);

  const plan = planRecipients(rates, data.sender, "promotional", data.message, data.recipients);
  const wallet = await getWallet(c.env.DB, customerId);
  if (!wallet) return gsError(c, 500, "Internal server error", "Wallet not found for this account");
  if (wallet.available_minor < plan.totalCost) {
    return gsError(
      c,
      409,
      "Refused",
      `Insufficient balance: need ${plan.totalCost} poisha, have ${wallet.available_minor} available`
    );
  }

  const now = Date.now();
  const batchId = crypto.randomUUID();
  const runAt = now + CAMPAIGN_APPROVE_DELAY_MS;

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "INSERT INTO gotisms_batches (id, customer_id, kind, title, category, sender_id, message, recipients_json, status, " +
        "accepted, rejected, charged_minor, reserved_minor, notice, run_at, executed_at, created_at, updated_at) " +
        "VALUES (?, ?, 'campaign', ?, 'promotional', ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, NULL, ?, ?)"
    ).bind(
      batchId,
      customerId,
      data.title,
      data.senderId,
      data.message,
      JSON.stringify(data.recipients),
      plan.accepted,
      plan.rejected,
      plan.totalCost,
      plan.notice,
      runAt,
      now,
      now
    ),
    ...buildMessageStatements(
      c.env.DB,
      {
        batchId,
        customerId,
        senderId: data.senderId,
        category: "promotional",
        title: data.title,
        message: data.message,
      },
      plan.results,
      now,
      "queued"
    ),
    c.env.DB.prepare(
      "UPDATE gotisms_wallets SET available_minor = available_minor - ?, reserved_minor = reserved_minor + ? WHERE customer_id = ?"
    ).bind(plan.totalCost, plan.totalCost, customerId),
  ];
  await c.env.DB.batch(stmts);

  return c.json(
    {
      batchId,
      id: batchId,
      title: data.title,
      status: "pending",
      accepted: plan.accepted,
      rejected: plan.rejected,
      chargedMinor: "0",
      reservedMinor: String(plan.totalCost),
      results: mapResultsForApi(plan.results),
      notice: plan.notice,
      createdAt: iso(now),
    },
    200
  );
});

gotisms.get("/api/messages/campaign-requests", async (c) => {
  const customerId = c.get("customerId");
  const rows = await c.env.DB.prepare(
    "SELECT * FROM gotisms_batches WHERE customer_id = ? AND kind = 'campaign' ORDER BY created_at DESC LIMIT 100"
  )
    .bind(customerId)
    .all<BatchRow>();
  const campaigns = rows.results.map((b) => {
    let recipients: unknown = [];
    try {
      recipients = JSON.parse(b.recipients_json);
    } catch {
      /* ignore */
    }
    return {
      id: b.id,
      batchId: b.id,
      title: b.title,
      category: "promotional",
      senderId: b.sender_id,
      message: b.message,
      recipients,
      status: b.status,
      accepted: b.accepted,
      rejected: b.rejected,
      chargedMinor: String(b.charged_minor),
      reservedMinor: String(b.reserved_minor),
      notice: b.notice,
      createdAt: iso(b.created_at),
      executedAt: iso(b.executed_at),
    };
  });
  return c.json({ campaigns }, 200);
});

gotisms.delete("/api/messages/campaign-requests/:id", async (c) => {
  const customerId = c.get("customerId");
  const id = c.req.param("id");
  const batch = await c.env.DB.prepare(
    "SELECT * FROM gotisms_batches WHERE id = ? AND customer_id = ? AND kind = 'campaign'"
  )
    .bind(id, customerId)
    .first<BatchRow>();
  if (!batch) return gsError(c, 404, "Not found", "No such campaign request");
  if (batch.status !== "pending") {
    return gsError(
      c,
      409,
      "Refused",
      `Only pending campaign requests can be cancelled (current status: ${batch.status})`
    );
  }
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE gotisms_batches SET status = 'cancelled', reserved_minor = 0, updated_at = ? WHERE id = ? AND status = 'pending'"
    ).bind(now, id),
    c.env.DB.prepare("DELETE FROM gotisms_messages WHERE batch_id = ? AND status = 'queued'").bind(id),
    c.env.DB.prepare(
      "UPDATE gotisms_wallets SET available_minor = available_minor + ?, reserved_minor = MAX(0, reserved_minor - ?) WHERE customer_id = ?"
    ).bind(batch.reserved_minor, batch.reserved_minor, customerId),
  ]);
  return c.json({ id, status: "cancelled" }, 200);
});

// ---------------------------------------------------------------------------
// Scheduled sends
// ---------------------------------------------------------------------------

gotisms.post("/api/messages/scheduled", async (c) => {
  const customerId = c.get("customerId");
  const body = await parseJsonObject(c);
  if (!body) return validationError(c, {});

  const v = await validateSendRequest(c, customerId, body, { schedule: true });
  if (!v.ok) return v.response;
  const data = v.data;

  const rates = await loadRates(c.env.DB);
  const re = rateError(rates, data.category, data.sender);
  if (re) return gsError(c, 409, "Refused", re);

  const now = Date.now();
  const batchId = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO gotisms_batches (id, customer_id, kind, title, category, sender_id, message, recipients_json, status, " +
      "accepted, rejected, charged_minor, reserved_minor, notice, run_at, executed_at, created_at, updated_at) " +
      "VALUES (?, ?, 'scheduled', ?, ?, ?, ?, ?, 'scheduled', 0, 0, 0, 0, NULL, ?, NULL, ?, ?)"
  )
    .bind(
      batchId,
      customerId,
      data.title,
      data.category,
      data.senderId,
      data.message,
      JSON.stringify(data.recipients),
      data.runAt ?? null,
      now,
      now
    )
    .run();

  return c.json(
    {
      id: batchId,
      batchId,
      title: data.title,
      status: "scheduled",
      scheduledAt: data.scheduledAtIso,
      createdAt: iso(now),
    },
    200
  );
});

gotisms.get("/api/messages/scheduled", async (c) => {
  const customerId = c.get("customerId");
  const rows = await c.env.DB.prepare(
    "SELECT * FROM gotisms_batches WHERE customer_id = ? AND kind = 'scheduled' ORDER BY created_at DESC LIMIT 100"
  )
    .bind(customerId)
    .all<BatchRow>();
  const scheduled = rows.results.map((b) => {
    let recipients: unknown = [];
    try {
      recipients = JSON.parse(b.recipients_json);
    } catch {
      /* ignore */
    }
    return {
      id: b.id,
      batchId: b.id,
      title: b.title,
      status: b.status,
      category: b.category,
      senderId: b.sender_id,
      message: b.message,
      recipients,
      scheduledAt: iso(b.run_at),
      createdAt: iso(b.created_at),
      executedAt: iso(b.executed_at),
      accepted: b.accepted,
      rejected: b.rejected,
      chargedMinor: String(b.charged_minor),
      reservedMinor: String(b.reserved_minor),
      notice: b.notice,
    };
  });
  return c.json({ scheduled }, 200);
});

gotisms.delete("/api/messages/scheduled/:id", async (c) => {
  const customerId = c.get("customerId");
  const id = c.req.param("id");
  const batch = await c.env.DB.prepare(
    "SELECT * FROM gotisms_batches WHERE id = ? AND customer_id = ? AND kind = 'scheduled'"
  )
    .bind(id, customerId)
    .first<BatchRow>();
  if (!batch) return gsError(c, 404, "Not found", "No such scheduled send");
  if (batch.status !== "scheduled") {
    return gsError(
      c,
      409,
      "Refused",
      `Only scheduled sends that have not run can be cancelled (current status: ${batch.status})`
    );
  }
  await c.env.DB.prepare(
    "UPDATE gotisms_batches SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'scheduled'"
  )
    .bind(Date.now(), id)
    .run();
  return c.json({ id, status: "cancelled" }, 200);
});

// ---------------------------------------------------------------------------
// Wallet, pricing, sender IDs
// ---------------------------------------------------------------------------

gotisms.get("/api/wallet", async (c) => {
  const customerId = c.get("customerId");
  await progressDlrs(c.env.DB, Date.now());
  const w = await getWallet(c.env.DB, customerId);
  if (!w) return gsError(c, 500, "Internal server error", "Wallet not found for this account");
  return c.json(walletResponse(w), 200);
});

gotisms.get("/api/pricing", async (c) => {
  const rows = await c.env.DB.prepare("SELECT * FROM gotisms_rates ORDER BY id ASC").all<RateRow>();
  return c.json(
    {
      rates: rows.results.map((r) => ({
        category: r.category,
        masked: r.masked === 1,
        label: r.label,
        rateMinor: String(r.rate_minor),
      })),
    },
    200
  );
});

gotisms.post("/api/pricing/preview", async (c) => {
  const customerId = c.get("customerId");
  const body = await parseJsonObject(c);
  if (!body) return validationError(c, {});

  const fields: Record<string, string> = {};
  const message = typeof body.message === "string" ? body.message : "";
  if (!message) fields.message = "Message is required";
  else if (message.length > MAX_MESSAGE_LEN) {
    fields.message = `Message must be at most ${MAX_MESSAGE_LEN} characters`;
  }

  const category = typeof body.category === "string" ? body.category.trim() : "";
  if (!CATEGORIES.includes(category)) {
    fields.category = "Category must be transactional, otp, or promotional";
  }

  const senderId = typeof body.senderId === "string" ? body.senderId.trim() : "";
  let sender: SenderRow | null = null;
  if (!senderId) {
    fields.senderId = "Choose a sender ID";
  } else {
    sender = await c.env.DB.prepare(
      "SELECT * FROM gotisms_senders WHERE customer_id = ? AND value = ?"
    )
      .bind(customerId, senderId)
      .first<SenderRow>();
    if (!sender) fields.senderId = "Choose a sender ID";
  }

  let msisdns: string[] | undefined;
  if (body.msisdns !== undefined && body.msisdns !== null) {
    if (!Array.isArray(body.msisdns)) {
      fields.msisdns = "msisdns must be an array of phone numbers";
    } else if (!body.msisdns.every((m) => typeof m === "string")) {
      fields.msisdns = "msisdns must be strings";
    } else if (body.msisdns.length > MAX_RECIPIENTS) {
      fields.msisdns = `At most ${MAX_RECIPIENTS} numbers are allowed`;
    } else {
      msisdns = body.msisdns as string[];
    }
  }

  if (Object.keys(fields).length > 0 || !sender) return validationError(c, fields);

  const rates = await loadRates(c.env.DB);
  const re = rateError(rates, category, sender);
  if (re) return gsError(c, 409, "Refused", re);

  const segments = segmentsFor(message);
  const masked = sender.masked === 1;

  if (msisdns !== undefined) {
    const plan = planRecipients(rates, sender, category, message, msisdns);
    return c.json(
      {
        segments,
        category,
        senderId,
        masked,
        results: plan.results.map((r) => ({
          msisdn: r.msisdn,
          operator: r.operator,
          status: r.status,
          rateMinor: String(r.rateMinor),
          chargedMinor: String(r.chargedMinor),
          detail: r.detail,
        })),
        accepted: plan.accepted,
        rejected: plan.rejected,
        totalMinor: String(plan.totalCost),
        notice: plan.notice,
      },
      200
    );
  }

  // No msisdns supplied: quote the primary rate for this sender+category.
  const useMaskedRate = masked;
  const rate = rates.get(`${category}:${useMaskedRate ? 1 : 0}`);
  return c.json(
    {
      segments,
      category,
      senderId,
      masked,
      rateMinor: String(rate?.rate_minor ?? 0),
      results: [],
      accepted: 0,
      rejected: 0,
      totalMinor: "0",
      notice: null,
    },
    200
  );
});

gotisms.get("/api/sender-ids/usable", async (c) => {
  const customerId = c.get("customerId");
  const rows = await c.env.DB.prepare(
    "SELECT * FROM gotisms_senders WHERE customer_id = ? ORDER BY rowid ASC"
  )
    .bind(customerId)
    .all<SenderRow>();
  return c.json(
    {
      values: rows.results.map((r) => ({
        value: r.value,
        label: r.label,
        masked: r.masked === 1,
      })),
    },
    200
  );
});

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

gotisms.get("/api/reports/campaigns", async (c) => {
  const customerId = c.get("customerId");
  await progressDlrs(c.env.DB, Date.now());

  const range = parseReportRange(c.req.query("from"), c.req.query("to"));
  if (!range.ok) return validationError(c, range.fields);

  const category = (c.req.query("category") ?? "").trim();
  if (category && !CATEGORIES.includes(category)) {
    return validationError(c, { category: "Category must be transactional, otp, or promotional" });
  }

  const batchSql =
    "SELECT * FROM gotisms_batches WHERE customer_id = ? AND kind IN ('send','scheduled','campaign') " +
    "AND status IN ('sent','failed') AND created_at >= ? AND created_at < ?" +
    (category ? " AND category = ?" : "") +
    " ORDER BY created_at DESC, id DESC LIMIT 200";
  const batchStmt = category
    ? c.env.DB.prepare(batchSql).bind(customerId, range.fromMs, range.toExclusiveMs, category)
    : c.env.DB.prepare(batchSql).bind(customerId, range.fromMs, range.toExclusiveMs);
  const batches = await batchStmt.all<BatchRow>();

  const counts = await c.env.DB.prepare(
    "SELECT batch_id, status, COUNT(*) AS n FROM gotisms_messages WHERE customer_id = ? AND created_at >= ? AND created_at < ? GROUP BY batch_id, status"
  )
    .bind(customerId, range.fromMs, range.toExclusiveMs)
    .all<{ batch_id: string; status: string; n: number }>();

  const countsByBatch = new Map<string, { delivered: number; failed: number; pending: number }>();
  for (const row of counts.results) {
    const entry = countsByBatch.get(row.batch_id) ?? { delivered: 0, failed: 0, pending: 0 };
    if (row.status === "delivered") entry.delivered += row.n;
    else if (row.status === "rejected") entry.failed += row.n;
    else if (row.status === "sent" || row.status === "queued") entry.pending += row.n;
    countsByBatch.set(row.batch_id, entry);
  }

  return c.json(
    {
      from: range.from,
      to: range.to,
      campaigns: batches.results.map((b) => {
        const cts = countsByBatch.get(b.id) ?? { delivered: 0, failed: 0, pending: 0 };
        return {
          batchId: b.id,
          title: b.title,
          category: b.category,
          senderId: b.sender_id,
          status: b.status,
          delivered: cts.delivered,
          failed: cts.failed,
          pending: cts.pending,
          accepted: b.accepted,
          rejected: b.rejected,
          chargedMinor: String(b.charged_minor),
          createdAt: iso(b.created_at),
          executedAt: iso(b.executed_at),
          notice: b.notice,
        };
      }),
    },
    200
  );
});

gotisms.get("/api/reports/campaigns/:batchId/failures", async (c) => {
  const customerId = c.get("customerId");
  const batchId = c.req.param("batchId");
  const batch = await c.env.DB.prepare(
    "SELECT id FROM gotisms_batches WHERE id = ? AND customer_id = ?"
  )
    .bind(batchId, customerId)
    .first<{ id: string }>();
  if (!batch) return gsError(c, 404, "Not found", "No such campaign");

  const rows = await c.env.DB.prepare(
    "SELECT msisdn, operator, detail FROM gotisms_messages WHERE batch_id = ? AND customer_id = ? AND status = 'rejected' ORDER BY rowid ASC"
  )
    .bind(batchId, customerId)
    .all<{ msisdn: string; operator: string | null; detail: string | null }>();

  return c.json(
    {
      batchId,
      failures: rows.results.map((r) => ({
        msisdn: r.msisdn,
        operator: r.operator,
        detail: r.detail,
      })),
    },
    200
  );
});

gotisms.get("/api/reports/transactional", async (c) => {
  const customerId = c.get("customerId");
  await progressDlrs(c.env.DB, Date.now());

  const range = parseReportRange(c.req.query("from"), c.req.query("to"));
  if (!range.ok) return validationError(c, range.fields);

  const fields: Record<string, string> = {};
  const limitRaw = c.req.query("limit");
  let limit = 50;
  if (limitRaw !== undefined && limitRaw !== "") {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 200) {
      fields.limit = "Limit must be an integer between 1 and 200";
    } else {
      limit = Number(limitRaw);
    }
  }

  const cursorRaw = c.req.query("cursor");
  let cursor: { createdAt: number; id: string } | null = null;
  if (cursorRaw !== undefined && cursorRaw !== "") {
    cursor = decodeCursor(cursorRaw);
    if (!cursor) fields.cursor = "Invalid cursor";
  }
  if (Object.keys(fields).length > 0) return validationError(c, fields);

  const baseSelect =
    "SELECT m.*, b.title AS batch_title FROM gotisms_messages m LEFT JOIN gotisms_batches b ON b.id = m.batch_id " +
    "WHERE m.customer_id = ? AND m.category != 'promotional' AND m.created_at >= ? AND m.created_at < ?";
  const cursorClause = cursor ? " AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))" : "";
  const sql =
    baseSelect +
    cursorClause +
    " ORDER BY m.created_at DESC, m.id DESC LIMIT ?";

  const stmt = cursor
    ? c.env.DB.prepare(sql).bind(
        customerId,
        range.fromMs,
        range.toExclusiveMs,
        cursor.createdAt,
        cursor.createdAt,
        cursor.id,
        limit + 1
      )
    : c.env.DB.prepare(sql).bind(customerId, range.fromMs, range.toExclusiveMs, limit + 1);

  const rows = await stmt.all<MessageRow & { batch_title: string | null }>();
  const hasMore = rows.results.length > limit;
  const page = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;

  return c.json(
    {
      messages: page.map((m) => ({
        id: m.id,
        batchId: m.batch_id,
        msisdn: m.msisdn,
        operator: m.operator,
        status: m.status,
        category: m.category,
        senderId: m.sender_id,
        title: m.batch_title ?? m.title,
        message: m.message,
        chargedMinor: String(m.charged_minor),
        segments: m.segments,
        supplierStatus: m.supplier_status,
        detail: m.detail,
        createdAt: iso(m.created_at),
        deliveredAt: iso(m.delivered_at),
      })),
      nextCursor,
    },
    200
  );
});

// Catch-all for unknown authed API routes: JSON 404 matching the error envelope.
gotisms.all("/api/*", (c) => {
  return gsError(c, 404, "Not found", "No such endpoint");
});

// ---------------------------------------------------------------------------
// Admin surfaces: human inbox (Basic auth) + CI message fetch (Bearer auth)
// ---------------------------------------------------------------------------

// Admin maintenance: reset the seeded account's wallet balance to seed state.
gotisms.post("/__api/wallet/reset", async (c) => {
  const denied = await requireAdminBearer(c);
  if (denied) return denied;
  const w = await resetSeededWallet(c.env);
  return c.json({ reset: true, ...walletResponse(w) }, 200);
});

gotisms.get("/__inbox", async (c) => {
  const denied = await requireAdminBasic(c);
  if (denied) return denied;

  await progressDlrs(c.env.DB, Date.now());
  const filterTo = (c.req.query("to") ?? "").trim();
  const limit = 100;

  let rows: MessageRow[] = [];
  if (filterTo) {
    const norm = normalizeMsisdn(filterTo);
    if (norm.ok) {
      const res = await c.env.DB.prepare(
        "SELECT * FROM gotisms_messages WHERE status != 'queued' AND msisdn = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
      )
        .bind(norm.msisdn, limit)
        .all<MessageRow>();
      rows = res.results;
    }
  } else {
    const res = await c.env.DB.prepare(
      "SELECT * FROM gotisms_messages WHERE status != 'queued' ORDER BY created_at DESC, rowid DESC LIMIT ?"
    )
      .bind(limit)
      .all<MessageRow>();
    rows = res.results;
  }

  const wallet = await c.env.DB.prepare("SELECT * FROM gotisms_wallets ORDER BY rowid ASC LIMIT 1").first<WalletRow>();

  return c.html(
    pages.gotismsInbox({
      origin: new URL(c.req.url).origin,
      filterTo,
      wallet: wallet
        ? {
            available: formatMinor(wallet.available_minor),
            reserved: formatMinor(wallet.reserved_minor),
            isLow: wallet.available_minor <= wallet.low_balance_threshold_minor,
          }
        : { available: "—", reserved: "—", isLow: false },
      messages: rows.map((m) => ({
        id: m.id,
        batch_id: m.batch_id,
        msisdn: m.msisdn,
        operator: m.operator,
        sender_id: m.sender_id,
        category: m.category,
        title: m.title,
        message: m.message,
        status: m.status,
        status_class: statusClass(m.status),
        created_at: fmtDateTime(m.created_at),
        delivered_at: m.delivered_at ? fmtDateTime(m.delivered_at) : null,
      })),
    })
  );
});

gotisms.get("/__api/messages", async (c) => {
  const denied = await requireAdminBearer(c);
  if (denied) return denied;

  await progressDlrs(c.env.DB, Date.now());

  const fields: Record<string, string> = {};
  const toRaw = (c.req.query("to") ?? "").trim();
  let msisdnFilter: string | null = null;
  if (toRaw) {
    const norm = normalizeMsisdn(toRaw);
    if (!norm.ok) fields.to = "Use a valid BD number, e.g. 01712345678 or 8801712345678";
    else msisdnFilter = norm.msisdn;
  }

  let limit = 20;
  const limitRaw = c.req.query("limit");
  if (limitRaw !== undefined && limitRaw !== "") {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 100) {
      fields.limit = "Limit must be an integer between 1 and 100";
    } else {
      limit = Number(limitRaw);
    }
  }
  if (Object.keys(fields).length > 0) return validationError(c, fields);

  const stmt = msisdnFilter
    ? c.env.DB.prepare(
        "SELECT * FROM gotisms_messages WHERE status != 'queued' AND msisdn = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
      ).bind(msisdnFilter, limit)
    : c.env.DB.prepare(
        "SELECT * FROM gotisms_messages WHERE status != 'queued' ORDER BY created_at DESC, rowid DESC LIMIT ?"
      ).bind(limit);
  const rows = await stmt.all<MessageRow>();

  return c.json(
    {
      messages: rows.results.map((m) => ({
        id: m.id,
        batchId: m.batch_id,
        msisdn: m.msisdn,
        operator: m.operator,
        status: m.status,
        category: m.category,
        senderId: m.sender_id,
        title: m.title,
        message: m.message,
        chargedMinor: String(m.charged_minor),
        detail: m.detail,
        createdAt: iso(m.created_at),
        deliveredAt: iso(m.delivered_at),
      })),
    },
    200
  );
});
