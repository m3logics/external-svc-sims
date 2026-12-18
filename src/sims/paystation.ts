import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv, Env } from "../types";
import { randomHex, randomTrxId, timingSafeEqualString } from "../lib/crypto";
import { fmtDate, fmtDateTime } from "../lib/time";
import { fieldStr, readPayload, safeWaitUntil } from "../lib/http";
import { pages } from "../views";
import { statusClass } from "../views/ui";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PaystationKeyRow {
  vendor: string;
  key: string;
  secret: string | null;
  customer_id: string | null;
  label: string | null;
  enabled: number;
}

export interface TxnRow {
  id: string;
  invoice_number: string;
  merchant_id: string;
  payment_amount: number;
  currency: string;
  pay_with_charge: number;
  reference: string | null;
  cust_name: string;
  cust_phone: string;
  cust_email: string;
  cust_address: string | null;
  callback_url: string;
  checkout_items: string | null;
  opt_a: string | null;
  opt_b: string | null;
  opt_c: string | null;
  emi: number;
  checkout_token: string;
  status: string; // processing | success | failed | refund
  channel: string | null; // quick | card | mfs
  failure_reason: string | null;
  trx_id: string | null;
  payment_method: string | null; // canonical id: bkash | nagad | rocket | upay | mastercard | visa
  payer_mobile_no: string | null;
  created_at: number;
  updated_at: number;
  paid_at: number | null;
}

export interface IpnDeliveryRow {
  id: string;
  transaction_id: string;
  url: string;
  payload: string;
  attempts: number;
  max_attempts: number;
  status: string; // pending | retrying | delivered | failed
  next_attempt_at: number | null;
  last_http_status: number | null;
  last_response: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
}

// ---------------------------------------------------------------------------
// Constants & formatting helpers
// ---------------------------------------------------------------------------

const METHODS = [
  { id: "bkash", label: "bKash" },
  { id: "nagad", label: "Nagad" },
  { id: "rocket", label: "Rocket" },
  { id: "upay", label: "Upay" },
  { id: "mastercard", label: "Mastercard" },
  { id: "visa", label: "Visa" },
  { id: "amex", label: "American Express" },
  { id: "diners", label: "Diners Club" },
  { id: "jcb", label: "JCB" },
  { id: "discover", label: "Discover" },
  { id: "maestro", label: "Maestro" },
  { id: "unionpay", label: "UnionPay" },
] as const;

type MethodId = (typeof METHODS)[number]["id"];
type CardNetwork = "mastercard" | "visa" | "amex" | "diners" | "jcb" | "discover" | "maestro" | "unionpay";

const METHOD_IDS = new Set<string>(METHODS.map((m) => m.id));
const MFS_METHOD_IDS = new Set<string>(["bkash", "nagad", "rocket", "upay"]);
const IPN_MAX_ATTEMPTS = 3;
const IPN_FETCH_TIMEOUT_MS = 5000;

// Simulator authentication secrets (documented on the checkout page + info notes).
const SIM_OTP = "123456";
const MFS_DEMO_PIN = "1234";

// ---------------------------------------------------------------------------
// Test cards (from PayStation's documented test-card list)
// ---------------------------------------------------------------------------

interface TestCard {
  number: string; // digits only
  display: string; // documented grouping
  network: CardNetwork;
  networkLabel: string;
  threeDs: boolean; // 3-D Secure OTP step required in the sim
  cvv: string; // expected test CVV ("123" or "1234" for Amex)
  expiry: string; // suggested expiry shown on the checkout page
}

function card(
  number: string,
  display: string,
  network: CardNetwork,
  networkLabel: string,
  threeDs: boolean,
  cvv = "123"
): TestCard {
  return { number, display, network, networkLabel, threeDs, cvv, expiry: "12/30" };
}

const TEST_CARDS: TestCard[] = [
  // Mastercard
  card("5123450000000008", "5123 4500 0000 0008", "mastercard", "Mastercard", true),
  card("2223000000000007", "2223 0000 0000 0007", "mastercard", "Mastercard", true),
  card("5111111111111118", "5111 1111 1111 1118", "mastercard", "Mastercard", true),
  card("2223000000000023", "2223 0000 0000 0023", "mastercard", "Mastercard", true),
  // Visa
  card("4508750015741019", "4508 7500 1574 1019", "visa", "Visa", true),
  card("4012000033330026", "4012 0000 3333 0026", "visa", "Visa", true),
  // American Express (4-digit CVV)
  card("371881634498004", "3718 816344 98004", "amex", "American Express", true, "1234"),
  card("371881127160004", "3718 811271 60004", "amex", "American Express", true, "1234"),
  card("371881245560002", "3718 812455 60002", "amex", "American Express", true, "1234"),
  card("371881911767006", "3718 819117 67006", "amex", "American Express", true, "1234"),
  // Diners Club
  card("30123400000000", "3012 3400 0000 00", "diners", "Diners Club", true),
  card("36259600000012", "3625 9600 0000 12", "diners", "Diners Club", true),
  // JCB
  card("3528000000000007", "3528 0000 0000 0007", "jcb", "JCB", true),
  card("3528111100000001", "3528 1111 0000 0001", "jcb", "JCB", true),
  // Discover
  card("6011003179988686", "6011 0031 7998 8686", "discover", "Discover", true),
  card("6011963280099774", "6011 9632 8009 9774", "discover", "Discover", true),
  // Maestro
  card("5000000000000000005", "5000 0000 0000 0000 005", "maestro", "Maestro", true),
  card("5666555544443333", "5666 5555 4444 3333", "maestro", "Maestro", true),
  // UnionPay — 3-D Secure enrolled
  card("6201089999995464", "6201 0899 9999 5464", "unionpay", "UnionPay", true),
  card("6201089999991455", "6201 0899 9999 1455", "unionpay", "UnionPay", true),
  card("6201089999994020", "6201 0899 9999 4020", "unionpay", "UnionPay", true),
  card("6201089999999300", "6201 0899 9999 9300", "unionpay", "UnionPay", true),
  card("6201089999994749", "6201 0899 9999 4749", "unionpay", "UnionPay", true),
  // UnionPay — NOT 3-D Secure enrolled (captured without OTP step)
  card("6214239999999611", "6214 2399 9999 9611", "unionpay", "UnionPay", false),
  card("6214239999999546", "6214 2399 9999 9546", "unionpay", "UnionPay", false),
];

