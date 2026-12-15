import type { Config } from "@netlify/functions";
import { and, eq } from "drizzle-orm";
import { db, webhookEvents } from "../../db/index.js";
import { NOWPAYMENTS, applyNowPayment, getPayment, npReady, verifyIpn } from "../../lib/nowpayments.js";
import { error, json } from "../../lib/http.js";

/** NOWPayments IPN: HMAC-SHA512 verified, de-duplicated, and the payment is re-fetched from the API before any coins move. */
export default async (req: Request) => {
  if (req.method !== "POST") return error(405, "Method not allowed");
  if (!npReady()) return error(503, "Webhook not configured. No balances were changed.");
  let body: any; try { body = JSON.parse(await req.text()); } catch { return error(400, "Invalid JSON"); }
  if (!verifyIpn(req.headers.get("x-nowpayments-sig"), body)) return error(401, "Invalid signature");
  const eventKey = `${body.payment_id}:${body.payment_status}`;
  await db.insert(webhookEvents).values({ provider: NOWPAYMENTS, eventKey, signatureValid: true, payload: body }).onConflictDoNothing();
  const [evt] = await db.select().from(webhookEvents).where(and(eq(webhookEvents.provider, NOWPAYMENTS), eq(webhookEvents.eventKey, eventKey)));
  if (evt?.processedAt) return json({ ok: true, duplicate: true });
  try {
    const result = await applyNowPayment(await getPayment(String(body.payment_id)), "ipn");
    await db.update(webhookEvents).set({ processedAt: new Date(), result }).where(eq(webhookEvents.id, evt.id));
    return json({ ok: true, result });
  } catch (e: any) {
    await db.update(webhookEvents).set({ result: `error: ${String(e?.message || e).slice(0, 300)}` }).where(eq(webhookEvents.id, evt.id));
    return error(500, "Processing failed; please retry");
  }
};

export const config: Config = { path: "/api/webhooks/nowpayments" };
