// Admin → Send Funds.
// An administrator adds IP Coins to the balance of a customer who has saved a crypto wallet, and the
// customer is emailed. The credit is written to customer_balances and the append-only ledger in one
// transaction, so balances keep reconciling. No crypto is sent on-chain from here.
import { Resend } from "resend";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db, customerBalances, customerWallets, emailEvents, ledgerEntries, profiles, walletFundTransfers } from "../db/index.js";
import { audit } from "./audit.js";
import type { AuthUser } from "./auth.js";
import { adminEmails, MAIN_EMAIL, sendEmail, templates } from "./email.js";
import { NETWORK_NAMES } from "./crypto-wallets.js";
import { listCustomers } from "./customer-emails.js";
import { depositCurrency, formatMoney, parseDecimalToMinor } from "./money.js";
import { isUuid } from "./http.js";

export const maxFundsMinor = () => Number(process.env.MAX_ADMIN_FUNDS_MINOR || 100_000_000); // $1,000,000.00

/** The IP Coin ledger fund admins send from: 400,000,000 IP Coins (amounts are in minor units, 2 decimals). */
export const LEDGER_FUND_TOTAL_MINOR = 40_000_000_000;

/** Total already sent from the ledger fund (every admin credit to a customer). */
async function ledgerFundSentMinor(q: Pick<typeof db, "select"> = db) {
  const [r] = await q.select({ n: sql<string>`coalesce(sum(${walletFundTransfers.amountMinor}), 0)` }).from(walletFundTransfers);
  return Number(r?.n ?? 0);
}

export async function ledgerFund() {
  const sentMinor = await ledgerFundSentMinor();
  return { totalMinor: LEDGER_FUND_TOTAL_MINOR, sentMinor, remainingMinor: Math.max(0, LEDGER_FUND_TOTAL_MINOR - sentMinor) };
}

/** Customers who have saved at least one crypto wallet, with their wallets and balance. */
export async function fundsOverview() {
  const currency = depositCurrency();
  const wallets = await db.select().from(customerWallets).orderBy(desc(customerWallets.updatedAt));
  const ids = [...new Set(wallets.map((w) => w.userId))];
  const { customers } = await listCustomers();
  const byId = new Map(customers.map((c) => [c.userId, c]));
  const profs = ids.length ? await db.select().from(profiles).where(inArray(profiles.userId, ids)) : [];
  const profById = new Map(profs.map((p) => [p.userId, p]));
  const bals = ids.length ? await db.select().from(customerBalances).where(inArray(customerBalances.userId, ids)) : [];
  const transfers = await db.select().from(walletFundTransfers).orderBy(desc(walletFundTransfers.createdAt)).limit(300);

  const list = ids.map((userId) => {
    const c = byId.get(userId), p = profById.get(userId);
    const email = (c?.email || p?.email || "").toLowerCase();
    return {
      userId, email, name: c?.name || p?.fullName || null, confirmed: c ? c.confirmed : true,
      availableMinor: Number(bals.find((b) => b.userId === userId && b.currency === currency)?.availableMinor ?? 0),
      wallets: wallets.filter((w) => w.userId === userId).map((w) => ({
        id: w.id, asset: w.asset, network: w.network, networkName: NETWORK_NAMES[w.network] ?? w.network, address: w.address, memo: w.memo,
      })),
    };
  }).filter((c) => c.email).sort((a, b) => a.email.localeCompare(b.email));

  return {
    currency, maxMinor: maxFundsMinor(), customers: list, transfers, ledgerFund: await ledgerFund(),
    deliveryConfigured: Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM),
  };
}

type Result = { status: number; body: Record<string, unknown> };
const clean = (v: unknown, max: number) => String(v ?? "").replace(/\r\n?/g, "\n").trim().slice(0, max);

