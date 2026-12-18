#!/usr/bin/env node
// End-to-end smoke test for ext-svc-sims against a running LOCAL dev server.
//
// Terminal 1:
//   npm run db:local:init && npm run db:local:seed
//   npm run dev
// Terminal 2:
//   npm run smoke
//
// Env:
//   SMOKE_BASE   default http://127.0.0.1:8787
//   ADMIN_TOKEN  default dev-admin-token (must match .dev.vars)
//   SMOKE_CRON   "1" to wait ~13s and test cron-driven campaign approve/reject via /__scheduled.
//                Default: on for localhost targets, off otherwise.
//
// The script starts its own throwaway IPN receiver on a random localhost port and
// uses unique invoice numbers / recipients per run, so it is safe to re-run locally.

import assert from "node:assert/strict";
import http from "node:http";

const BASE = (process.env.SMOKE_BASE ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "dev-admin-token";
const IS_LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/.test(BASE);
const TEST_CRON = process.env.SMOKE_CRON !== undefined ? process.env.SMOKE_CRON === "1" : IS_LOCAL;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = Date.now();
const rand8 = () => String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
const rand4 = () => String(Math.floor(Math.random() * 1e4)).padStart(4, "0");
const today = () => new Date().toISOString().slice(0, 10);
const norm = (localPhone) => `880${localPhone.slice(1)}`;
const basic = "Basic " + Buffer.from(`admin:${ADMIN_TOKEN}`).toString("base64");
const adminBearer = { Authorization: `Bearer ${ADMIN_TOKEN}` };

// ---------------------------------------------------------------------------
// Throwaway local IPN receiver
// ---------------------------------------------------------------------------
const received = [];
const receiver = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    received.push({ path: req.url, body });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"status":"success"}');
  });
});
await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
const ipnPort = receiver.address().port;
const ipnUrl = `http://127.0.0.1:${ipnPort}/ipn`;

function ipnsFor(invoiceNumber) {
  return received
    .filter((entry) => entry.path === "/ipn")
    .map((entry) => {
      try {
        return JSON.parse(entry.body);
      } catch {
        return null;
      }
    })
    .filter((payload) => payload && payload.invoice_number === invoiceNumber);
}

// ---------------------------------------------------------------------------
// Tiny fetch helper
// ---------------------------------------------------------------------------
async function call(method, path, { headers = {}, json, form, body } = {}) {
  const h = { ...headers };
  let payload;
  if (json !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(json);
  } else if (form !== undefined) {
    h["Content-Type"] = "application/x-www-form-urlencoded";
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    payload = body;
  }
  const url = path.startsWith("http") ? path : BASE + path;
  const res = await fetch(url, { method, headers: h, body: payload, redirect: "follow" });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* HTML or plain text */
  }
  return { status: res.status, headers: res.headers, text, json: parsed };
}

let currentSection = "";
function section(name) {
  currentSection = name;
  console.log(`\n[${name}]`);
}