const CARD_NETWORK_ORDER: CardNetwork[] = [
  "mastercard",
  "visa",
  "amex",
  "diners",
  "jcb",
  "discover",
  "maestro",
  "unionpay",
];

/** Grouped test cards for the checkout page's test-data panel. */
const TEST_CARD_GROUPS = CARD_NETWORK_ORDER.map((network) => {
  const cards = TEST_CARDS.filter((c) => c.network === network);
  return {
    networkLabel: cards[0]?.networkLabel ?? network,
    cards: cards.map((c) => ({
      number: c.number,
      display: c.display,
      threeDs: c.threeDs,
      cvv: c.cvv,
      expiry: c.expiry,
    })),
  };
}).filter((g) => g.cards.length > 0);

/** Display name for a canonical method id ("bKash", "Nagad", ...). */
export function displayMethod(id: string | null | undefined): string | null {
  if (!id) return null;
  return METHODS.find((m) => m.id === id)?.label ?? id;
}

/** v1 returns capitalized statuses ("Success"), v2 returns lowercase ("success"). */
function capStatus(status: string): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/** Masks a phone as in the v2 example: 01811361428 -> 018******* */
function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (!digits) return "";
  return `${digits.slice(0, 3)}*******`;
}

/**
 * True for loopback/private/local hostnames. Used to stop the simulator from
 * POSTing IPN payloads to internal addresses when addressed from the public
 * internet (limited SSRF hardening). Local dev requests may target localhost.
 */
function isLocalOrPrivateHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  // Any IPv6 literal is treated as non-public for this simulator's purposes.
  if (h.includes(":")) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function psJson(c: Context<AppEnv>, body: Record<string, unknown>, status: 200 | 400 | 404 | 500 = 200) {
  return c.json(body, status);
}

/** PayStation business errors: HTTP 200 with status_code in the body. */
function psFail(c: Context<AppEnv>, statusCode: string, message: string) {
  return psJson(c, { status_code: statusCode, status: "failed", message });
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

export async function getTxn(db: D1Database, id: string): Promise<TxnRow | null> {
  return db.prepare("SELECT * FROM paystation_transactions WHERE id = ?").bind(id).first<TxnRow>();
}

async function lookupMerchant(db: D1Database, merchantId: string): Promise<PaystationKeyRow | null> {
  return db
    .prepare("SELECT * FROM api_keys WHERE vendor = 'paystation' AND key = ? AND enabled = 1")
    .bind(merchantId)
    .first<PaystationKeyRow>();
}

// ---------------------------------------------------------------------------
// Merchant IPN delivery (JSON POST, no signature, retries on non-2xx, replayable)
// ---------------------------------------------------------------------------

export function buildIpnPayload(txn: TxnRow): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    invoice_number: txn.invoice_number,
    trx_status: "Success",
    trx_id: txn.trx_id ?? "",
    trx_amount: txn.payment_amount,
    order_date_time: fmtDateTime(txn.paid_at ?? txn.updated_at),
    payment_method: displayMethod(txn.payment_method) ?? "",
  };
  if (txn.reference) payload.reference = txn.reference;
  return payload;
}

export async function createIpnDelivery(env: Env, txn: TxnRow): Promise<string> {
  const now = Date.now();
  const id = crypto.randomUUID();
  const payload = JSON.stringify(buildIpnPayload(txn));
  await env.DB.prepare(
    "INSERT INTO ipn_deliveries (id, transaction_id, url, payload, attempts, max_attempts, status, next_attempt_at, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, 0, ?, 'pending', ?, ?, ?)"
  )
    .bind(id, txn.id, txn.callback_url, payload, IPN_MAX_ATTEMPTS, now, now, now)
    .run();
  return id;
}

/**
 * Attempts one IPN delivery. Safe to call from waitUntil right after queueing and
 * from the cron job: an atomic conditional UPDATE on `attempts` ensures only one
 * caller performs a given attempt.
 */