export async function sendFunds(admin: AuthUser, input: Record<string, any>, waitUntil: (p: Promise<unknown>) => void): Promise<Result> {
  const fail = (status: number, error: string) => ({ status, body: { error } });
  const userId = clean(input.userId, 200);
  const key = clean(input.idempotencyKey, 100);
  const walletId = clean(input.walletId, 100);
  const note = clean(input.note, 1000) || null;
  const amountMinor = parseDecimalToMinor(input.amount);
  const currency = depositCurrency();
  if (!userId) return fail(422, "Choose a customer.");
  if (!isUuid(walletId)) return fail(422, "Choose the customer's crypto wallet.");
  if (amountMinor == null || amountMinor <= 0) return fail(422, "Enter an amount greater than zero (up to 2 decimals).");
  if (amountMinor > maxFundsMinor()) return fail(422, `The maximum per transfer is ${formatMoney(maxFundsMinor(), currency)}.`);
  if (!isUuid(key)) return fail(422, "Missing request key. Reload the page and try again.");
  if (input.confirm !== true) return fail(422, "Please confirm before sending funds.");

  // Same request again (double click, retry after a network error): never credit twice.
  const [prior] = await db.select().from(walletFundTransfers).where(eq(walletFundTransfers.idempotencyKey, key));
  if (prior) return { status: 200, body: { transfer: prior, duplicate: true } };

  // The wallet must belong to this customer; the email address comes from the server, never the browser.
  const [wallet] = await db.select().from(customerWallets).where(eq(customerWallets.id, walletId));
  if (!wallet || wallet.userId !== userId) return fail(404, "That wallet does not belong to this customer. Reload and try again.");
  const { customers } = await listCustomers();
  const c = customers.find((x) => x.userId === userId);
  const [p] = await db.select().from(profiles).where(eq(profiles.userId, userId));
  const email = (c?.email || p?.email || "").toLowerCase();
  if (!email) return fail(404, "This customer was not found.");
  const name = p?.fullName || c?.name || null;

  const out = await db.transaction(async (tx) => {
    // One send at a time, so two admins can never overdraw the ledger fund together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('island_pay_ledger_fund'))`);
    const [dup] = await tx.select({ id: walletFundTransfers.id }).from(walletFundTransfers).where(eq(walletFundTransfers.idempotencyKey, key));
    if (dup) return null;
    const remaining = LEDGER_FUND_TOTAL_MINOR - (await ledgerFundSentMinor(tx));
    if (amountMinor > remaining) return { overdraw: Math.max(0, remaining) } as const;
    const [row] = await tx.insert(walletFundTransfers).values({
      idempotencyKey: key, userId, recipient: email, customerName: name, currency, amountMinor,
      walletId: wallet.id, walletAsset: wallet.asset, walletNetwork: wallet.network, walletAddress: wallet.address, walletMemo: wallet.memo,
      note, sentById: admin.id, sentByEmail: admin.email,
    }).onConflictDoNothing().returning();
    if (!row) return null; // a concurrent request with the same key won
    const now = new Date();
    await tx.insert(customerBalances).values({ userId, currency, availableMinor: amountMinor })
      .onConflictDoUpdate({ target: [customerBalances.userId, customerBalances.currency], set: { availableMinor: sql`${customerBalances.availableMinor} + ${amountMinor}`, updatedAt: now } });
    await tx.insert(ledgerEntries).values({
      userId, currency, account: "customer_credit", direction: "credit", kind: "admin_credit", amountMinor,
      memo: `IP Coins sent by admin ${admin.email} · ${wallet.asset} ${wallet.network} wallet · transfer ${row.id}`,
    });
    await audit(tx, {
      actorId: admin.id, actorEmail: admin.email, action: "customer_funds_sent", entityType: "wallet_fund_transfer", entityId: row.id,
      details: { userId, recipient: email, amountMinor, currency, wallet: { asset: wallet.asset, network: wallet.network, address: wallet.address }, note },
    });
    return row;
  });
  if (out && "overdraw" in out) {
    return fail(422, `The ledger fund only has ${(out.overdraw / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })} IP Coins left.`);
  }
  if (!out) {
    const [again] = await db.select().from(walletFundTransfers).where(eq(walletFundTransfers.idempotencyKey, key));
    return { status: 200, body: { transfer: again, duplicate: true } };
  }

  // Funds are credited at this point. Email the customer, then record the outcome on the transfer.
  const transfer = await emailCustomer(out);
  waitUntil(sendEmail(adminEmails(), templates.adminSuspicious({
    reason: `IP Coins were added to a customer's account by ${admin.email}.`,
    details: [["Customer", email], ["Amount", formatMoney(amountMinor, currency)], ["Wallet", `${wallet.asset} · ${wallet.network} · ${wallet.address}`], ["Transfer", out.id]],
  }), "admin_funds_sent", out.id));
  return { status: 201, body: { transfer, ledgerFund: await ledgerFund() } };
}

