// NOWPayments hosted crypto checkout (https://documenter.getpostman.com/view/7907941/2s93JusNJt):
//   POST {base}/v1/invoice  (x-api-key) {price_amount, price_currency, order_id, ipn_callback_url, success_url, cancel_url} -> { id, invoice_url }
//   GET  {base}/v1/payment/{payment_id} (x-api-key) -> authoritative payment status
//   IPN: header x-nowpayments-sig = hex HMAC-SHA512(IPN secret, JSON.stringify(body with keys sorted recursively))
// Coins are credited only when the re-fetched payment is "finished" and matches the order.
import { createHmac, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, coinOrders } from "../db/index.js";
import { audit } from "./audit.js";
import { lockCoinBalance, moveCoins, reverseCoinOrder } from "./coins.js";
import { minorToDecimal, parseDecimalToMinor } from "./money.js";

export const NOWPAYMENTS = "nowpayments";
export function npConfig() {
  const production = (process.env.NOWPAYMENTS_ENV || "production").toLowerCase() !== "sandbox";
  return {
    production,
    baseUrl: production ? "https://api.nowpayments.io" : "https://api-sandbox.nowpayments.io",
    apiKey: process.env.NOWPAYMENTS_API_KEY || "",
    ipnSecret: process.env.NOWPAYMENTS_IPN_SECRET || "",
    feeBps: Number(process.env.NOWPAYMENTS_FEE_BPS || 50),
  };
}
export const npReady = () => { const c = npConfig(); return Boolean(c.apiKey && c.ipnSecret); };

async function npFetch(path: string, init: RequestInit = {}) {
  const c = npConfig();
  const res = await fetch(`${c.baseUrl}/v1${path}`, { ...init, signal: AbortSignal.timeout(10000), headers: { "x-api-key": c.apiKey, "content-type": "application/json", ...(init.headers || {}) } });
  let data: any = null; try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

export async function createInvoice(p: { orderId: string; amountMinor: number; description: string; site: string }) {
  // IPN must reach an HTTPS endpoint; the netlify.app address always has a valid certificate.
  const ipnBase = (process.env.NOWPAYMENTS_IPN_BASE_URL || "https://islandpay.netlify.app").replace(/\/$/, "");
  const r = await npFetch("/invoice", { method: "POST", body: JSON.stringify({
    price_amount: Number(minorToDecimal(p.amountMinor)), price_currency: "usd", order_id: p.orderId, order_description: p.description,
    ipn_callback_url: `${ipnBase}/api/webhooks/nowpayments`, success_url: `${p.site}/#wallet`, cancel_url: `${p.site}/#wallet`, is_fee_paid_by_user: false,
  }) });
  if (!r.ok || !r.data?.id || !r.data?.invoice_url) throw new Error(r.data?.message || `NOWPayments HTTP ${r.status}`);
  return { invoiceId: String(r.data.id), invoiceUrl: String(r.data.invoice_url) };
}

const sortKeys = (v: any): any => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.keys(v).sort().reduce((o: any, k) => ((o[k] = sortKeys(v[k])), o), {}) : v;
export function verifyIpn(sig: string | null, body: any): boolean {
  const s = npConfig().ipnSecret;
  if (!s || !sig || !/^[0-9a-f]{128}$/i.test(sig)) return false;
  const a = Buffer.from(createHmac("sha512", s).update(JSON.stringify(sortKeys(body))).digest("hex"), "hex"), b = Buffer.from(sig, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function getPayment(id: string) {
  const r = await npFetch(`/payment/${encodeURIComponent(id)}`);
  if (!r.ok || !r.data?.payment_id) throw new Error(`NOWPayments lookup failed (HTTP ${r.status})`);
  return r.data;
}

/** Applies the authoritative NOWPayments payment to its coin order. Idempotent (row lock + status check). */
export async function applyNowPayment(p: any, source: string): Promise<string> {
  const orderId = String(p.order_id || "");
  const status = String(p.payment_status || "");
  const [o0] = await db.select().from(coinOrders).where(eq(coinOrders.id, orderId)).catch(() => []);
  if (!o0 || o0.provider !== NOWPAYMENTS) { await audit(null, { action: "nowpayments_unmatched", entityType: "nowpayments_payment", entityId: String(p.payment_id), details: { orderId, status } }); return "unmatched"; }
  if (status === "refunded") return (await reverseCoinOrder(o0.id, `NOWPayments refund ${p.payment_id}`, null)).result;
  return db.transaction(async (tx) => {
    const [o] = await tx.select().from(coinOrders).where(eq(coinOrders.id, orderId)).for("update");
    const now = new Date();
    if (o.status === "paid") return "duplicate";
    if (status === "finished") {
      const price = parseDecimalToMinor(String(p.price_amount));
      if (String(p.price_currency).toLowerCase() !== "usd" || price !== o.amountMinor) {
        await tx.update(coinOrders).set({ status: "review", failureReason: `Amount/currency mismatch: ${p.price_amount} ${p.price_currency}`, updatedAt: now }).where(eq(coinOrders.id, o.id));
        await audit(tx, { action: "nowpayments_mismatch_hold", entityType: "coin_order", entityId: o.id, details: { payment: p.payment_id, price: p.price_amount, currency: p.price_currency } });
        return "mismatch_hold";
      }
      if (!["created", "pending", "failed"].includes(o.status)) return "needs_review";
      await lockCoinBalance(tx, o.userId);
      await moveCoins(tx, { userId: o.userId, delta: o.coins, kind: "coin_purchase", memo: `${o.coins} IP Coins purchased · NOWPayments ${p.payment_id} (${p.pay_currency})${o.testMode ? " (TEST)" : ""}`, depositId: o.id });
      await tx.update(coinOrders).set({ status: "paid", paidAt: now, updatedAt: now, failureReason: null, providerTransactionId: String(p.payment_id), providerResponse: `${status}:${p.pay_currency}:${p.actually_paid}`, providerFeeMinor: Math.round((o.amountMinor * npConfig().feeBps) / 10_000) }).where(eq(coinOrders.id, o.id));
      await audit(tx, { action: "coin_order_paid", entityType: "coin_order", entityId: o.id, details: { source, provider: NOWPAYMENTS, payment: p.payment_id, coins: o.coins, testMode: o.testMode } });
      return "credited";
    }
    if (status === "partially_paid") {
      await tx.update(coinOrders).set({ status: "review", failureReason: `Partially paid: ${p.actually_paid} ${p.pay_currency}`, providerResponse: status, updatedAt: now }).where(eq(coinOrders.id, o.id));
      await audit(tx, { action: "nowpayments_partial", entityType: "coin_order", entityId: o.id, details: { payment: p.payment_id } });
      return "partial_review";
    }
    if (status === "failed" || status === "expired") {
      await tx.update(coinOrders).set({ status: "failed", failureReason: `NOWPayments: ${status}`, providerResponse: status, updatedAt: now }).where(eq(coinOrders.id, o.id));
      return status;
    }
    await tx.update(coinOrders).set({ status: "pending", providerResponse: status, updatedAt: now }).where(eq(coinOrders.id, o.id));
    return "pending";
  });
}