export async function attemptIpnDelivery(env: Env, deliveryId: string): Promise<void> {
  const row = await env.DB.prepare("SELECT * FROM ipn_deliveries WHERE id = ?")
    .bind(deliveryId)
    .first<IpnDeliveryRow>();
  if (!row) return;
  if (row.status !== "pending" && row.status !== "retrying") return;
  if (row.attempts >= row.max_attempts) return;

  const now = Date.now();
  const attemptNo = row.attempts + 1;

  const claim = await env.DB.prepare(
    "UPDATE ipn_deliveries SET attempts = ?, status = 'retrying', next_attempt_at = ?, updated_at = ? " +
      "WHERE id = ? AND attempts = ? AND status IN ('pending','retrying') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)"
  )
    .bind(attemptNo, now + IPN_FETCH_TIMEOUT_MS + 30_000, now, deliveryId, row.attempts, now)
    .run();
  if ((claim.meta.changes ?? 0) === 0) return; // another caller claimed this attempt

  let httpStatus: number | null = null;
  let responseText: string | null = null;
  let errorText: string | null = null;

  try {
    const res = await fetch(row.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "ext-svc-sims-paystation-ipn/1.0",
      },
      body: row.payload,
      redirect: "manual",
      signal: AbortSignal.timeout(IPN_FETCH_TIMEOUT_MS),
    });
    httpStatus = res.status;
    const text = await res.text();
    responseText = text ? text.slice(0, 500) : null;
    if (res.status < 200 || res.status >= 300) {
      errorText = `Non-2xx response (HTTP ${res.status})`;
    }
  } catch (e) {
    const err = e as { name?: string; message?: string };
    errorText =
      err?.name === "TimeoutError" || err?.name === "AbortError"
        ? `Timed out after ${IPN_FETCH_TIMEOUT_MS}ms`
        : `Request failed: ${err?.message ?? String(e)}`;
  }

  const doneAt = Date.now();

  if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
    await env.DB.prepare(
      "UPDATE ipn_deliveries SET status = 'delivered', next_attempt_at = NULL, last_http_status = ?, last_response = ?, " +
        "last_error = NULL, delivered_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(httpStatus, responseText, doneAt, doneAt, deliveryId)
      .run();
    return;
  }

  if (attemptNo >= row.max_attempts) {
    await env.DB.prepare(
      "UPDATE ipn_deliveries SET status = 'failed', next_attempt_at = NULL, last_http_status = ?, last_response = ?, " +
        "last_error = ?, updated_at = ? WHERE id = ?"
    )
      .bind(httpStatus, responseText, errorText, doneAt, deliveryId)
      .run();
    return;
  }

  // 30s, 60s backoff between attempts (cron runs every minute).
  const nextAt = doneAt + 30_000 * attemptNo;
  await env.DB.prepare(
    "UPDATE ipn_deliveries SET status = 'retrying', next_attempt_at = ?, last_http_status = ?, last_response = ?, " +
      "last_error = ?, updated_at = ? WHERE id = ?"
  )
    .bind(nextAt, httpStatus, responseText, errorText, doneAt, deliveryId)
    .run();
}

/** Queues a fresh IPN delivery for a successful transaction (used by Replay buttons). */
export async function queueIpnReplay(env: Env, txn: TxnRow): Promise<string | null> {
  if (txn.status !== "success" || !txn.trx_id) return null;
  return createIpnDelivery(env, txn);
}

/** Cron: retry due IPN deliveries. */
export async function runIpnRetries(env: Env, now: number): Promise<void> {
  const due = await env.DB.prepare(
    "SELECT id FROM ipn_deliveries WHERE status IN ('pending','retrying') AND next_attempt_at IS NOT NULL AND next_attempt_at <= ? " +
      "ORDER BY next_attempt_at ASC LIMIT 25"
  )
    .bind(now)
    .all<{ id: string }>();
  for (const r of due.results) {
    await attemptIpnDelivery(env, r.id);
  }
}

// ---------------------------------------------------------------------------
// Sub-app
// ---------------------------------------------------------------------------

export const paystation = new Hono<AppEnv>({ strict: false });

