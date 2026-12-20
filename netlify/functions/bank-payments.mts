import type { Config, Context } from "@netlify/functions";
import { adminEmails, sendEmail, templates } from "../../lib/email.js";
import { and, eq, gte, like, sql } from "drizzle-orm";
import { db, deposits, profiles } from "../../db/index.js";
import { isEmailVerified, requireUser } from "../../lib/auth.js";
import { assertSameOrigin, error, isUuid, json, readJson } from "../../lib/http.js";
import { parseDecimalToMinor, splitDeposit } from "../../lib/money.js";
import { audit } from "../../lib/audit.js";
import {
  BANK_PROVIDER_PREFIX, bankCurrency, bankFromProvider, bankMaxMinor, bankMinMinor, bankProvider, bankReady, bankTransferInfo, banks, findBank, isBankProvider, newPaymentReference,
} from "../../lib/banks.js";

const MAX_OPEN_PER_DAY = 5;

const config_ = () => ({
  currency: bankCurrency(), feePercent: "8.88", creditPercent: "91.12",
  minMinor: bankMinMinor(), maxMinor: bankMaxMinor(),
  presetsMinor: [5_000, 10_000, 25_000, 50_000, 100_000, 250_000],
  // Account numbers are only revealed to a logged-in customer once a payment reference exists.
  banks: banks().map((b) => ({ code: b.code, name: b.name, fullName: b.fullName, available: bankReady(b), appPaymentLink: b.appPaymentLink, autoVerification: b.autoVerification })),
});

const MARKED_PAID = "customer_marked_paid";
const CANCELLED = "customer_cancelled";

