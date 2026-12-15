// NOWPayments adapter, built from NOWPayments' published API documentation:
//   POST /v1/invoice              (x-api-key) -> { id, invoice_url, order_id, ... }
//   GET  /v1/payment/{payment_id} (x-api-key) -> authoritative payment status
//   IPN:  x-nowpayments-sig = hex HMAC-SHA512(ipnSecret, JSON.stringify(body with keys sorted recursively))
// Credits are only issued for payments whose looked-up status is "finished".
import { createHmac, timingSafeEqual } from "node:crypto";
import { minorToDecimal, parseDecimalToMinor } from "./money.js";

export const PROVIDER = "nowpayments";
export const WEBHOOK_PATH = "/api/webhooks/nowpayments";

export function nowpaymentsConfig() {
  const env = (process.env.NOWPAYMENTS_ENV || "production").toLowerCase() === "sandbox" ? "sandbox" : "production";
  return {
    env,
    baseUrl: (process.env.NOWPAYMENTS_BASE_URL || (env === "sandbox" ? "https://api-sandbox.nowpayments.io/v1" : "https://api.nowpayments.io/v1")).replace(/\/$/, ""),
    apiKey: process.env.NOWPAYMENTS_API_KEY || "",
    ipnSecret: process.env.NOWPAYMENTS_IPN_SECRET || "",
  };
}

export const checkoutReady = () => { const c = nowpaymentsConfig(); return Boolean(c.apiKey && c.ipnSecret); };
export const webhookReady = checkoutReady;

async function npFetch(path: string, init: RequestInit = {}) {
  const c = nowpaymentsConfig();
  const res = await fetch(`${c.baseUrl}${path}`, {
    ...init,
    headers: { "x-api-key": c.apiKey, "content-type": "application/json", accept: "application/json", ...(init.headers || {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
  return { ok: res.ok, status: res.status, data };
}

export async function createInvoice(p: {
  depositId: string; grossMinor: number; currency: string; ipnUrl: string; successUrl: string; cancelUrl: string;
}) {
  const r = await npFetch("/invoice", {
    method: "POST",
    body: JSON.stringify({
      price_amount: Number(minorToDecimal(p.grossMinor)),
      price_currency: p.currency.toLowerCase(),
      order_id: p.depositId,
      order_description: `Island Pay credits (${minorToDecimal(p.grossMinor)} ${p.currency})`,
      ipn_callback_url: p.ipnUrl,
      success_url: p.successUrl,
      cancel_url: p.cancelUrl,
      is_fixed_rate: true,
    }),
  });
  if (!r.ok || r.data?.id == null || !r.data?.invoice_url) {
    throw new Error(String(r.data?.message || `NOWPayments returned HTTP ${r.status}`));
  }
  return { invoiceId: String(r.data.id), checkoutUrl: String(r.data.invoice_url) };
}

/** Provider-verified payment state, as returned by the NOWPayments API (never taken from a webhook body). */
export type ProviderPayment = {
  id: string; // invoice id; matches deposits.provider_order_id
  paymentId: string; status: string; externalOrderId: string | null; fiat: string; fiatAmountMinor: number | null;
  crypto: string | null; cryptoAmount: string | null; transactionHash: string | null;
};

export const isPaymentId = (s: unknown) => typeof s === "string" && /^\d{1,30}$/.test(s);

export async function getPayment(paymentId: string): Promise<ProviderPayment> {
  if (!isPaymentId(paymentId)) throw new Error("Invalid payment id");
  const r = await npFetch(`/payment/${paymentId}`);
  if (!r.ok || r.data?.payment_id == null) throw new Error(`NOWPayments payment lookup failed (HTTP ${r.status})`);
  const o = r.data;
  return {
    id: o.invoice_id != null ? String(o.invoice_id) : "",
    paymentId: String(o.payment_id),
    status: String(o.payment_status || ""),
    externalOrderId: o.order_id != null ? String(o.order_id) : null,
    fiat: String(o.price_currency || "").toUpperCase(),
    fiatAmountMinor: parseDecimalToMinor(o.price_amount),
    crypto: o.pay_currency ? String(o.pay_currency).toUpperCase() : null,
    cryptoAmount: o.actually_paid != null ? String(o.actually_paid) : o.pay_amount != null ? String(o.pay_amount) : null,
    transactionHash: o.payin_hash ?? null,
  };
}

function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.keys(v).sort().reduce((acc: any, k) => { acc[k] = sortKeys(v[k]); return acc; }, {});
  return v;
}

/** Verifies the IPN x-nowpayments-sig header exactly as documented (timing-safe). */
export function verifyIpnSignature(signature: string | null, payload: unknown): boolean {
  const { ipnSecret } = nowpaymentsConfig();
  if (!signature || !ipnSecret || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  const expected = createHmac("sha512", ipnSecret).update(JSON.stringify(sortKeys(payload))).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(expected, given);
}

/** Maps a NOWPayments payment status to the Island Pay deposit lifecycle. */
export function classifyStatus(status: string): "success" | "failure" | "refund" | "expired" | "pending" {
  switch (status) {
    case "finished": return "success";
    case "failed": return "failure";
    case "refunded": return "refund";
    case "expired": return "expired";
    default: return "pending"; // waiting, confirming, confirmed, sending, partially_paid
  }
}