// GET /paystation — human-readable info page
paystation.get("/", (c) => {
  const origin = new URL(c.req.url).origin;
  return c.html(
    pages.simInfo({
      title: "PayStation BD Simulator",
      tagline:
        "Mock cloud staging for PayStation BD: Hosted Checkout, Transaction Status v1/v2 and Merchant IPN. " +
        "Mirrors https://api.paystation.com.bd and https://sandbox.paystation.com.bd.",
      baseUrl: `${origin}/paystation`,
      docsUrl: "https://paystation.com.bd/documentation",
      endpoints: [
        { method: "POST", path: "/initiate-payment", note: "Create a payment. Accepts form-encoded (curl -d) or JSON. Returns payment_url on this simulator." },
        { method: "GET", path: "/checkout/:id/:token", note: "Simulated Hosted Checkout — realistic card form (test cards + 3-D Secure OTP), mobile banking MFS form (account + PIN), simulator test-data panel, quick direct outcome controls, IPN log + Replay." },
        { method: "POST", path: "/checkout/:id/:token/pay-card", note: "Submit card details; validates documented test cards (number/expiry/CVV) and moves 3DS-enrolled cards to the OTP step." },
        { method: "POST", path: "/checkout/:id/:token/pay-card/otp", note: "3-D Secure OTP authentication (sim OTP 123456); wrong OTP fails the transaction with a reason." },
        { method: "POST", path: "/checkout/:id/:token/pay-mfs", note: "Pay with bKash/Nagad/Rocket/Upay: valid BD mobile account + demo PIN 1234 (magic 0000 = insufficient balance, 9999 = not registered)." },
        { method: "POST", path: "/checkout/:id/:token/pay", note: "Legacy quick simulator: direct outcome=success|failed + method + phone without card/MFS auth." },
        { method: "POST", path: "/transaction-status", note: "Transaction Status v1. Header merchantId + body invoice_number (form or JSON)." },
        { method: "POST", path: "/v2/transaction-status", note: "Transaction Status v2. Headers merchantId + Content-Type: application/json, body {trxId}." },
        { method: "POST", path: "{your callback_url}", note: "Merchant IPN — sent by the simulator to the callback_url you passed to initiate-payment." },
      ],
      notes: [
        "Auth mirrors production: merchantId + password in the initiate-payment body; merchantId header only for status calls (status endpoints do not take a password).",
        "status_code is a JSON string (\"200\", \"1008\", \"2001\"). Business errors return HTTP 200 with status_code in the body; malformed requests use HTTP 400.",
        "trx_status casing differs across PayStation's docs and the sim mirrors the JSON examples: v1 returns Processing/Success/Failed (capitalized), v2 returns processing/success/failed (lowercase), Merchant IPN sends Success.",
        "v1 payment_method is lowercase (bkash, nagad, visa, mastercard, amex, diners, jcb, discover, maestro, unionpay, ...); v2 and IPN use display names (bKash, Visa, American Express, ...). v2 masks payer_mobile_no as 018*******.",
        "Checkout card flow: card numbers are validated against PayStation's documented test cards; invalid/unknown numbers, expired dates and wrong CVVs show inline errors and keep the transaction processing. 3-D Secure enrolled cards require OTP 123456 (wrong OTP fails the transaction with a reason); UnionPay cards marked not enrolled capture immediately without OTP. Test card expiry is 12/30 and CVV 123 (1234 for American Express).",
        "Checkout mobile banking (MFS) flow: providers bkash/nagad/rocket/upay accept any valid BD mobile number (017..., 88017..., +88017...) with demo PIN 1234. Wrong PIN, accounts ending 0000 (insufficient balance) and accounts ending 9999 (not registered) fail the transaction with a reason; invalid account/PIN format shows an inline error and stays processing. Definitive failures set status failed with failure_reason shown on the declined checkout page.",
        "Successful card/MFS payments store the canonical method id, generate a trx_id, fire the Merchant IPN, and appear in Transaction Status v1/v2. The quick simulator form POST .../pay (outcome success|failed, method, phone) remains for direct control without card/MFS auth.",
        "Merchant IPN is a plain unauthenticated JSON POST, success-only, flat JSON, no signature header. The sim retries non-2xx responses up to 3 attempts (30s/60s backoff) — use the Replay IPN button to simulate duplicates.",
        "Magic timeout value: payment_amount=888 makes initiate-payment return HTTP 504 without creating a transaction (simulates an upstream gateway timeout).",
        "Fake merchant credentials are seeded from PayStation's public docs/sandbox examples and listed on the admin dashboard.",
        "No refund API is implemented; the simulator never calls real PayStation or any other upstream.",
      ],
      links: [
        { label: "Admin dashboard (credentials + IPN log)", href: "/__admin" },
        { label: "Home", href: "/" },
      ],
    })
  );
});