export default async (req: Request, context: Context) => {
  // --- customer confirms they made the transfer: credits show as "pending approval", admins are emailed ---
  const depositId = context.params?.id;
  // --- customer cancels a transfer they have not sent yet (only before tapping "Payment completed") ---
  if (depositId && context.params?.action === "cancel") {
    if (req.method !== "POST") return error(405, "Method not allowed");
    const user = await requireUser();
    if (user instanceof Response) return user;
    const bad = assertSameOrigin(req);
    if (bad) return bad;
    if (!isUuid(depositId)) return error(404, "Not found");
    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    if (!dep || dep.userId !== user.id || !isBankProvider(dep.provider)) return error(404, "Not found");
    if (dep.status !== "pending") return error(409, "This bank transfer is no longer waiting for payment.");
    if (dep.providerStatus === MARKED_PAID) return error(409, "You already told us you made this payment, so it can't be cancelled here. Please contact Island Pay support.");
    const [updated] = await db.update(deposits).set({ status: "failed", providerStatus: CANCELLED, failureReason: "Cancelled by customer before transfer", updatedAt: new Date() })
      .where(and(eq(deposits.id, dep.id), eq(deposits.status, "pending"), sql`${deposits.providerStatus} is distinct from ${MARKED_PAID}`)).returning();
    if (!updated) return error(409, "This bank transfer can no longer be cancelled.");
    await audit(null, { actorId: user.id, actorEmail: user.email, action: "bank_transfer_cancelled_by_customer", entityType: "deposit", entityId: dep.id, details: { reference: dep.providerOrderId, gross: dep.grossMinor } });
    // Tell the customer and the admins, so nobody keeps waiting for (or approving) money under this reference.
    const info = { ...updated, bankName: bankFromProvider(dep.provider)?.name || "Bank" };
    context.waitUntil((async () => {
      await sendEmail(updated.email, templates.bankCancelled(info), "bank_cancelled", dep.id);
      await sendEmail(adminEmails(), templates.adminBankCancelled(info), "admin_bank_cancelled", dep.id);
    })());
    return json({ deposit: { id: updated.id, status: updated.status, providerStatus: updated.providerStatus }, canBuyAgain: true });
  }
  if (depositId) {
    if (req.method !== "POST") return error(405, "Method not allowed");
    const user = await requireUser();
    if (user instanceof Response) return user;
    const bad = assertSameOrigin(req);
    if (bad) return bad;
    if (!isUuid(depositId)) return error(404, "Not found");
    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    if (!dep || dep.userId !== user.id || !isBankProvider(dep.provider)) return error(404, "Not found");
    if (dep.status !== "pending") return error(409, "This bank transfer is no longer waiting for payment.");
    if (dep.providerStatus === MARKED_PAID) return json({ deposit: { id: dep.id, status: dep.status, providerStatus: dep.providerStatus }, alreadyMarked: true });
    // Conditional update so a double tap never sends a second admin email.
    const [updated] = await db.update(deposits).set({ providerStatus: MARKED_PAID, updatedAt: new Date() })
      .where(and(eq(deposits.id, dep.id), eq(deposits.status, "pending"), sql`${deposits.providerStatus} is distinct from ${MARKED_PAID}`)).returning();
    if (!updated) return json({ deposit: { id: dep.id, status: dep.status, providerStatus: MARKED_PAID }, alreadyMarked: true });
    await audit(null, { actorId: user.id, actorEmail: user.email, action: "bank_transfer_marked_paid", entityType: "deposit", entityId: dep.id, details: { reference: dep.providerOrderId, gross: dep.grossMinor, credit: dep.customerCreditMinor } });
    const bank = bankFromProvider(dep.provider);
    context.waitUntil(sendEmail(adminEmails(), templates.adminBankMarkedPaid({ ...updated, bankName: bank?.name || "Bank" }), "admin_bank_marked_paid", dep.id));
    return json({ deposit: { id: updated.id, status: updated.status, providerStatus: updated.providerStatus, customerCreditMinor: updated.customerCreditMinor, currency: updated.currency } });
  }

  // --- public: bank list + quote (fee recalculated again on create) ---
  if (req.method === "GET") {
    const base = config_();
    const amount = new URL(req.url).searchParams.get("amount");
    if (amount == null) return json(base);
    const gross = parseDecimalToMinor(amount);
    if (gross == null) return error(422, "Enter a valid amount with up to 2 decimals.");
    if (gross < base.minMinor || gross > base.maxMinor) return error(422, "Amount is outside the allowed range.", base);
    return json({ ...base, ...splitDeposit(gross), totalPaymentMinor: gross });
  }

  // --- create a pending bank transfer with a unique payment reference ---
  if (req.method === "POST") {
    const user = await requireUser();
    if (user instanceof Response) return user;
    const bad = assertSameOrigin(req);
    if (bad) return bad;
    const body = await readJson(req);
    const bank = findBank(body.bank);
    const grossMinor = Number(body.amountMinor);
    const idempotencyKey = String(body.idempotencyKey || "");
    if (!bank) return error(422, "Please choose your bank.");
    if (!bankReady(bank)) return error(503, `${bank.name} transfers are not available yet. Please choose another bank.`, { code: "bank_not_configured" });
    if (!Number.isSafeInteger(grossMinor)) return error(422, "Invalid amount.");
    if (grossMinor < bankMinMinor() || grossMinor > bankMaxMinor()) return error(422, "Amount is outside the allowed range.");
    if (!isUuid(idempotencyKey)) return error(422, "Missing request key. Refresh and try again.");
    if (body.acceptFee !== true) return error(422, "Please confirm the 8.88% Island Pay fee before continuing.");
    // Bank account details are only given to customers with a verified email address.
    if (!(await isEmailVerified(user.id))) {
      return error(403, "Please verify your email address before paying by bank transfer. Check your inbox for the confirmation link.", { code: "email_not_verified" });
    }

    // Same request repeated (double tap, retry): return the same payment, never a second one.
    const [existing] = await db.select().from(deposits).where(and(eq(deposits.userId, user.id), eq(deposits.idempotencyKey, idempotencyKey)));
    if (existing) {
      // A request key that belongs to a cancelled/closed transfer must never bring that transfer back:
      // tell the app to start a fresh purchase instead.
      if (existing.status !== "pending") return error(409, "That payment request was already closed. Please try again.", { code: "stale_request" });
      return json({ deposit: { id: existing.id }, bankTransfer: bankTransferInfo(existing, true) });
    }

    const [{ open }] = await db.select({ open: sql<number>`count(*)::int` }).from(deposits).where(and(
      eq(deposits.userId, user.id), like(deposits.provider, `${BANK_PROVIDER_PREFIX}%`), eq(deposits.status, "pending"),
      gte(deposits.createdAt, new Date(Date.now() - 24 * 3600 * 1000)),
    ));
    // Cancelled transfers are closed (status "failed"), so they never count towards this limit.
    if (open >= MAX_OPEN_PER_DAY) return error(429, "You have several bank transfers waiting for payment. Cancel the ones you won't send (Activity → Cancel transfer) or wait for those to be confirmed, then try again.", { code: "too_many_open" });

    const currency = bankCurrency();
    const split = splitDeposit(grossMinor); // server-side; client figures are never trusted
    const [profile] = await db.select({ fullName: profiles.fullName }).from(profiles).where(eq(profiles.userId, user.id));
    for (let attempt = 0; attempt < 5; attempt++) {
      const reference = newPaymentReference({ name: profile?.fullName || user.name, email: user.email });
      try {
        const [dep] = await db.insert(deposits).values({
          userId: user.id, email: user.email, provider: bankProvider(bank.code), providerOrderId: reference, idempotencyKey, currency, ...split,
          status: "pending", providerStatus: "awaiting_transfer",
        }).returning();
        await audit(null, { actorId: user.id, actorEmail: user.email, action: "bank_transfer_created", entityType: "deposit", entityId: dep.id, details: { ...split, currency, bank: bank.code, reference } });
        const info = { ...dep, bankName: bank.name };
        context.waitUntil((async () => {
          await sendEmail(dep.email, templates.bankPending(info), "bank_pending", dep.id);
          await sendEmail(adminEmails(), templates.adminBankPending(info), "admin_bank_pending", dep.id);
        })());
        return json({ deposit: { id: dep.id }, bankTransfer: bankTransferInfo(dep, true) }, 201);
      } catch (e: any) {
        const msg = String(e?.message || e) + String(e?.cause?.message || "");
        if (/deposits_idempotency_uq/.test(msg)) {
          const [dup] = await db.select().from(deposits).where(and(eq(deposits.userId, user.id), eq(deposits.idempotencyKey, idempotencyKey)));
          if (dup) return json({ deposit: { id: dup.id }, bankTransfer: bankTransferInfo(dup, true) });
        }
        if (!/deposits_provider_order_uq|duplicate key/.test(msg)) throw e;
        // reference collision: retry with a new one
      }
    }
    return error(500, "Could not create a payment reference. Please try again.");
  }

  return error(405, "Method not allowed");
};

export const config: Config = { path: ["/api/bank-payments", "/api/bank-payments/:id/paid", "/api/bank-payments/:id/cancel"] };
