import { Hono } from "hono";
import type { AppEnv } from "./types";
import { requireAdminBasic } from "./lib/auth";
import { fmtDateTime, iso } from "./lib/time";
import { fieldStr, safeWaitUntil } from "./lib/http";
import {
  attemptIpnDelivery,
  displayMethod,
  getTxn,
  queueIpnReplay,
  type IpnDeliveryRow,
  type TxnRow,
} from "./sims/paystation";
import { resetSeededWallet } from "./sims/gotisms";
import { pages } from "./views";
import { statusClass } from "./views/ui";

function formatMinor(minor: number): string {
  return `${(minor / 100).toFixed(2)} BDT`;
}

interface AdminKeyRow {
  vendor: string;
  key: string;
  secret: string | null;
  customer_id: string | null;
  label: string | null;
  enabled: number;
}

interface AdminWalletRow {
  customer_id: string;
  available_minor: number;
  reserved_minor: number;
  low_balance_threshold_minor: number;
}

interface AdminBatchRow {
  id: string;
  kind: string;
  category: string;
  title: string | null;
  sender_id: string;
  status: string;
  accepted: number;
  rejected: number;
  charged_minor: number;
  reserved_minor: number;
  notice: string | null;
  created_at: number;
}

type AdminDeliveryRow = IpnDeliveryRow & { invoice_number: string | null };

const BANNERS: Record<string, string> = {
  replayed: "IPN replay queued — see the delivery log below.",
  notfound: "Transaction not found.",
  notsuccess: "Nothing to replay: IPN is only sent for successful transactions.",
  wallet_reset: "GotiSMS wallet reset to the seeded balance (499.20 BDT available, 0 reserved).",
};

export const admin = new Hono<AppEnv>({ strict: false });

admin.use("*", async (c, next) => {
  const denied = await requireAdminBasic(c);
  if (denied) return denied;
  await next();
});

admin.get("/", async (c) => {
  const origin = new URL(c.req.url).origin;
  const db = c.env.DB;

  const [creds, txnCount, deliveryCount, msgCount, batchCount, wallets, txns, deliveries, batches] =
    await Promise.all([
      db
        .prepare("SELECT vendor, key, secret, customer_id, label, enabled FROM api_keys ORDER BY vendor, key")
        .all<AdminKeyRow>(),
      db.prepare("SELECT COUNT(*) AS n FROM paystation_transactions").first<{ n: number }>(),
      db.prepare("SELECT COUNT(*) AS n FROM ipn_deliveries").first<{ n: number }>(),
      db.prepare("SELECT COUNT(*) AS n FROM gotisms_messages").first<{ n: number }>(),
      db.prepare("SELECT COUNT(*) AS n FROM gotisms_batches").first<{ n: number }>(),
      db
        .prepare("SELECT customer_id, available_minor, reserved_minor, low_balance_threshold_minor FROM gotisms_wallets ORDER BY rowid ASC")
        .all<AdminWalletRow>(),
      db
        .prepare("SELECT * FROM paystation_transactions ORDER BY created_at DESC, id DESC LIMIT 25")
        .all<TxnRow>(),
      db
        .prepare(
          "SELECT d.*, t.invoice_number FROM ipn_deliveries d LEFT JOIN paystation_transactions t ON t.id = d.transaction_id " +
            "ORDER BY d.created_at DESC, d.id DESC LIMIT 25"
        )
        .all<AdminDeliveryRow>(),
      db
        .prepare("SELECT * FROM gotisms_batches ORDER BY created_at DESC, rowid DESC LIMIT 20")
        .all<AdminBatchRow>(),
    ]);

  const bannerKey = c.req.query("banner");
  const banner = bannerKey ? BANNERS[bannerKey] ?? null : null;

  return c.html(
    pages.admin({
      origin,
      paystationBase: `${origin}/paystation`,
      gotismsBase: `${origin}/gotisms`,
      banner,
      stats: {
        txns: txnCount?.n ?? 0,
        deliveries: deliveryCount?.n ?? 0,
        messages: msgCount?.n ?? 0,
        batches: batchCount?.n ?? 0,
      },
      creds: creds.results,
      wallets: wallets.results.map((w) => ({
        customerId: w.customer_id,
        available: formatMinor(w.available_minor),
        reserved: formatMinor(w.reserved_minor),
        isLow: w.available_minor <= w.low_balance_threshold_minor,
      })),
      txns: txns.results.map((t) => ({
        id: t.id,
        invoice_number: t.invoice_number,
        merchant_id: t.merchant_id,
        currency: t.currency,
        payment_amount: t.payment_amount,
        status: t.status,
        status_class: statusClass(t.status),
        trx_id: t.trx_id,
        payment_method: displayMethod(t.payment_method),
        created_at: fmtDateTime(t.created_at),
        checkout_url: `${origin}/paystation/checkout/${t.id}/${t.checkout_token}`,
      })),
      deliveries: deliveries.results.map((d) => ({
        id: d.id,
        transaction_id: d.transaction_id,
        invoice_number: d.invoice_number,
        url: d.url,
        status: d.status,
        status_class: statusClass(d.status),
        attempts: d.attempts,
        max_attempts: d.max_attempts,
        last_http_status: d.last_http_status,
        last_error: d.last_error,
        last_response: d.last_response,
        created_at: fmtDateTime(d.created_at),
      })),
      batches: batches.results.map((b) => ({
        id: b.id,
        kind: b.kind,
        category: b.category,
        title: b.title,
        sender_id: b.sender_id,
        status: b.status,
        status_class: statusClass(b.status),
        accepted: b.accepted,
        rejected: b.rejected,
        charged: formatMinor(b.charged_minor),
        reserved: formatMinor(b.reserved_minor),
        notice: b.notice,
        created_at: fmtDateTime(b.created_at),
      })),
    })
  );
});

admin.post("/reset-wallet", async (c) => {
  await resetSeededWallet(c.env);
  return c.redirect("/__admin?banner=wallet_reset", 303);
});

admin.post("/replay-ipn", async (c) => {
  const form = await c.req.parseBody();
  const txId = fieldStr(form.transaction_id).trim();
  const txn = txId ? await getTxn(c.env.DB, txId) : null;
  if (!txn) return c.redirect("/__admin?banner=notfound", 303);
  const deliveryId = await queueIpnReplay(c.env, txn);
  if (!deliveryId) return c.redirect("/__admin?banner=notsuccess", 303);
  safeWaitUntil(c, attemptIpnDelivery(c.env, deliveryId));
  return c.redirect("/__admin?banner=replayed", 303);
});