async function emailCustomer(t: typeof walletFundTransfers.$inferSelect) {
  let status = "skipped", providerId: string | null = null, err: string | null = null;
  try {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
      err = "Email delivery is not configured (RESEND_API_KEY / EMAIL_FROM).";
    } else {
      const tpl = templates.fundsAdded({
        name: t.customerName, amountMinor: t.amountMinor, currency: t.currency, asset: t.walletAsset,
        network: NETWORK_NAMES[t.walletNetwork] ?? t.walletNetwork, address: t.walletAddress, memo: t.walletMemo, note: t.note, id: t.id, date: t.createdAt,
      });
      const resend = new Resend(process.env.RESEND_API_KEY);
      const r = await resend.emails.send(
        { from: process.env.EMAIL_FROM, to: t.recipient, replyTo: MAIN_EMAIL, subject: tpl.subject, html: tpl.html },
        { idempotencyKey: `funds-added/${t.id}` },
      );
      if (r.error) { status = "failed"; err = r.error.message; } else { status = "sent"; providerId = r.data?.id ?? null; }
    }
  } catch (e: any) {
    status = "failed"; err = String(e?.message || e).slice(0, 500);
  }
  try {
    await db.insert(emailEvents).values({ recipient: t.recipient, template: "funds_added", relatedId: t.id, status, providerId, error: err });
  } catch (e) {
    console.error("email log failed", e);
  }
  const [done] = await db.update(walletFundTransfers).set({ emailStatus: status, emailProviderId: providerId, emailError: err, emailedAt: new Date() })
    .where(eq(walletFundTransfers.id, t.id)).returning();
  return done ?? t;
}

/** Re-sends the "funds added" email for a transfer whose email failed. Never credits again. */
export async function resendFundsEmail(admin: AuthUser, id: string): Promise<Result> {
  const [t] = await db.select().from(walletFundTransfers).where(eq(walletFundTransfers.id, id));
  if (!t) return { status: 404, body: { error: "Transfer not found." } };
  if (t.emailStatus === "sent") return { status: 409, body: { error: "The email for this transfer was already delivered." } };
  const done = await emailCustomer(t);
  await audit(null, { actorId: admin.id, actorEmail: admin.email, action: `customer_funds_email_${done.emailStatus}`, entityType: "wallet_fund_transfer", entityId: t.id, details: { recipient: t.recipient, error: done.emailError } });
  return { status: 200, body: { transfer: done } };
}

/**
 * Admin confirms the customer received the crypto for a transfer in their external wallet. The transfer's
 * IP Coins are then deducted from the customer's balance with a ledger debit (kind "wallet_payout"), so
 * balances keep reconciling with the ledger. Each transfer can be deducted once only. The ledger fund is
 * not refilled: those IP Coins left Island Pay to the customer's wallet.
 */
