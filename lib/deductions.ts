// Admin → Deducts.
// An administrator removes an exact number of IP Coins from each customer they choose. A batch is
// all-or-nothing: every chosen customer's balance is locked, checked and debited in one transaction, with a
// ledger debit (kind "admin_deduction") per customer so balances keep reconciling. A balance never goes
// below zero. The same request key can never deduct twice.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, customerBalances, customerDeductions, ledgerEntries, profiles } from "../db/index.js";
import { audit } from "./audit.js";
import type { AuthUser } from "./auth.js";
import { adminEmails, sendEmail, templates } from "./email.js";
import { listCustomers } from "./customer-emails.js";
import { depositCurrency, formatMoney, parseDecimalToMinor } from "./money.js";
import { isUuid } from "./http.js";
import { sendTracked } from "./wallet-funds.js";

const MAX_CUSTOMERS_PER_BATCH = 200;
type Result = { status: number; body: Record<string, unknown> };
const clean = (v: unknown, max: number) => String(v ?? "").replace(/\r\n?/g, "\n").trim().slice(0, max);

/** Every customer (Identity users, plus anyone holding a balance) with their current IP Coin balance. */
async function customersWithBalances() {
  const currency = depositCurrency();
  const [{ customers }, profs, bals] = await Promise.all([
    listCustomers(),
    db.select().from(profiles),
    db.select().from(customerBalances).where(eq(customerBalances.currency, currency)),
  ]);
  const profById = new Map(profs.map((p) => [p.userId, p]));
  const balById = new Map(bals.map((b) => [b.userId, Number(b.availableMinor)]));
  const byId = new Map(customers.map((c) => [c.userId, c]));
  const ids = new Set([...customers.map((c) => c.userId), ...bals.map((b) => b.userId)]);
  return [...ids].map((userId) => {
    const c = byId.get(userId), p = profById.get(userId);
    return {
      userId, email: (c?.email || p?.email || "").toLowerCase(), name: p?.fullName || c?.name || null,
      availableMinor: balById.get(userId) ?? 0,
    };
  }).filter((c) => c.email).sort((a, b) => a.email.localeCompare(b.email));
}

export async function deductionsOverview() {
  const currency = depositCurrency();
  const [customers, history, [tot]] = await Promise.all([
    customersWithBalances(),
    db.select().from(customerDeductions).orderBy(desc(customerDeductions.createdAt)).limit(300),
    db.select({ n: sql<number>`count(*)::int`, sum: sql<string>`coalesce(sum(${customerDeductions.amountMinor}),0)` }).from(customerDeductions),
  ]);
  return {
    currency, customers, history, totals: { count: Number(tot?.n ?? 0), amountMinor: Number(tot?.sum ?? 0) },
    maxCustomers: MAX_CUSTOMERS_PER_BATCH, deliveryConfigured: Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM),
  };
}