// POST /paystation/initiate-payment
paystation.post("/initiate-payment", async (c) => {
  const body = await readPayload(c);
  if (!body) return psJson(c, { status_code: "400", status: "failed", message: "Invalid request body." }, 400);

  const merchantId = fieldStr(body.merchantId).trim();
  const password = fieldStr(body.password);
  if (!merchantId || !password) return psFail(c, "2001", "Invalid Token.");

  const key = await lookupMerchant(c.env.DB, merchantId);
  if (!key || !(await timingSafeEqualString(key.secret ?? "", password))) {
    return psFail(c, "2001", "Invalid Token.");
  }

  const invoiceNumber = fieldStr(body.invoice_number).trim();
  const amountRaw = fieldStr(body.payment_amount).trim();
  const custName = fieldStr(body.cust_name).trim();
  const custPhone = fieldStr(body.cust_phone).trim();
  const custEmail = fieldStr(body.cust_email).trim();
  const callbackUrl = fieldStr(body.callback_url).trim();

  const missing: string[] = [];
  if (!invoiceNumber) missing.push("invoice_number");
  if (!amountRaw) missing.push("payment_amount");
  if (!custName) missing.push("cust_name");
  if (!custPhone) missing.push("cust_phone");
  if (!custEmail) missing.push("cust_email");
  if (!callbackUrl) missing.push("callback_url");
  if (missing.length > 0) {
    return psFail(c, "400", `Missing required field(s): ${missing.join(", ")}.`);
  }

  if (!/^\d+$/.test(amountRaw) || Number(amountRaw) <= 0 || !Number.isSafeInteger(Number(amountRaw))) {
    return psFail(c, "400", "Invalid payment_amount. Expected a positive integer.");
  }
  const paymentAmount = Number(amountRaw);

  const pwcRaw = fieldStr(body.pay_with_charge).trim();
  const pwc = pwcRaw === "" ? "0" : pwcRaw;
  if (pwc !== "0" && pwc !== "1") {
    return psFail(c, "400", "Invalid pay_with_charge. Use 1 (customer pays charge) or 0 (merchant pays charge).");
  }

  const emiRaw = fieldStr(body.emi).trim();
  const emi = emiRaw === "" ? "0" : emiRaw;
  if (emi !== "0" && emi !== "1") {
    return psFail(c, "400", "Invalid emi. Use 1 or 0.");
  }

  try {
    const u = new URL(callbackUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad protocol");
    const requestHost = new URL(c.req.url).hostname;
    if (isLocalOrPrivateHostname(u.hostname) && !isLocalOrPrivateHostname(requestHost)) {
      return psFail(
        c,
        "400",
        "Invalid callback_url. It must be publicly reachable from the simulator (localhost/private addresses are only allowed for local dev requests)."
      );
    }
  } catch {
    return psFail(c, "400", "Invalid callback_url.");
  }

  const currency = fieldStr(body.currency).trim() || "BDT";
  const reference = fieldStr(body.reference).trim() || null;
  const custAddress = fieldStr(body.cust_address).trim() || null;
  const checkoutItems = fieldStr(body.checkout_items).trim() || null;
  const optA = fieldStr(body.opt_a).trim() || null;
  const optB = fieldStr(body.opt_b).trim() || null;
  const optC = fieldStr(body.opt_c).trim() || null;

  // Magic timeout value — documented on the sim info page.
  if (paymentAmount === 888) {
    return new Response("Gateway Timeout (simulated by paystation-sim)", {
      status: 504,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const existing = await c.env.DB.prepare(
    "SELECT id FROM paystation_transactions WHERE merchant_id = ? AND invoice_number = ?"
  )
    .bind(merchantId, invoiceNumber)
    .first<{ id: string }>();
  if (existing) return psFail(c, "1008", "Duplicate invoice number.");

  const now = Date.now();
  const id = crypto.randomUUID();
  const checkoutToken = randomHex(16);
  try {
    await c.env.DB.prepare(
      "INSERT INTO paystation_transactions (id, invoice_number, merchant_id, payment_amount, currency, pay_with_charge, " +
        "reference, cust_name, cust_phone, cust_email, cust_address, callback_url, checkout_items, opt_a, opt_b, opt_c, " +
        "emi, checkout_token, status, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?)"
    )
      .bind(
        id,
        invoiceNumber,
        merchantId,
        paymentAmount,
        currency,
        Number(pwc),
        reference,
        custName,
        custPhone,
        custEmail,
        custAddress,
        callbackUrl,
        checkoutItems,
        optA,
        optB,
        optC,
        Number(emi),
        checkoutToken,
        now,
        now
      )
      .run();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/UNIQUE/i.test(msg)) return psFail(c, "1008", "Duplicate invoice number.");
    throw e;
  }

  const paymentUrl = `${new URL(c.req.url).origin}/paystation/checkout/${id}/${checkoutToken}`;
  return psJson(c, {
    status_code: "200",
    status: "success",
    message: "Payment Link Created Successfully.",
    payment_amount: String(paymentAmount),
    invoice_number: invoiceNumber,
    payment_url: paymentUrl,
  });
});

// POST /paystation/transaction-status (v1)
paystation.post("/transaction-status", async (c) => {
  const merchantId = (c.req.header("merchantId") ?? "").trim();
  if (!merchantId) return psFail(c, "2001", "Invalid Token.");

  const body = await readPayload(c);
  if (!body) return psJson(c, { status_code: "400", status: "failed", message: "Invalid request body." }, 400);
  const invoiceNumber = fieldStr(body.invoice_number).trim();
  if (!invoiceNumber) return psFail(c, "400", "Missing required field: invoice_number.");

  const key = await lookupMerchant(c.env.DB, merchantId);
  if (!key) return psFail(c, "2001", "Invalid Token.");

  const txn = await c.env.DB.prepare(
    "SELECT * FROM paystation_transactions WHERE merchant_id = ? AND invoice_number = ?"
  )
    .bind(merchantId, invoiceNumber)
    .first<TxnRow>();
  if (!txn) return psFail(c, "2001", "Transaction not found in system");

  return psJson(c, {
    status_code: "200",
    status: "success",
    message: "Transaction found",
    data: {
      invoice_number: txn.invoice_number,
      trx_status: capStatus(txn.status),
      trx_id: txn.trx_id ?? "",
      payment_amount: txn.payment_amount.toFixed(2),
      order_date_time: fmtDateTime(txn.created_at),
      payer_mobile_no: txn.payer_mobile_no ?? "",
      payment_method: txn.payment_method ?? "",
      reference: txn.reference ?? "",
      checkout_items: txn.checkout_items ?? "",
    },
  });
});

// POST /paystation/v2/transaction-status (v2)
paystation.post("/v2/transaction-status", async (c) => {
  const merchantId = (c.req.header("merchantId") ?? "").trim();
  if (!merchantId) return psFail(c, "2001", "Invalid Token.");

  const body = await readPayload(c);
  if (!body) return psJson(c, { status_code: "400", status: "failed", message: "Invalid request body." }, 400);
  const trxId = fieldStr(body.trxId).trim();
  if (!trxId) return psFail(c, "400", "Missing required field: trxId.");

  const key = await lookupMerchant(c.env.DB, merchantId);
  if (!key) return psFail(c, "2001", "Invalid Token.");

  const txn = await c.env.DB.prepare(
    "SELECT * FROM paystation_transactions WHERE merchant_id = ? AND trx_id = ?"
  )
    .bind(merchantId, trxId)
    .first<TxnRow>();
  if (!txn) return psFail(c, "2001", "Transaction not found in system");

  return psJson(c, {
    status_code: "200",
    status: "success",
    message: "Transaction found",
    data: {
      invoice_number: txn.invoice_number,
      trx_status: txn.status,
      trx_id: txn.trx_id ?? "",
      trx_amount: txn.payment_amount,
      trx_date: fmtDate(txn.paid_at ?? txn.created_at),
      request_amount: txn.payment_amount.toFixed(2),
      payment_amount: txn.payment_amount.toFixed(2),
      order_date_time: fmtDateTime(txn.created_at),
      payer_mobile_no: maskPhone(txn.payer_mobile_no ?? ""),
      payment_method: displayMethod(txn.payment_method) ?? "",
      reference: txn.reference ?? "",
    },
  });
});

// ---------------------------------------------------------------------------
// Hosted Checkout simulator (realistic card + mobile MFS flows + quick controls)
// ---------------------------------------------------------------------------

function checkoutUrl(origin: string, txn: TxnRow): string {
  return `${origin}/paystation/checkout/${txn.id}/${txn.checkout_token}`;
}

async function getCheckoutTxn(c: Context<AppEnv>): Promise<TxnRow | null> {
  const txn = await getTxn(c.env.DB, c.req.param("id") ?? "");
  const token = c.req.param("token") ?? "";
  if (!txn || !(await timingSafeEqualString(txn.checkout_token, token))) return null;
  return txn;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

type CardValidation = { ok: true; card: TestCard } | { ok: false; error: string };

/**
 * Validates card details against the documented test-card dataset.
 * Returns inline form errors (transaction stays "processing") for bad number/expiry/CVV.
 */
function validateCardInput(input: { cardNumber: string; expiry: string; cvv: string }): CardValidation {
  const digits = input.cardNumber.replace(/[\s-]/g, "");
  if (!/^\d{12,19}$/.test(digits)) return { ok: false, error: "Enter a valid card number." };

  const testCard = TEST_CARDS.find((c) => c.number === digits);
  if (!testCard) {
    if (!luhnValid(digits)) return { ok: false, error: "Invalid card number." };
    return {
      ok: false,
      error: "Unknown test card. Use one of the simulator test cards listed below.",
    };
  }

  const exp = /^(\d{2})\s*\/\s*(\d{2}|\d{4})$/.exec(input.expiry.trim());
  if (!exp) return { ok: false, error: "Enter expiry as MM/YY." };
  const month = Number(exp[1]);
  if (month < 1 || month > 12) return { ok: false, error: "Enter expiry as MM/YY." };
  const year = exp[2].length === 2 ? 2000 + Number(exp[2]) : Number(exp[2]);
  // A card is valid through the last day of its expiry month.
  const nextMonthStart = Date.UTC(year, month, 1);
  if (year < 2000 || nextMonthStart <= Date.now()) return { ok: false, error: "Card has expired." };

  const cvv = input.cvv.trim();
  const expectedLen = testCard.cvv.length;
  if (!new RegExp(`^\\d{${expectedLen}}$`).test(cvv)) {
    return { ok: false, error: `Enter the ${expectedLen}-digit CVV.` };
  }
  if (cvv !== testCard.cvv) {
    return { ok: false, error: "Incorrect CVV. Use the test CVV shown in the simulator test data." };
  }
  return { ok: true, card: testCard };
}

/** Normalizes 01712345678 / 8801712345678 / +8801712345678 to local + international forms. */
function normalizeBdMobile(raw: string): { local: string; intl: string } | null {
  const cleaned = raw.trim().replace(/[\s\-()]/g, "");
  const digits = cleaned.replace(/^\+/, "");
  if (!/^\d+$/.test(digits)) return null;
  const local = digits.startsWith("880") && digits.length === 13 ? `0${digits.slice(3)}` : digits;
  if (!/^01[3-9]\d{8}$/.test(local)) return null;
  return { local, intl: `880${local.slice(1)}` };
}

interface CompleteSuccessOpts {
  method: string;
  payerMobile: string;
  channel: "quick" | "card" | "mfs";
}

/** Atomically approves a processing transaction (generates trx_id, clears failure_reason). */
async function completeTxnSuccess(
  env: Env,
  txn: TxnRow,
  opts: CompleteSuccessOpts
): Promise<TxnRow | null> {
  const now = Date.now();
  const upd = await env.DB.prepare(
    "UPDATE paystation_transactions SET status = 'success', trx_id = ?, payment_method = ?, payer_mobile_no = ?, paid_at = ?, " +
      "updated_at = ?, channel = ?, failure_reason = NULL WHERE id = ? AND status = 'processing'"
  )
    .bind(randomTrxId(), opts.method, opts.payerMobile, now, now, opts.channel, txn.id)
    .run();
  if ((upd.meta.changes ?? 0) === 0) return null;
  return getTxn(env.DB, txn.id);
}

/** Atomically declines a processing transaction; reason is surfaced on the declined checkout page. */
async function failTxn(env: Env, txn: TxnRow, reason: string | null, channel: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE paystation_transactions SET status = 'failed', payment_method = NULL, payer_mobile_no = NULL, failure_reason = ?, " +
      "updated_at = ?, channel = ? WHERE id = ? AND status = 'processing'"
  )
    .bind(reason, Date.now(), channel, txn.id)
    .run();
}

async function queueIpnAndAttempt(c: Context<AppEnv>, fresh: TxnRow | null): Promise<void> {
  if (!fresh) return;
  const deliveryId = await createIpnDelivery(c.env, fresh);
  safeWaitUntil(c, attemptIpnDelivery(c.env, deliveryId));
}

interface CheckoutRenderOpts {
  banner?: string | null;
  error?: string | null;
  otpStep?: {
    card_number: string;
    expiry: string;
    cvv: string;
    last4: string;
    networkLabel: string;
  } | null;
  cardForm?: { card_number: string; expiry: string; card_name: string };
  mfsForm?: { method: string; account: string };
}

async function renderCheckoutPage(
  c: Context<AppEnv>,
  txn: TxnRow,
  opts: CheckoutRenderOpts = {}
): Promise<string> {
  const origin = new URL(c.req.url).origin;
  const actionBase = checkoutUrl(origin, txn);
  const deliveries = await c.env.DB.prepare(
    "SELECT * FROM ipn_deliveries WHERE transaction_id = ? ORDER BY created_at DESC, id DESC LIMIT 25"
  )
    .bind(txn.id)
    .all<IpnDeliveryRow>();

  const mfsMethods = METHODS.filter((m) => MFS_METHOD_IDS.has(m.id)).map((m) => ({ id: m.id, label: m.label }));

  return pages.paystationCheckout({
    txn: {
      id: txn.id,
      invoice_number: txn.invoice_number,
      merchant_id: txn.merchant_id,
      payment_amount: txn.payment_amount,
      currency: txn.currency,
      status: txn.status,
      trx_id: txn.trx_id,
      payment_method: displayMethod(txn.payment_method),
      payer_mobile_no: txn.payer_mobile_no,
      cust_name: txn.cust_name,
      cust_phone: txn.cust_phone,
      cust_email: txn.cust_email,
      callback_url: txn.callback_url,
      reference: txn.reference,
      order_date_time: fmtDateTime(txn.created_at),
      channel: txn.channel,
      failure_reason: txn.failure_reason,
    },
    statusClass: statusClass(txn.status),
    isProcessing: txn.status === "processing",
    methods: METHODS.map((m) => ({ id: m.id, label: m.label })),
    mfsMethods,
    actionBase,
    banner: opts.banner ?? null,
    error: opts.error ?? null,
    otpStep: opts.otpStep ?? null,
    cardForm: opts.cardForm ?? { card_number: "", expiry: "", card_name: "" },
    mfsForm: opts.mfsForm ?? { method: "bkash", account: "" },
    testCardGroups: TEST_CARD_GROUPS,
    demoPin: MFS_DEMO_PIN,
    simOtp: SIM_OTP,
    deliveries: deliveries.results.map((d) => ({
      created_at: fmtDateTime(d.created_at),
      status: d.status,
      status_class: statusClass(d.status),
      attempts: d.attempts,
      max_attempts: d.max_attempts,
      last_http_status: d.last_http_status,
      last_error: d.last_error,
      last_response: d.last_response,
    })),
  });
}

paystation.get("/checkout/:id/:token", async (c) => {
  const txn = await getCheckoutTxn(c);
  if (!txn) return c.text("Checkout session not found", 404);

  const replayed = c.req.query("replayed");
  const banner =
    replayed === "1"
      ? "IPN replay queued — see the delivery log below."
      : replayed === "0"
        ? "Nothing to replay: Merchant IPN is only sent for successful transactions."
        : null;

  return c.html(await renderCheckoutPage(c, txn, { banner }));
});

// POST /checkout/:id/:token/pay-card — realistic card payment form (test cards only)
paystation.post("/checkout/:id/:token/pay-card", async (c) => {
  const txn = await getCheckoutTxn(c);
  if (!txn) return c.text("Checkout session not found", 404);
  const origin = new URL(c.req.url).origin;
  if (txn.status !== "processing") return c.redirect(checkoutUrl(origin, txn), 303);

  const form = await c.req.parseBody();
  const cardNumber = fieldStr(form.card_number).trim();
  const expiry = fieldStr(form.expiry).trim();
  const cvv = fieldStr(form.cvv).trim();
  const cardName = fieldStr(form.card_name).trim().slice(0, 80);

  const v = validateCardInput({ cardNumber, expiry, cvv });
  if (!v.ok) {
    const html = await renderCheckoutPage(c, txn, {
      error: v.error,
      cardForm: { card_number: cardNumber, expiry, card_name: cardName },
    });
    return c.html(html, 200);
  }

  const { card: testCard } = v;

  // 3-D Secure enrolled cards require the OTP authentication step; others capture immediately.
  if (testCard.threeDs) {
    const html = await renderCheckoutPage(c, txn, {
      otpStep: {
        card_number: testCard.number,
        expiry,
        cvv,
        last4: testCard.number.slice(-4),
        networkLabel: testCard.networkLabel,
      },
      cardForm: { card_number: cardNumber, expiry, card_name: cardName },
    });
    return c.html(html, 200);
  }

  const fresh = await completeTxnSuccess(c.env, txn, {
    method: testCard.network,
    payerMobile: txn.cust_phone,
    channel: "card",
  });
  await queueIpnAndAttempt(c, fresh);
  return c.redirect(checkoutUrl(origin, txn), 303);
});

// POST /checkout/:id/:token/pay-card/otp — 3-D Secure OTP authentication
paystation.post("/checkout/:id/:token/pay-card/otp", async (c) => {
  const txn = await getCheckoutTxn(c);
  if (!txn) return c.text("Checkout session not found", 404);
  const origin = new URL(c.req.url).origin;
  if (txn.status !== "processing") return c.redirect(checkoutUrl(origin, txn), 303);

  const form = await c.req.parseBody();
  const cardNumber = fieldStr(form.card_number).trim();
  const expiry = fieldStr(form.expiry).trim();
  const cvv = fieldStr(form.cvv).trim();
  const otp = fieldStr(form.otp).trim();

  const v = validateCardInput({ cardNumber, expiry, cvv });
  if (!v.ok) {
    return c.html(await renderCheckoutPage(c, txn, { error: v.error }), 200);
  }
  if (!v.card.threeDs) {
    return c.html(
      await renderCheckoutPage(c, txn, { error: "This card does not require OTP authentication." }),
      200
    );
  }

  const otpStep = {
    card_number: v.card.number,
    expiry,
    cvv,
    last4: v.card.number.slice(-4),
    networkLabel: v.card.networkLabel,
  };

  if (!/^\d{6}$/.test(otp)) {
    return c.html(await renderCheckoutPage(c, txn, { otpStep, error: "Enter the 6-digit OTP." }), 200);
  }
  if (otp !== SIM_OTP) {
    await failTxn(c.env, txn, "3-D Secure authentication failed — incorrect OTP.", "card");
    return c.redirect(checkoutUrl(origin, txn), 303);
  }

  const fresh = await completeTxnSuccess(c.env, txn, {
    method: v.card.network,
    payerMobile: txn.cust_phone,
    channel: "card",
  });
  await queueIpnAndAttempt(c, fresh);
  return c.redirect(checkoutUrl(origin, txn), 303);
});

// POST /checkout/:id/:token/pay-mfs — mobile financial services (bKash/Nagad/Rocket/Upay)
paystation.post("/checkout/:id/:token/pay-mfs", async (c) => {
  const txn = await getCheckoutTxn(c);
  if (!txn) return c.text("Checkout session not found", 404);
  const origin = new URL(c.req.url).origin;
  if (txn.status !== "processing") return c.redirect(checkoutUrl(origin, txn), 303);

  const form = await c.req.parseBody();
  const method = fieldStr(form.method).trim();
  const accountRaw = fieldStr(form.account).trim();
  const pin = fieldStr(form.pin).trim();

  const renderError = async (error: string) =>
    c.html(await renderCheckoutPage(c, txn, { error, mfsForm: { method, account: accountRaw } }), 200);

  // Format problems are inline errors — the transaction stays "processing" for a retry.
  if (!MFS_METHOD_IDS.has(method)) return renderError("Choose a mobile banking provider.");
  const mobile = normalizeBdMobile(accountRaw);
  if (!mobile) return renderError("Enter a valid mobile number (e.g. 01712345678).");
  if (!/^\d{4}$/.test(pin)) return renderError("Enter your 4-digit PIN.");

  // Definitive authentication / account failures mark the transaction failed with a reason.
  if (pin !== MFS_DEMO_PIN) {
    await failTxn(c.env, txn, "Incorrect PIN.", "mfs");
    return c.redirect(checkoutUrl(origin, txn), 303);
  }
  if (mobile.local.endsWith("0000")) {
    await failTxn(c.env, txn, "Insufficient balance in the mobile account.", "mfs");
    return c.redirect(checkoutUrl(origin, txn), 303);
  }
  if (mobile.local.endsWith("9999")) {
    await failTxn(c.env, txn, "Mobile account is not registered.", "mfs");
    return c.redirect(checkoutUrl(origin, txn), 303);
  }

  const fresh = await completeTxnSuccess(c.env, txn, {
    method,
    payerMobile: mobile.local,
    channel: "mfs",
  });
  await queueIpnAndAttempt(c, fresh);
  return c.redirect(checkoutUrl(origin, txn), 303);
});

// POST /checkout/:id/:token/pay — legacy quick simulator (direct outcome, no auth step)
paystation.post("/checkout/:id/:token/pay", async (c) => {
  const txn = await getCheckoutTxn(c);
  if (!txn) return c.text("Checkout session not found", 404);
  const origin = new URL(c.req.url).origin;
  const actionBase = checkoutUrl(origin, txn);
  if (txn.status !== "processing") return c.redirect(actionBase, 303);

  const form = await c.req.parseBody();
  const outcome = fieldStr(form.outcome);
  const method = fieldStr(form.method);
  if ((outcome !== "success" && outcome !== "failed") || !METHOD_IDS.has(method)) {
    return c.text("Invalid checkout action", 400);
  }
  const phone = fieldStr(form.phone).trim() || txn.cust_phone;

  if (outcome === "success") {
    const fresh = await completeTxnSuccess(c.env, txn, {
      method,
      payerMobile: phone,
      channel: "quick",
    });
    await queueIpnAndAttempt(c, fresh);
  } else {
    await failTxn(c.env, txn, null, "quick");
  }
  return c.redirect(actionBase, 303);
});

paystation.post("/checkout/:id/:token/replay-ipn", async (c) => {
  const txn = await getCheckoutTxn(c);
  if (!txn) return c.text("Checkout session not found", 404);
  const origin = new URL(c.req.url).origin;
  const actionBase = checkoutUrl(origin, txn);
  const deliveryId = await queueIpnReplay(c.env, txn);
  if (!deliveryId) return c.redirect(`${actionBase}?replayed=0`, 303);
  safeWaitUntil(c, attemptIpnDelivery(c.env, deliveryId));
  return c.redirect(`${actionBase}?replayed=1`, 303);
});