export async function markFundsDelivered(admin: AuthUser, id: string, input: Record<string, any>, waitUntil: (p: Promise<unknown>) => void): Promise<Result> {
  const fail = (status: number, error: string) => ({ status, body: { error } });
  if (input.confirm !== true) return fail(422, "Please confirm before deducting the IP Coins.");
  const txHash = clean(input.txHash, 200) || null;

  const out = await db.transaction(async (tx) => {
    const [t] = await tx.select().from(walletFundTransfers).where(eq(walletFundTransfers.id, id)).for("update");
    if (!t) return { error: fail(404, "Transfer not found.") };
    if (t.status === "delivered") return { duplicate: t };
    if (t.status !== "credited") return { error: fail(409, `This transfer is ${t.status} and cannot be marked as received.`) };
    const now = new Date();
    // Atomic: only deducts when the customer still holds enough IP Coins, so a balance never goes negative.
    const [bal] = await tx.update(customerBalances)
      .set({ availableMinor: sql`${customerBalances.availableMinor} - ${t.amountMinor}`, updatedAt: now })
      .where(and(eq(customerBalances.userId, t.userId), eq(customerBalances.currency, t.currency), gte(customerBalances.availableMinor, t.amountMinor)))
      .returning();
    if (!bal) {
      const [cur] = await tx.select().from(customerBalances).where(and(eq(customerBalances.userId, t.userId), eq(customerBalances.currency, t.currency)));
      return { error: fail(422, `The customer only has ${formatMoney(Number(cur?.availableMinor ?? 0), t.currency)} IP Coins, less than the ${formatMoney(t.amountMinor, t.currency)} to deduct. Nothing was deducted.`) };
    }
    const [row] = await tx.update(walletFundTransfers).set({
      status: "delivered", deliveredAt: now, deliveredById: admin.id, deliveredByEmail: admin.email, deliveryTxHash: txHash,
    }).where(eq(walletFundTransfers.id, t.id)).returning();
    await tx.insert(ledgerEntries).values({
      userId: t.userId, currency: t.currency, account: "customer_credit", direction: "debit", kind: "wallet_payout", amountMinor: t.amountMinor,
      memo: `Received in external ${t.walletAsset} ${t.walletNetwork} wallet · confirmed by admin ${admin.email} · transfer ${t.id}${txHash ? ` · tx ${txHash}` : ""}`,
    });
    await audit(tx, {
      actorId: admin.id, actorEmail: admin.email, action: "customer_funds_delivered", entityType: "wallet_fund_transfer", entityId: t.id,
      details: { userId: t.userId, recipient: t.recipient, amountMinor: t.amountMinor, currency: t.currency, txHash, balanceAfterMinor: Number(bal.availableMinor), wallet: { asset: t.walletAsset, network: t.walletNetwork, address: t.walletAddress } },
    });
    return { row, balanceMinor: Number(bal.availableMinor) };
  });
  if ("error" in out && out.error) return out.error;
  if ("duplicate" in out && out.duplicate) return { status: 200, body: { transfer: out.duplicate, duplicate: true } };
  const { row, balanceMinor } = out as { row: typeof walletFundTransfers.$inferSelect; balanceMinor: number };

  // IP Coins are deducted at this point. Email the customer and record the outcome.
  let status = "skipped";
  try {
    const tpl = templates.fundsDelivered({
      name: row.customerName, amountMinor: row.amountMinor, currency: row.currency, asset: row.walletAsset,
      network: NETWORK_NAMES[row.walletNetwork] ?? row.walletNetwork, address: row.walletAddress, memo: row.walletMemo,
      txHash: row.deliveryTxHash, id: row.id, date: row.deliveredAt ?? new Date(), balanceMinor,
    });
    status = await sendTracked(row.recipient, tpl, "funds_delivered", row.id, `funds-delivered/${row.id}`);
  } catch (e) {
    console.error("delivery email failed", e);
    status = "failed";
  }
  const [done] = await db.update(walletFundTransfers).set({ deliveryEmailStatus: status }).where(eq(walletFundTransfers.id, row.id)).returning();
  waitUntil(sendEmail(adminEmails(), templates.adminSuspicious({
    reason: `${admin.email} confirmed a customer received funds in their external wallet. The IP Coins were deducted from the customer's balance.`,
    details: [["Customer", row.recipient], ["IP Coins deducted", formatMoney(row.amountMinor, row.currency)], ["Wallet", `${row.walletAsset} · ${row.walletNetwork} · ${row.walletAddress}`], ["Transaction", row.deliveryTxHash || "—"], ["Transfer", row.id]],
  }), "admin_funds_delivered", row.id));
  return { status: 200, body: { transfer: done ?? row, balanceMinor } };
}

/** Sends one email through Resend with an idempotency key and logs the attempt. Returns sent | failed | skipped. */
export async function sendTracked(to: string, tpl: { subject: string; html: string }, template: string, relatedId: string, key: string) {
  let status = "skipped", providerId: string | null = null, err: string | null = null;
  try {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
      err = "Email delivery is not configured (RESEND_API_KEY / EMAIL_FROM).";
    } else {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const r = await resend.emails.send({ from: process.env.EMAIL_FROM, to, replyTo: MAIN_EMAIL, subject: tpl.subject, html: tpl.html }, { idempotencyKey: key });
      if (r.error) { status = "failed"; err = r.error.message; } else { status = "sent"; providerId = r.data?.id ?? null; }
    }
  } catch (e: any) {
    status = "failed"; err = String(e?.message || e).slice(0, 500);
  }
  try {
    await db.insert(emailEvents).values({ recipient: to, template, relatedId, status, providerId, error: err });
  } catch (e) {
    console.error("email log failed", e);
  }
  return status;
}

/** The customer's own fund transfers, for their account view. */
export async function myFundTransfers(userId: string) {
  const rows = await db.select().from(walletFundTransfers).where(eq(walletFundTransfers.userId, userId)).orderBy(desc(walletFundTransfers.createdAt)).limit(100);
  return rows.map((t) => ({
    id: t.id, currency: t.currency, amountMinor: t.amountMinor, asset: t.walletAsset, network: t.walletNetwork,
    networkName: NETWORK_NAMES[t.walletNetwork] ?? t.walletNetwork, address: t.walletAddress, note: t.note, createdAt: t.createdAt,
    status: t.status, deliveredAt: t.deliveredAt, deliveryTxHash: t.deliveryTxHash,
  }));
}
