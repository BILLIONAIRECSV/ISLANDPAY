// Admin → Customer Email Notifications.
// Sends one admin-approved message to one registered customer. This is a notification only: it never
// transfers USDT, changes a balance, touches the ledger or marks a payment as completed.
import { createHash } from "node:crypto";
import { Resend } from "resend";
import { admin as identityAdmin } from "@netlify/identity";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db, customerEmails, customerWallets, emailEvents, profiles } from "../db/index.js";
import { adminMessageEmail, MAIN_EMAIL } from "./email.js";
import { audit } from "./audit.js";
import type { AuthUser } from "./auth.js";

export const NAME_TOKEN = "[Customer Name]";

export const EMAIL_TEMPLATES = [
  {
    id: "wallet_confirmation",
    label: "Wallet registration confirmation",
    subject: "Thank You for Setting Up Your Wallet – Island Pay",
    body: `Dear ${NAME_TOKEN},

Thank you for successfully setting up your cryptocurrency wallet with Island Pay!

We appreciate you choosing Island Pay for your digital payment needs.

Your USDT funds will be sent to your registered wallet address soon. Once the transfer has been completed, you will be able to view your funds directly in your wallet.

Thank you for being part of Island Pay!

Best regards,

**Island Pay Team**
Customer Support
Island Pay`,
  },
  { id: "custom", label: "Blank message", subject: "", body: `Dear ${NAME_TOKEN},\n\n\n\nBest regards,\n\n**Island Pay Team**\nCustomer Support\nIsland Pay` },
];

export type Customer = { userId: string; email: string; name: string | null; confirmed: boolean; joinedAt: string | null; wallets: number };

/** Registered customers from Netlify Identity, with names from their Island Pay profile. */
export async function listCustomers(): Promise<{ customers: Customer[]; source: "identity" | "profiles" }> {
  const profs = await db.select().from(profiles);
  const byId = new Map(profs.map((p) => [p.userId, p]));
  const walletCounts = await db.select({ userId: customerWallets.userId, n: sql<number>`count(*)::int` }).from(customerWallets).groupBy(customerWallets.userId);
  const wallets = new Map(walletCounts.map((w) => [w.userId, Number(w.n)]));

  try {
    const users: Awaited<ReturnType<typeof identityAdmin.listUsers>> = [];
    for (let page = 1; page <= 50; page++) {
      const batch = await identityAdmin.listUsers({ page, perPage: 200 });
      users.push(...batch);
      if (batch.length < 200) break;
    }
    const customers = users.filter((u) => u.email).map((u) => ({
      userId: u.id,
      email: u.email!.toLowerCase(),
      name: byId.get(u.id)?.fullName || u.name || null,
      confirmed: Boolean(u.confirmedAt),
      joinedAt: u.createdAt ?? null,
      wallets: wallets.get(u.id) ?? 0,
    }));
    return { customers: sortCustomers(customers), source: "identity" };
  } catch (e) {
    console.error("identity listUsers failed; falling back to profiles", e);
    const customers = profs.map((p) => ({
      userId: p.userId, email: p.email.toLowerCase(), name: p.fullName, confirmed: true,
      joinedAt: p.createdAt ? new Date(p.createdAt).toISOString() : null, wallets: wallets.get(p.userId) ?? 0,
    }));
    return { customers: sortCustomers(customers), source: "profiles" };
  }
}
const sortCustomers = (c: Customer[]) => c.sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));

/** The customer's registered email and name, resolved on the server (never taken from the browser). */
async function resolveCustomer(userId: string): Promise<{ email: string; name: string | null } | null> {
  const [p] = await db.select().from(profiles).where(eq(profiles.userId, userId));
  try {
    const u = await identityAdmin.getUser(userId);
    if (u?.email) return { email: u.email.toLowerCase(), name: p?.fullName || u.name || null };
  } catch (e) {
    console.error("identity getUser failed", e);
  }
  return p ? { email: p.email.toLowerCase(), name: p.fullName } : null;
}

export async function emailHistory(userId?: string) {
  const q = db.select().from(customerEmails);
  return (userId ? q.where(eq(customerEmails.userId, userId)) : q).orderBy(desc(customerEmails.createdAt)).limit(300);
}

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\r\n?/g, "\n").trim().slice(0, max);
const fillName = (s: string, name: string) => s.split(NAME_TOKEN).join(name);
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

