// NOWPayments adapter (primary cryptocurrency gateway), built from NOWPayments' public API docs:
//   POST /v1/invoice              (x-api-key) -> { id, invoice_url, ... }   hosted crypto checkout
//   GET  /v1/payment/{payment_id} (x-api-key) -> authoritative payment status
//   IPN: header x-nowpayments-sig = hex HMAC-SHA512(IPN secret, JSON of body with keys sorted)
// Deposits are keyed by the NOWPayments invoice id. Credits are only issued after the
// payment is re-fetched from the API and its status is "finished".
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq, like } from "drizzle-orm";
import { db, webhookEvents } from "../db/index.js";
import { minorToDecimal, parseDecimalToMinor } from "./money.js";

export const PROVIDER = "nowpayments";

export function nowpaymentsConfig() {
  return {
    baseUrl: (process.env.NOWPAYMENTS_BASE_URL || "https://api.nowpayments.io").replace(/\/$/, ""),
    apiKey: process.env.NOWPAYMENTS_API_KEY || "",
    ipnSecret: process.env.NOWPAYMENTS_IPN_SECRET || "",
    environment: /sandbox/i.test(process.env.NOWPAYMENTS_BASE_URL || "") ? "sandbox" : "production",
    webhookPath: "/api/webhooks/nowpayments",
  };
}

export const cryptoCheckoutReady = () => Boolean(nowpaymentsConfig().apiKey && nowpaymentsConfig().ipnSecret);
export const cryptoWebhookReady = () => Boolean(nowpaymentsConfig().apiKey && nowpaymentsConfig().ipnSecret);

async function npFetch(path: string, init: RequestInit = {}) {
  const c = nowpaymentsConfig();
  const res = await fetch(`${c.baseUrl}/v1${path}`, {
    ...init,
    headers: { "x-api-key": c.apiKey, "content-type": "application/json", accept: "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
  return { ok: res.ok, status: res.status, data };
}

export async function createBuyOrder(p: {
  depositId: string; grossMinor: number; currency: string; successUrl: string; cancelUrl: string; ipnUrl: string;
}) {
  const r = await npFetch("/invoice", {
    method: "POST",
    body: JSON.stringify({
      price_amount: Number(minorToDecimal(p.grossMinor)),
      price_currency: p.currency.toLowerCase(),
      order_id: p.depositId,
      order_description: "Island Pay IP Coin credits",
      ipn_callback_url: p.ipnUrl,
      success_url: p.successUrl,
      cancel_url: p.cancelUrl,
    }),
  });
  if (!r.ok || !r.data?.id || !r.data?.invoice_url) {
    throw new Error(String(r.data?.message || `NOWPayments returned HTTP ${r.status}`));
  }
  return { orderId: String(r.data.id), checkoutUrl: String(r.data.invoice_url), raw: r.data };
}

export type ProviderOrder = {
  id: string; paymentId: string; status: string; externalOrderId: string | null; fiat: string; fiatAmountMinor: number | null;
  processingFeeMinor: number; networkFeeMinor: number; crypto: string | null; cryptoAmount: string | null;
  transactionHash: string | null;
};

/** Authoritative lookup of a NOWPayments payment. `id` is the invoice id the deposit is keyed by. */
export async function getPayment(paymentId: string): Promise<ProviderOrder> {
  const r = await npFetch(`/payment/${encodeURIComponent(paymentId)}`);
  if (!r.ok || !r.data) throw new Error(`NOWPayments payment lookup failed (HTTP ${r.status})`);
  const o = r.data;
  return {
    id: String(o.invoice_id ?? ""),
    paymentId: String(o.payment_id),
    status: String(o.payment_status || ""),
    externalOrderId: o.order_id ?? null,
    fiat: String(o.price_currency || "").toUpperCase(),
    fiatAmountMinor: parseDecimalToMinor(o.price_amount),
    processingFeeMinor: 0, // NOWPayments fees are charged in crypto on the merchant side
    networkFeeMinor: 0,
    crypto: o.pay_currency ? String(o.pay_currency).toUpperCase() : null,
    cryptoAmount: o.actually_paid != null ? String(o.actually_paid) : o.pay_amount != null ? String(o.pay_amount) : null,
    transactionHash: o.payin_hash ?? null,
  };
}

function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

/** Verifies the NOWPayments IPN signature (timing-safe). */
export function verifyIpnSignature(sig: string | null, payload: unknown): boolean {
  const secret = nowpaymentsConfig().ipnSecret;
  if (!sig || !secret || !/^[0-9a-f]+$/i.test(sig)) return false;
  const expected = createHmac("sha512", secret).update(JSON.stringify(sortKeys(payload))).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sig, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Maps a NOWPayments payment status to the Island Pay deposit lifecycle. */
export function classifyStatus(status: string): "success" | "failure" | "refund" | "expired" | "pending" {
  switch (status) {
    case "finished": return "success";
    case "failed": return "failure";
    case "refunded": return "refund";
    case "expired": return "expired";
    default: return "pending"; // waiting, confirming, confirmed, sending, partially_paid (held for review)
  }
}

/** Re-fetches the latest payment for an invoice, using the payment id recorded from a signed IPN. */
export async function refreshInvoice(invoiceId: string): Promise<ProviderOrder | null> {
  const [evt] = await db.select().from(webhookEvents)
    .where(and(eq(webhookEvents.provider, PROVIDER), like(webhookEvents.eventKey, `${invoiceId}:%`)))
    .orderBy(desc(webhookEvents.createdAt)).limit(1);
  const paymentId = evt?.eventKey.split(":")[1];
  return paymentId ? getPayment(paymentId) : null;
}
