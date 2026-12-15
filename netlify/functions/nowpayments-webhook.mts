import type { Config, Context } from "@netlify/functions";
import { and, eq } from "drizzle-orm";
import { db, webhookEvents } from "../../db/index.js";
import { getPayment, isPaymentId, PROVIDER, verifyIpnSignature, webhookReady } from "../../lib/nowpayments.js";
import { applyProviderOrder, runEmails } from "../../lib/ledger.js";
import { error, json } from "../../lib/http.js";

/**
 * NOWPayments IPN webhook. Credits are only issued when:
 *  1. the x-nowpayments-sig HMAC-SHA512 signature verifies against the IPN secret;
 *  2. the payment is re-fetched from the NOWPayments API (the IPN body is never trusted for money);
 *  3. the payment matches our deposit's invoice, order reference, amount and currency;
 *  4. the database transaction succeeds. Duplicate deliveries are ignored (payment_id + status),
 *     and a deposit row is locked so it can be credited at most once.
 */
export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return error(405, "Method not allowed");
  if (!webhookReady()) return error(503, "Webhook not configured. No balances were changed.");

  const raw = await req.text();
  let payload: any;
  try { payload = JSON.parse(raw); } catch { return error(400, "Invalid JSON"); }
  if (!payload || typeof payload !== "object" || !verifyIpnSignature(req.headers.get("x-nowpayments-sig"), payload)) {
    console.warn("Rejected NOWPayments IPN with invalid signature");
    return error(401, "Invalid signature");
  }

  const paymentId = payload.payment_id != null ? String(payload.payment_id) : "";
  const status = typeof payload.payment_status === "string" ? payload.payment_status : "";
  if (!isPaymentId(paymentId) || payload.invoice_id == null) return json({ ok: true, ignored: true });

  const eventKey = `${paymentId}:${status}`;
  await db.insert(webhookEvents).values({ provider: PROVIDER, eventKey, signatureValid: true, payload }).onConflictDoNothing();
  const [evt] = await db.select().from(webhookEvents).where(and(eq(webhookEvents.provider, PROVIDER), eq(webhookEvents.eventKey, eventKey)));
  if (evt?.processedAt) return json({ ok: true, duplicate: true });

  try {
    const payment = await getPayment(paymentId);
    if (payment.id !== String(payload.invoice_id)) throw new Error("Invoice id does not match the provider's payment record");
    const out = await applyProviderOrder(payment, "ipn");
    await db.update(webhookEvents).set({ processedAt: new Date(), result: out.result }).where(eq(webhookEvents.id, evt.id));
    context.waitUntil(runEmails(out.emails));
    return json({ ok: true, result: out.result });
  } catch (e: any) {
    console.error("NOWPayments IPN processing failed", e);
    await db.update(webhookEvents).set({ result: `error: ${String(e?.message || e).slice(0, 300)}` }).where(eq(webhookEvents.id, evt.id));
    return error(500, "Processing failed; please retry"); // NOWPayments retries non-2xx deliveries
  }
};

export const config: Config = { path: "/api/webhooks/nowpayments" };