type SendResult = { status: number; body: Record<string, unknown> };

export async function sendCustomerEmail(admin: AuthUser, input: Record<string, any>): Promise<SendResult> {
  const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => ({ status, body: { error, ...extra } });
  const userId = clean(input.userId, 200);
  const key = clean(input.idempotencyKey, 100);
  const template = EMAIL_TEMPLATES.some((t) => t.id === input.template) ? String(input.template) : "custom";
  if (!userId) return fail(422, "Choose a customer.");
  if (!/^[0-9a-f-]{36}$/i.test(key)) return fail(422, "Missing request key. Reload the page and try again.");
  if (input.confirm !== true) return fail(422, "Please confirm before sending.");

  // Same request submitted again (double click, retry after a network error): never send twice.
  const [prior] = await db.select().from(customerEmails).where(eq(customerEmails.idempotencyKey, key));
  if (prior) return { status: 200, body: { email: prior, duplicate: true } };

  const customer = await resolveCustomer(userId);
  if (!customer) return fail(404, "This customer was not found.");
  const name = customer.name?.trim() || "Valued Customer";
  const subject = fillName(clean(input.subject, 200), name).replace(/\n/g, " ");
  const body = fillName(clean(input.body, 10000), name);
  if (!subject) return fail(422, "Enter an email subject.");
  if (body.length < 10) return fail(422, "Enter the email message.");
  const contentHash = createHash("sha256").update(`${customer.email}\n${subject}\n${body}`).digest("hex");

  // Identical message to the same customer recently: require an explicit second confirmation.
  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
  const [same] = await db.select().from(customerEmails).where(and(
    eq(customerEmails.userId, userId), eq(customerEmails.contentHash, contentHash),
    inArray(customerEmails.status, ["sent", "sending"]), gte(customerEmails.createdAt, since),
  )).orderBy(desc(customerEmails.createdAt)).limit(1);
  if (same?.status === "sending" && Date.now() - new Date(same.createdAt).getTime() < 2 * 60 * 1000)
    return fail(409, "This exact email is already being sent to this customer.", { code: "in_progress", previous: same });
  if (same && input.allowDuplicate !== true)
    return fail(409, `This exact email was already sent to ${customer.email} on ${new Date(same.createdAt).toUTCString()}.`, { code: "duplicate", previous: same });

  // Reserve the send first; the unique key stops two concurrent requests from both sending.
  const [row] = await db.insert(customerEmails).values({
    idempotencyKey: key, userId, recipient: customer.email, customerName: customer.name, template, subject, body, contentHash,
    status: "sending", sentById: admin.id, sentByEmail: admin.email,
  }).onConflictDoNothing().returning();
  if (!row) {
    const [again] = await db.select().from(customerEmails).where(eq(customerEmails.idempotencyKey, key));
    return { status: 200, body: { email: again, duplicate: true } };
  }

  let status = "failed", providerId: string | null = null, err: string | null = null;
  try {
    if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
      err = "Email delivery is not configured (RESEND_API_KEY / EMAIL_FROM).";
    } else {
      const msg = adminMessageEmail(subject, body);
      const resend = new Resend(process.env.RESEND_API_KEY);
      const r = await resend.emails.send(
        { from: process.env.EMAIL_FROM, to: customer.email, replyTo: MAIN_EMAIL, subject: msg.subject, html: msg.html, text: msg.text },
        { idempotencyKey: `customer-email/${row.id}` },
      );
      if (r.error) err = r.error.message;
      else { status = "sent"; providerId = r.data?.id ?? null; }
    }
  } catch (e: any) {
    err = String(e?.message || e).slice(0, 500);
  }

  const [done] = await db.update(customerEmails).set({ status, providerId, error: err, completedAt: new Date() })
    .where(eq(customerEmails.id, row.id)).returning();
  try {
    await db.insert(emailEvents).values({ recipient: customer.email, template: `admin_${template}`, relatedId: row.id, status, providerId, error: err });
    await audit(null, { actorId: admin.id, actorEmail: admin.email, action: `customer_email_${status}`, entityType: "customer_email", entityId: row.id, details: { userId, recipient: customer.email, template, subject, error: err } });
  } catch (e) {
    console.error("customer email log failed", e);
  }
  return { status: status === "sent" ? 201 : 502, body: status === "sent" ? { email: done } : { email: done, error: `Email was not delivered: ${err}` } };
}