try {
  console.log(`smoke target: ${BASE} (cron test: ${TEST_CRON ? "on" : "off"})`);
  await call("GET", "/");

  // =========================================================================
  // PayStation BD simulator
  // =========================================================================
  section("paystation");

  const psMerchant = { merchantId: "204-16537301811", password: "gamepass" };
  const invA = `SMOKE-${stamp}-A`;
  const baseTxnForm = {
    ...psMerchant,
    currency: "BDT",
    payment_amount: "100",
    pay_with_charge: "0",
    reference: "smoke-ref",
    cust_name: "Smoke User",
    cust_phone: "01700000000",
    cust_email: "smoke@example.com",
    callback_url: ipnUrl,
    checkout_items: "smoke-items",
  };

  // initiate-payment happy path (form-encoded like PayStation's curl examples)
  let r = await call("POST", "/paystation/initiate-payment", {
    form: { ...baseTxnForm, invoice_number: invA },
  });
  assert.equal(r.status, 200, `initiate-payment HTTP ${r.status}: ${r.text}`);
  assert.equal(r.json?.status_code, "200", `initiate-payment body: ${r.text}`);
  assert.equal(r.json.status, "success");
  assert.equal(r.json.payment_amount, "100");
  assert.equal(r.json.invoice_number, invA);
  assert.match(r.json.payment_url, /\/paystation\/checkout\/[0-9a-f-]{36}\/[0-9a-f]{32}$/);
  const checkoutUrl = r.json.payment_url;
  console.log("  ok  initiate-payment + payment_url");

  // duplicate invoice -> 1008
  r = await call("POST", "/paystation/initiate-payment", {
    form: { ...baseTxnForm, invoice_number: invA },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.status_code, "1008");
  assert.equal(r.json.status, "failed");
  console.log("  ok  duplicate invoice -> status_code 1008");

  // wrong password -> 2001 (business error over HTTP 200)
  r = await call("POST", "/paystation/initiate-payment", {
    form: { ...baseTxnForm, invoice_number: `${invA}-bad`, password: "wrong" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.status_code, "2001");
  console.log("  ok  bad credentials -> status_code 2001");

  // magic timeout value -> HTTP 504
  r = await call("POST", "/paystation/initiate-payment", {
    form: { ...baseTxnForm, invoice_number: `${invA}-888`, payment_amount: "888" },
  });
  assert.equal(r.status, 504);
  console.log("  ok  magic payment_amount=888 -> HTTP 504 timeout");

  // invalid callback_url scheme -> 400 body
  r = await call("POST", "/paystation/initiate-payment", {
    form: { ...baseTxnForm, invoice_number: `${invA}-url`, callback_url: "ftp://example.com/ipn" },
  });
  assert.equal(r.json.status_code, "400");
  console.log("  ok  invalid callback_url rejected");

  // v1 before payment -> Processing
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invA },
  });
  assert.equal(r.json.status_code, "200", r.text);
  assert.equal(r.json.data.trx_status, "Processing");
  assert.equal(r.json.data.trx_id, "");
  assert.equal(r.json.data.payment_amount, "100.00");
  assert.match(r.json.data.order_date_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  console.log("  ok  transaction-status v1 (Processing)");

  // v1 unknown merchant -> 2001
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: "000-000" },
    form: { invoice_number: invA },
  });
  assert.equal(r.json.status_code, "2001");
  console.log("  ok  transaction-status v1 bad merchant -> 2001");

  // v2 unknown trxId -> 2001
  r = await call("POST", "/paystation/v2/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    json: { trxId: "NOPE" },
  });
  assert.equal(r.json.status_code, "2001");
  console.log("  ok  transaction-status v2 unknown trxId -> 2001");

  // checkout page: realistic card + MFS forms, test-data panel, quick simulator controls
  r = await call("GET", checkoutUrl);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Pay with card"));
  assert.ok(r.text.includes("Pay with mobile banking"));
  assert.ok(r.text.includes("Simulator test data"));
  assert.ok(r.text.includes("Choose payment outcome"));
  assert.ok(r.text.includes(invA));
  console.log("  ok  checkout page renders card + MFS forms, test data and quick controls");

  // approve payment
  r = await call("POST", `${checkoutUrl}/pay`, {
    form: { method: "bkash", phone: "01712345678", outcome: "success" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Payment captured"), "expected captured checkout view");
  console.log("  ok  checkout approve -> captured");

  // IPN arrives at callback_url
  let ipn = null;
  for (let i = 0; i < 30 && !ipn; i++) {
    await sleep(200);
    ipn = ipnsFor(invA)[0] ?? null;
  }
  assert.ok(ipn, "Merchant IPN was not delivered to callback_url");
  assert.equal(ipn.trx_status, "Success");
  assert.equal(typeof ipn.trx_amount, "number");
  assert.equal(ipn.trx_amount, 100);
  assert.equal(ipn.payment_method, "bKash");
  assert.ok(typeof ipn.trx_id === "string" && ipn.trx_id.length >= 8);
  assert.match(ipn.order_date_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(ipn.reference, "smoke-ref");
  console.log("  ok  Merchant IPN delivered (flat JSON, success-only, no signature)");

  // v1 after payment -> Success, lowercase method, full phone
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invA },
  });
  assert.equal(r.json.data.trx_status, "Success");
  assert.equal(r.json.data.payment_method, "bkash");
  assert.equal(r.json.data.trx_id, ipn.trx_id);
  assert.equal(r.json.data.payer_mobile_no, "01712345678");
  console.log("  ok  transaction-status v1 after payment");

  // v2 by trxId -> lowercase status, display method, masked phone, numeric trx_amount
  r = await call("POST", "/paystation/v2/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    json: { trxId: ipn.trx_id },
  });
  assert.equal(r.json.status_code, "200", r.text);
  const v2 = r.json.data;
  assert.equal(v2.trx_status, "success");
  assert.equal(v2.trx_amount, 100);
  assert.equal(v2.request_amount, "100.00");
  assert.equal(v2.payment_amount, "100.00");
  assert.equal(v2.payment_method, "bKash");
  assert.equal(v2.payer_mobile_no, "017*******");
  assert.equal(v2.invoice_number, invA);
  assert.match(v2.trx_date, /^\d{4}-\d{2}-\d{2}$/);
  console.log("  ok  transaction-status v2 after payment");

  // Replay IPN -> duplicate delivery
  r = await call("POST", `${checkoutUrl}/replay-ipn`);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("IPN replay queued"));
  let ipnCount = 0;
  for (let i = 0; i < 25; i++) {
    ipnCount = ipnsFor(invA).length;
    if (ipnCount >= 2) break;
    await sleep(200);
  }
  assert.ok(ipnCount >= 2, `expected duplicate IPN after replay, saw ${ipnCount}`);
  console.log("  ok  Replay IPN delivers a duplicate");

  // Decline flow -> Failed, no IPN
  const invF = `${invA}-F`;
  r = await call("POST", "/paystation/initiate-payment", {
    form: { ...baseTxnForm, invoice_number: invF },
  });
  assert.equal(r.json.status_code, "200");
  const checkoutFail = r.json.payment_url;
  r = await call("POST", `${checkoutFail}/pay`, {
    form: { method: "visa", phone: "01812345678", outcome: "failed" },
  });
  assert.ok(r.text.includes("Payment declined"));
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invF },
  });
  assert.equal(r.json.data.trx_status, "Failed");
  assert.equal(r.json.data.trx_id, "");
  assert.equal(r.json.data.payment_method, "");
  await sleep(400);
  assert.ok(
    ipnsFor(invF).length === 0,
    "no IPN should be sent for failed payments"
  );
  console.log("  ok  decline flow -> Failed, no IPN");

  // helper for subsequent checkout-flow scenarios
  const initiateFor = async (invoice, extra = {}) => {
    const res = await call("POST", "/paystation/initiate-payment", {
      form: { ...baseTxnForm, invoice_number: invoice, ...extra },
    });
    assert.equal(res.status, 200, `initiate ${invoice}: ${res.text}`);
    assert.equal(res.json?.status_code, "200", `initiate ${invoice}: ${res.text}`);
    return res.json.payment_url;
  };

  // ---------------------------------------------------------------------
  // Realistic checkout: card validation + 3-D Secure OTP authentication
  // ---------------------------------------------------------------------
  const invCard = `${invA}-card`;
  const cardUrl = await initiateFor(invCard, { payment_amount: "150" });
  const cardPage = await call("GET", cardUrl);
  assert.equal(cardPage.status, 200);
  assert.ok(cardPage.text.includes("6201 0899 9999 5464"), "test-card data panel should list documented test cards");

  // Inline card validation errors keep the transaction processing (retryable).
  r = await call("POST", `${cardUrl}/pay-card`, {
    form: { card_number: "1234 5678", expiry: "12/30", cvv: "123", card_name: "Smoke" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Enter a valid card number."), "malformed card number error");
  r = await call("POST", `${cardUrl}/pay-card`, {
    form: { card_number: "4111111111111111", expiry: "12/30", cvv: "123" },
  });
  assert.ok(r.text.includes("Unknown test card."), "Luhn-valid but unknown card should be rejected");
  r = await call("POST", `${cardUrl}/pay-card`, {
    form: { card_number: "4508 7500 1574 1019", expiry: "01/20", cvv: "123" },
  });
  assert.ok(r.text.includes("Card has expired."), "expired card should be rejected");
  r = await call("POST", `${cardUrl}/pay-card`, {
    form: { card_number: "4508 7500 1574 1019", expiry: "12/30", cvv: "999" },
  });
  assert.ok(r.text.includes("Incorrect CVV."), "wrong CVV should be rejected");
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invCard },
  });
  assert.equal(r.json.data.trx_status, "Processing", "inline card errors must not fail the transaction");
  console.log("  ok  card form: invalid number / unknown card / expired / wrong CVV are inline errors");

  // Valid 3DS-enrolled Visa card -> OTP authentication step (still processing) -> wrong OTP fails with reason.
  r = await call("POST", `${cardUrl}/pay-card`, {
    form: { card_number: "4508 7500 1574 1019", expiry: "12/30", cvv: "123", card_name: "Smoke Card" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Authenticate your payment"), "3DS card should show OTP step");
  assert.ok(r.text.includes("pay-card/otp"));
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invCard },
  });
  assert.equal(r.json.data.trx_status, "Processing", "OTP step must keep the transaction processing");

  r = await call("POST", `${cardUrl}/pay-card/otp`, {
    form: { card_number: "4508750015741019", expiry: "12/30", cvv: "123", otp: "000000" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Payment declined"));
  assert.ok(r.text.includes("incorrect OTP"), "declined page should surface OTP failure reason");
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invCard },
  });
  assert.equal(r.json.data.trx_status, "Failed");
  assert.equal(r.json.data.trx_id, "");
  await sleep(300);
  assert.equal(ipnsFor(invCard).length, 0, "no IPN for failed OTP authentication");
  console.log("  ok  card 3DS: OTP step, wrong OTP fails with reason + no IPN");

  // Valid 3DS card -> malformed OTP is inline -> correct OTP captures + IPN
  const inv3ds = `${invA}-3ds`;
  const url3ds = await initiateFor(inv3ds, { payment_amount: "150" });
  r = await call("POST", `${url3ds}/pay-card`, {
    form: { card_number: "4508 7500 1574 1019", expiry: "12/30", cvv: "123" },
  });
  assert.ok(r.text.includes("Authenticate your payment"));
  r = await call("POST", `${url3ds}/pay-card/otp`, {
    form: { card_number: "4508750015741019", expiry: "12/30", cvv: "123", otp: "12" },
  });
  assert.ok(r.text.includes("Enter the 6-digit OTP."), "malformed OTP should be an inline error");
  r = await call("POST", `${url3ds}/pay-card/otp`, {
    form: { card_number: "4508750015741019", expiry: "12/30", cvv: "123", otp: "123456" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Payment captured"));
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: inv3ds },
  });
  assert.equal(r.json.data.trx_status, "Success");
  assert.equal(r.json.data.payment_method, "visa");
  assert.match(r.json.data.trx_id, /^[A-Z0-9]{12}$/);
  let ipn3ds = null;
  for (let i = 0; i < 30 && !ipn3ds; i++) {
    await sleep(200);
    ipn3ds = ipnsFor(inv3ds)[0] ?? null;
  }
  assert.ok(ipn3ds, "IPN should be delivered for OTP-approved card payment");
  assert.equal(ipn3ds.payment_method, "Visa");
  assert.equal(ipn3ds.trx_amount, 150);
  console.log("  ok  card 3DS: correct OTP captures, IPN delivered with Visa method");

  // Non-3DS-enrolled UnionPay card captures immediately (no OTP step)
  const invUp = `${invA}-up`;
  const urlUp = await initiateFor(invUp);
  r = await call("POST", `${urlUp}/pay-card`, {
    form: { card_number: "6214 2399 9999 9611", expiry: "12/30", cvv: "123" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Payment captured"), "non-3DS card should capture immediately");
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invUp },
  });
  assert.equal(r.json.data.trx_status, "Success");
  assert.equal(r.json.data.payment_method, "unionpay");
  console.log("  ok  card non-3DS UnionPay captures without OTP");

  // ---------------------------------------------------------------------
  // Realistic checkout: mobile MFS accounts
  // ---------------------------------------------------------------------
  const invMfs = `${invA}-mfs`;
  const urlMfs = await initiateFor(invMfs, { payment_amount: "80" });
  r = await call("POST", `${urlMfs}/pay-mfs`, { form: { method: "bkash", account: "12345", pin: "1234" } });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Enter a valid mobile number"));
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invMfs },
  });
  assert.equal(r.json.data.trx_status, "Processing", "invalid MFS account format must not fail the transaction");

  r = await call("POST", `${urlMfs}/pay-mfs`, {
    form: { method: "bkash", account: "+8801712345678", pin: "1234" },
  });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Payment captured"));
  r = await call("POST", "/paystation/transaction-status", {
    headers: { merchantId: psMerchant.merchantId },
    form: { invoice_number: invMfs },
  });
  assert.equal(r.json.data.trx_status, "Success");
  assert.equal(r.json.data.payment_method, "bkash");
  assert.equal(r.json.data.payer_mobile_no, "01712345678");
  console.log("  ok  MFS: invalid account inline error, valid account + PIN 1234 captures");

  const mfsFailures = [
    { suffix: "pin", form: { method: "nagad", account: "01712345678", pin: "0000" }, reason: /Incorrect PIN/ },
    { suffix: "bal", form: { method: "rocket", account: "01712340000", pin: "1234" }, reason: /Insufficient balance in the mobile account/ },
    { suffix: "unreg", form: { method: "upay", account: "01712349999", pin: "1234" }, reason: /Mobile account is not registered/ },
  ];
  for (const f of mfsFailures) {
    const invM = `${invA}-mfs-${f.suffix}`;
    const urlM = await initiateFor(invM);
    r = await call("POST", `${urlM}/pay-mfs`, { form: f.form });
    assert.equal(r.status, 200, `mfs fail ${f.suffix}: HTTP ${r.status}`);
    assert.ok(r.text.includes("Payment declined"), `mfs fail ${f.suffix}: expected declined page`);
    assert.match(r.text, f.reason);
    r = await call("POST", "/paystation/transaction-status", {
      headers: { merchantId: psMerchant.merchantId },
      form: { invoice_number: invM },
    });
    assert.equal(r.json.data.trx_status, "Failed", `mfs fail ${f.suffix}`);
    assert.equal(r.json.data.trx_id, "");
    await sleep(150);
    assert.equal(ipnsFor(invM).length, 0, `no IPN for failed MFS ${f.suffix}`);
  }
  console.log("  ok  MFS failures: wrong PIN / insufficient balance / unregistered account decline with reasons");

  // Admin + info pages
  r = await call("GET", "/__admin");
  assert.equal(r.status, 401);
  r = await call("GET", "/__admin", { headers: { Authorization: basic } });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("Fake credentials"));
  assert.ok(r.text.includes(invA));
  for (const p of ["/", "/paystation", "/gotisms"]) {
    r = await call("GET", p);
    assert.equal(r.status, 200, `GET ${p} -> ${r.status}`);
  }
  console.log("  ok  admin auth gate + info pages");

  // =========================================================================
  // GotiSMS simulator
  // =========================================================================
  section("gotisms");

  const gsAuth = { Authorization: "Bearer gs_live_sim_ess_0001" };

  // auth failure shape
  r = await call("POST", "/gotisms/api/messages/send", { json: {} });
  assert.equal(r.status, 401);
  assert.equal(r.json.statusCode, 401);
  assert.equal(r.json.error, "Unauthorized");
  console.log("  ok  missing API key -> 401 envelope");

  // pricing + sender IDs
  r = await call("GET", "/gotisms/api/pricing", { headers: gsAuth });
  assert.equal(r.status, 200);
  const findRate = (cat, masked) => r.json.rates.find((x) => x.category === cat && x.masked === masked);
  assert.equal(findRate("otp", false).rateMinor, "50");
  assert.equal(findRate("transactional", false).rateMinor, "40");
  assert.equal(findRate("promotional", true).rateMinor, "25");
  assert.equal(r.json.rates.length, 6);

  r = await call("GET", "/gotisms/api/sender-ids/usable", { headers: gsAuth });
  assert.deepEqual(
    r.json.values.map((v) => [v.value, v.masked]),
    [["NON-MASKING", false], ["GOTITEST", true], ["ACMETRADE", true]]
  );
  console.log("  ok  pricing + sender IDs");

  // wallet baseline
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.status, 200);
  const w0 = r.json;
  assert.equal(w0.totalMinor, String(Number(w0.availableMinor) + Number(w0.reservedMinor)));
  assert.equal(w0.creditLimitMinor, null);
  assert.equal(r.headers.get("x-ratelimit-limit"), "300");
  assert.ok(Number(r.headers.get("x-ratelimit-remaining")) >= 0);
  assert.ok(Number(r.headers.get("x-ratelimit-reset")) >= 1);
  console.log("  ok  wallet shape + rate limit headers");

  // unique recipients for this run
  const p1 = `017${rand8()}`;
  const p2 = `018${rand8()}`;
  const p3 = `019${rand8()}`;
  const pAirtel = `016${rand8()}`;
  const pDnd = `017${rand4()}0000`;
  const pNoDlr = `017${rand4()}9999`;
  const intlP2 = `+880${p2.slice(1)}`;

  // send: normalise + dedupe + DND/invalid rejections
  const idemKey = `smoke-idem-${stamp}`;
  const sendBody = {
    title: `Smoke send ${stamp}`,
    recipients: [p1, intlP2, p3, p1, pDnd, "12345"],
    senderId: "NON-MASKING",
    message: `Smoke hello ${stamp}`,
    category: "transactional",
  };
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: { ...gsAuth, "Idempotency-Key": idemKey },
    json: sendBody,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.accepted, 3, r.text);
  assert.equal(r.json.rejected, 2, r.text);
  assert.equal(r.json.chargedMinor, "120");
  assert.equal(r.json.reservedMinor, "120");
  assert.equal(r.json.results.length, 5, "duplicate recipient should be deduped");
  const resBy = (msisdn) => r.json.results.find((x) => x.msisdn === msisdn);
  assert.equal(resBy(norm(p1)).status, "accepted");
  assert.equal(resBy(norm(p1)).operator, "grameenphone");
  assert.equal(resBy(norm(p1)).chargedMinor, "40");
  assert.equal(resBy(norm(p2)).status, "accepted");
  assert.equal(resBy(norm(p2)).operator, "robi");
  assert.equal(resBy(norm(p3)).status, "accepted");
  assert.equal(resBy(norm(p3)).operator, "banglalink");
  assert.equal(resBy(norm(pDnd)).status, "rejected");
  assert.match(resBy(norm(pDnd)).detail, /DND/);
  assert.equal(resBy("12345").status, "rejected");
  const batchA = r.json.batchId;
  console.log("  ok  send: normalise, dedupe, DND/invalid rejections, cost 120 poisha");

  // available decreases by exactly 120; idempotent replay does not re-charge
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.json.availableMinor, String(Number(w0.availableMinor) - 120));
  const wAfterSend = r.json;
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: { ...gsAuth, "Idempotency-Key": idemKey },
    json: sendBody,
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.batchId, batchA);
  assert.equal(r.headers.get("idempotent-replayed"), "true");
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.json.availableMinor, wAfterSend.availableMinor);
  console.log("  ok  Idempotency-Key replays original response without re-charging");

  // validation error shape
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: gsAuth,
    json: { recipients: [], message: "", senderId: "", category: "bogus" },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, "Validation failed");
  assert.ok(r.json.fields.recipients && r.json.fields.message && r.json.fields.senderId && r.json.fields.category);
  console.log("  ok  400 validation envelope with fields");

  // pricing preview matches send calculation
  r = await call("POST", "/gotisms/api/pricing/preview", {
    headers: gsAuth,
    json: { message: "Hello", category: "transactional", senderId: "NON-MASKING", msisdns: [p1, pAirtel] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.totalMinor, "80");
  assert.equal(r.json.accepted, 2);
  assert.equal(r.json.results[0].rateMinor, "40");
  console.log("  ok  pricing preview");

  // masked sender fallback + notice
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: gsAuth,
    json: {
      title: `Smoke mask ${stamp}`,
      recipients: [p1, pAirtel],
      senderId: "GOTITEST",
      message: "Your OTP is 2468",
      category: "otp",
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.accepted, 2);
  assert.equal(r.json.chargedMinor, "110");
  assert.match(r.json.notice, /1 recipient sent as non-masking/);
  assert.equal(r.json.results.find((x) => x.msisdn === norm(p1)).chargedMinor, "60");
  assert.equal(r.json.results.find((x) => x.msisdn === norm(pAirtel)).chargedMinor, "50");
  console.log("  ok  masked sender: in-network rate + non-masking fallback notice");

  // no-DLR magic: accepted, stays "sent"
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: gsAuth,
    json: {
      title: `Smoke nodlr ${stamp}`,
      recipients: [pNoDlr],
      senderId: "NON-MASKING",
      message: "No receipt for this one",
      category: "transactional",
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.accepted, 1);

  // promotional direct send refused (409)
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: gsAuth,
    json: { recipients: [p1], senderId: "ACMETRADE", message: "Promo", category: "promotional" },
  });
  assert.equal(r.status, 409);
  assert.equal(r.json.statusCode, 409);
  console.log("  ok  promotional direct send -> 409");

  // campaign request: hold, cancel, refund
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  const availBeforeCampaign = Number(r.json.availableMinor);
  r = await call("POST", "/gotisms/api/messages/campaign-requests", {
    headers: gsAuth,
    json: {
      title: `Smoke campaign ${stamp}`,
      recipients: [p1, p2],
      senderId: "ACMETRADE",
      message: "Eid Mubarak from smoke",
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "pending");
  assert.equal(r.json.chargedMinor, "0");
  assert.equal(r.json.reservedMinor, "50");
  const campaignId = r.json.batchId;

  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.json.availableMinor, String(availBeforeCampaign - 50));

  r = await call("GET", "/gotisms/api/messages/campaign-requests", { headers: gsAuth });
  assert.equal(r.json.campaigns.find((c) => c.id === campaignId).status, "pending");

  r = await call("DELETE", `/gotisms/api/messages/campaign-requests/${campaignId}`, { headers: gsAuth });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "cancelled");
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.json.availableMinor, String(availBeforeCampaign));
  r = await call("DELETE", `/gotisms/api/messages/campaign-requests/${campaignId}`, { headers: gsAuth });
  assert.equal(r.status, 409);
  console.log("  ok  campaign request hold + cancel refund");

  // scheduled sends
  const future = new Date(Date.now() + 3600_000).toISOString();
  r = await call("POST", "/gotisms/api/messages/scheduled", {
    headers: gsAuth,
    json: {
      title: `Smoke sched ${stamp}`,
      recipients: [p1],
      senderId: "NON-MASKING",
      message: "Scheduled smoke",
      category: "transactional",
      scheduledAt: future,
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "scheduled");
  const schedId = r.json.id;

  r = await call("POST", "/gotisms/api/messages/scheduled", {
    headers: gsAuth,
    json: {
      recipients: [p1],
      senderId: "NON-MASKING",
      message: "Too soon",
      category: "transactional",
      scheduledAt: "2020-01-01T00:00:00Z",
    },
  });
  assert.equal(r.status, 400);
  assert.ok(r.json.fields.scheduledAt);

  r = await call("GET", "/gotisms/api/messages/scheduled", { headers: gsAuth });
  assert.equal(r.json.scheduled.find((s) => s.id === schedId).status, "scheduled");
  r = await call("DELETE", `/gotisms/api/messages/scheduled/${schedId}`, { headers: gsAuth });
  assert.equal(r.json.status, "cancelled");
  console.log("  ok  scheduled create / validate / cancel");

  // DLR progression: released lazily on read (and by cron)
  let delivered = false;
  for (let i = 0; i < 40; i++) {
    r = await call("GET", `/gotisms/api/reports/transactional?from=${today()}&to=${today()}&limit=50`, {
      headers: gsAuth,
    });
    assert.equal(r.status, 200, r.text);
    const msg = r.json.messages.find((m) => m.batchId === batchA && m.msisdn === norm(p1));
    if (msg && msg.status === "delivered" && msg.deliveredAt) {
      delivered = true;
      break;
    }
    await sleep(250);
  }
  assert.ok(delivered, "expected transactional message DLR to flip to delivered");
  console.log("  ok  DLR: sent -> delivered");

  // no-DLR magic stays "sent"
  r = await call("GET", `/gotisms/api/reports/transactional?from=${today()}&to=${today()}&limit=200`, {
    headers: gsAuth,
  });
  const noDlrMsg = r.json.messages.find((m) => m.msisdn === norm(pNoDlr) && m.message === "No receipt for this one");
  assert.ok(noDlrMsg, "expected no-DLR message in transactional report");
  assert.equal(noDlrMsg.status, "sent");
  assert.equal(noDlrMsg.deliveredAt, null);
  console.log("  ok  magic ...9999 stays sent (no delivery receipt)");

  // cursor pagination + range validation
  const page1 = await call("GET", `/gotisms/api/reports/transactional?from=${today()}&to=${today()}&limit=1`, {
    headers: gsAuth,
  });
  assert.equal(page1.json.messages.length, 1);
  assert.ok(page1.json.nextCursor);
  const page2 = await call(
    "GET",
    `/gotisms/api/reports/transactional?from=${today()}&to=${today()}&limit=1&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
    { headers: gsAuth }
  );
  assert.equal(page2.json.messages.length, 1);
  assert.notEqual(page2.json.messages[0].id, page1.json.messages[0].id);
  assert.equal(
    (await call("GET", `/gotisms/api/reports/transactional?from=bad&to=${today()}`, { headers: gsAuth })).status,
    400
  );
  assert.equal(
    (await call("GET", "/gotisms/api/reports/transactional?from=2025-01-01&to=2026-12-31", { headers: gsAuth })).status,
    400
  );
  assert.equal(
    (await call("GET", `/gotisms/api/reports/transactional?from=${today()}&to=${today()}&limit=500`, { headers: gsAuth })).status,
    400
  );
  console.log("  ok  transactional report cursor pagination + validation");

  // campaigns report + failures + category filter
  r = await call("GET", `/gotisms/api/reports/campaigns?from=${today()}&to=${today()}`, { headers: gsAuth });
  assert.equal(r.status, 200, r.text);
  const rowA = r.json.campaigns.find((x) => x.batchId === batchA);
  assert.ok(rowA, "expected sent batch in campaigns report");
  assert.ok(rowA.delivered >= 1);
  assert.equal(rowA.failed, 2);
  assert.equal(rowA.category, "transactional");

  const promoOnly = await call(
    "GET",
    `/gotisms/api/reports/campaigns?from=${today()}&to=${today()}&category=promotional`,
    { headers: gsAuth }
  );
  assert.ok(promoOnly.json.campaigns.every((x) => x.category === "promotional"));

  r = await call("GET", `/gotisms/api/reports/campaigns/${batchA}/failures`, { headers: gsAuth });
  assert.equal(r.status, 200);
  assert.ok(r.json.failures.some((f) => f.msisdn === norm(pDnd) && /DND/.test(f.detail)));
  r = await call("GET", "/gotisms/api/reports/campaigns/does-not-exist/failures", { headers: gsAuth });
  assert.equal(r.status, 404);
  console.log("  ok  campaigns report + failures + category filter");

  // human inbox (Basic) + CI fetch (Bearer)
  r = await call("GET", `/gotisms/__inbox?to=${p1}`, { headers: { Authorization: basic } });
  assert.equal(r.status, 200);
  assert.ok(r.text.includes(`Smoke hello ${stamp}`));
  r = await call("GET", "/gotisms/__inbox");
  assert.equal(r.status, 401);

  r = await call("GET", `/gotisms/__api/messages?to=${p1}`, { headers: adminBearer });
  assert.equal(r.status, 200, r.text);
  const ciMsg = r.json.messages.find((m) => m.message === `Smoke hello ${stamp}`);
  assert.ok(ciMsg, `expected CI message, got: ${r.text}`);
  assert.equal(ciMsg.msisdn, norm(p1));
  assert.equal(ciMsg.status, "delivered");
  r = await call("GET", `/gotisms/__api/messages?to=${p1}`, { headers: { Authorization: "Bearer wrong-token" } });
  assert.equal(r.status, 401);
  r = await call("GET", `/gotisms/__api/messages?to=${p1}`);
  assert.equal(r.status, 401);
  r = await call("GET", "/gotisms/__api/messages?to=12345", { headers: adminBearer });
  assert.equal(r.status, 400);
  console.log("  ok  human inbox + CI message fetch + auth gates");

  // Unknown authed API route -> JSON 404
  r = await call("GET", "/gotisms/api/nope", { headers: gsAuth });
  assert.equal(r.status, 404);
  assert.equal(r.json.statusCode, 404);

  // =========================================================================
  // Optional: cron-driven campaign approve/reject (~13s wait)
  // =========================================================================
  if (TEST_CRON) {
    section("cron");
    console.log("  waiting ~13s for campaign auto-approval...");
    const availBefore = Number((await call("GET", "/gotisms/api/wallet", { headers: gsAuth })).json.availableMinor);

    r = await call("POST", "/gotisms/api/messages/campaign-requests", {
      headers: gsAuth,
      json: {
        title: `Smoke approve ${stamp}`,
        recipients: [p1],
        senderId: "ACMETRADE",
        message: `Approved promo ${stamp}`,
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.reservedMinor, "25");
    const approveId = r.json.batchId;

    r = await call("POST", "/gotisms/api/messages/campaign-requests", {
      headers: gsAuth,
      json: {
        title: `Smoke reject ${stamp}`,
        recipients: [p1],
        senderId: "ACMETRADE",
        message: "Operator please REJECTME",
      },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.reservedMinor, "25");
    const rejectId = r.json.batchId;

    r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
    assert.equal(r.json.availableMinor, String(availBefore - 50));

    await sleep(13_000);
    const cron = await call("GET", "/__scheduled?cron=*+*+*+*+*");
    assert.equal(cron.status, 200);

    r = await call("GET", "/gotisms/api/messages/campaign-requests", { headers: gsAuth });
    const approved = r.json.campaigns.find((c) => c.id === approveId);
    const rejected = r.json.campaigns.find((c) => c.id === rejectId);
    assert.equal(approved.status, "sent", `campaign should auto-approve, got ${approved?.status}`);
    assert.equal(approved.chargedMinor, "25");
    assert.equal(rejected.status, "rejected", `REJECTME campaign should be rejected, got ${rejected?.status}`);
    assert.equal(rejected.reservedMinor, "0");

    r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
    assert.equal(r.json.availableMinor, String(availBefore - 25));
    console.log("  ok  cron auto-approve + REJECTME refund");

    const ci = await call("GET", `/gotisms/__api/messages?to=${p1}`, { headers: adminBearer });
    assert.ok(
      ci.json.messages.some((m) => m.message === `Approved promo ${stamp}` && m.category === "promotional"),
      "approved campaign message should appear"
    );
    console.log("  ok  approved campaign message visible to inbox/CI");
  }

  // =========================================================================
  // Balance reset (Bearer API + admin dashboard button)
  // =========================================================================
  section("admin");
  r = await call("POST", "/gotisms/__api/wallet/reset", { headers: { Authorization: "Bearer wrong-token" } });
  assert.equal(r.status, 401);
  r = await call("POST", "/gotisms/__api/wallet/reset");
  assert.equal(r.status, 401);

  // Spend 40 poisha first so we can prove the reset restores the seed balance.
  r = await call("POST", "/gotisms/api/messages/send", {
    headers: gsAuth,
    json: {
      title: `Smoke drain ${stamp}`,
      recipients: [p3],
      senderId: "NON-MASKING",
      message: "Spend before reset",
      category: "transactional",
    },
  });
  assert.equal(r.status, 200, r.text);

  r = await call("POST", "/gotisms/__api/wallet/reset", { headers: adminBearer });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.reset, true);
  assert.equal(r.json.customerId, "11111111-2222-4333-8444-555555555555");
  assert.equal(r.json.availableMinor, "49920");
  assert.equal(r.json.reservedMinor, "0");
  assert.equal(r.json.totalMinor, "49920");
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.json.availableMinor, "49920");
  assert.equal(r.json.reservedMinor, "0");
  console.log("  ok  balance reset API (Bearer ADMIN_TOKEN) restores seeded wallet");

  r = await call("POST", "/gotisms/api/messages/send", {
    headers: gsAuth,
    json: {
      title: `Smoke drain 2 ${stamp}`,
      recipients: [p3],
      senderId: "NON-MASKING",
      message: "Spend before admin reset",
      category: "transactional",
    },
  });
  assert.equal(r.status, 200, r.text);
  r = await call("POST", "/__admin/reset-wallet", { headers: { Authorization: basic } });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.text.includes("GotiSMS wallet reset"), "expected admin banner after reset");
  r = await call("GET", "/gotisms/api/wallet", { headers: gsAuth });
  assert.equal(r.json.availableMinor, "49920");
  assert.equal(r.json.reservedMinor, "0");
  console.log("  ok  admin dashboard reset button restores seeded wallet");

  console.log("\nSMOKE OK");
} catch (err) {
  console.error(`\nSMOKE FAILED${currentSection ? ` in [${currentSection}]` : ""}:`, err?.stack ?? err);
  process.exitCode = 1;
} finally {
  if (typeof receiver.closeAllConnections === "function") receiver.closeAllConnections();
  receiver.close();
}