export async function deductFunds(admin: AuthUser, input: Record<string, any>, waitUntil: (p: Promise<unknown>) => void): Promise<Result> {
  const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => ({ status, body: { error, ...extra } });
  const currency = depositCurrency();
  const key = clean(input.idempotencyKey, 100);
  const reason = clean(input.reason, 500);
  const notify = input.notify !== false;
  const rawItems: any[] = Array.isArray(input.items) ? input.items : [];
  if (!isUuid(key)) return fail(422, "Missing request key. Reload the page and try again.");
  if (!rawItems.length) return fail(422, "Choose at least one customer.");
  if (rawItems.length > MAX_CUSTOMERS_PER_BATCH) return fail(422, `Choose at most ${MAX_CUSTOMERS_PER_BATCH} customers at a time.`);
  if (!reason) return fail(422, "Enter a reason for the deduction.");
  if (input.confirm !== true) return fail(422, "Please confirm before deducting IP Coins.");

  const items: { userId: string; amountMinor: number }[] = [];
  for (const it of rawItems) {
    const userId = clean(it?.userId, 200);
    const amountMinor = parseDecimalToMinor(it?.amount);
    if (!userId) return fail(422, "A chosen customer is missing. Reload and try again.");
    if (amountMinor == null || amountMinor <= 0) return fail(422, "Enter an amount greater than zero (up to 2 decimals) for every chosen customer.");
    if (items.some((x) => x.userId === userId)) return fail(422, "A customer was chosen twice.");
    items.push({ userId, amountMinor });
  }
  const ids = items.map((i) => i.userId);

  // Same request again (double click, retry after a network error): never deduct twice.
  const prior = await db.select().from(customerDeductions).where(eq(customerDeductions.batchKey, key));
  if (prior.length) return { status: 200, body: { deductions: prior, duplicate: true } };

  const customers = await customersWithBalances();
  const known = new Map(customers.map((c) => [c.userId, c]));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) return fail(404, "One of the chosen customers was not found. Reload and try again.");

  const out = await db.transaction(async (tx) => {
    // Lock every chosen balance (in a fixed order, so two batches can never deadlock).
    const bals = await tx.select().from(customerBalances)
      .where(and(inArray(customerBalances.userId, ids), eq(customerBalances.currency, currency)))
      .orderBy(asc(customerBalances.userId)).for("update");
    const [dup] = await tx.select({ id: customerDeductions.id }).from(customerDeductions).where(eq(customerDeductions.batchKey, key)).limit(1);
    if (dup) return { duplicate: true } as const;
    const balOf = (id: string) => Number(bals.find((b) => b.userId === id)?.availableMinor ?? 0);
    const short = items.filter((i) => balOf(i.userId) < i.amountMinor)
      .map((i) => ({ userId: i.userId, email: known.get(i.userId)!.email, availableMinor: balOf(i.userId), amountMinor: i.amountMinor }));
    if (short.length) return { short } as const;

    const now = new Date();
    const rows = [];
    for (const i of items) {
      const c = known.get(i.userId)!;
      const before = balOf(i.userId), after = before - i.amountMinor;
      await tx.update(customerBalances).set({ availableMinor: sql`${customerBalances.availableMinor} - ${i.amountMinor}`, updatedAt: now })
        .where(and(eq(customerBalances.userId, i.userId), eq(customerBalances.currency, currency)));
      const [row] = await tx.insert(customerDeductions).values({
        batchKey: key, userId: i.userId, recipient: c.email, customerName: c.name, currency, amountMinor: i.amountMinor,
        balanceBeforeMinor: before, balanceAfterMinor: after, reason, emailStatus: notify ? "pending" : "not_requested",
        deductedById: admin.id, deductedByEmail: admin.email,
      }).returning();
      await tx.insert(ledgerEntries).values({
        userId: i.userId, currency, account: "customer_credit", direction: "debit", kind: "admin_deduction", amountMinor: i.amountMinor,
        memo: `IP Coins deducted by admin ${admin.email} · ${reason.slice(0, 200)} · deduction ${row.id}`,
      });
      await audit(tx, {
        actorId: admin.id, actorEmail: admin.email, action: "customer_funds_deducted", entityType: "customer_deduction", entityId: row.id,
        details: { userId: i.userId, recipient: c.email, amountMinor: i.amountMinor, currency, balanceBeforeMinor: before, balanceAfterMinor: after, reason, batchKey: key },
      });
      rows.push(row);
    }
    return { rows } as const;
  });

  if ("duplicate" in out) {
    const again = await db.select().from(customerDeductions).where(eq(customerDeductions.batchKey, key));
    return { status: 200, body: { deductions: again, duplicate: true } };
  }
  if ("short" in out && out.short) {
    const list = out.short.map((s) => `${s.email} holds ${formatMoney(s.availableMinor, currency)} (asked ${formatMoney(s.amountMinor, currency)})`).join("; ");
    return fail(422, `Not enough IP Coins: ${list}. Nothing was deducted from any customer.`, { short: out.short });
  }

  if (!("rows" in out) || !out.rows) return fail(500, "Unexpected result.");
  // IP Coins are deducted at this point. Email each customer (if asked) and record the outcome.
  const done = [];
  for (const row of out.rows) {
    if (!notify) { done.push(row); continue; }
    let status = "failed";
    try {
      status = await sendTracked(row.recipient, templates.fundsDeducted({
        name: row.customerName, amountMinor: row.amountMinor, currency: row.currency, reason: row.reason, id: row.id, date: row.createdAt, balanceMinor: row.balanceAfterMinor,
      }), "funds_deducted", row.id, `funds-deducted/${row.id}`);
    } catch (e) {
      console.error("deduction email failed", e);
    }
    const [u] = await db.update(customerDeductions).set({ emailStatus: status }).where(eq(customerDeductions.id, row.id)).returning();
    done.push(u ?? row);
  }
  const total = out.rows.reduce((a, r) => a + r.amountMinor, 0);
  waitUntil(sendEmail(adminEmails(), templates.adminSuspicious({
    reason: `${admin.email} deducted IP Coins from ${out.rows.length} customer account(s).`,
    details: [["Customers", out.rows.map((r) => `${r.recipient}: ${formatMoney(r.amountMinor, r.currency)}`).join(", ")], ["Total deducted", formatMoney(total, currency)], ["Reason", reason]],
  }), "admin_funds_deducted", out.rows[0].id));
  return { status: 201, body: { deductions: done, totalMinor: total } };
}

/** The customer's own deductions, for their account view. */
export async function myDeductions(userId: string) {
  const rows = await db.select().from(customerDeductions).where(eq(customerDeductions.userId, userId)).orderBy(desc(customerDeductions.createdAt)).limit(100);
  return rows.map((d) => ({ id: d.id, currency: d.currency, amountMinor: d.amountMinor, reason: d.reason, balanceAfterMinor: d.balanceAfterMinor, createdAt: d.createdAt }));
}
