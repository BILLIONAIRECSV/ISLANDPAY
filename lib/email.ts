import { Resend } from "resend";
import { db, emailEvents } from "../db/index.js";
import { formatMoney } from "./money.js";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const site = () => (process.env.SITE_URL || process.env.URL || "https://islandpay.netlify.app").replace(/\/$/, "");
// Island Pay's main inbox: receives every admin alert (new signups, bank transfers to confirm, deposits,
// failures) and customer replies. ADMIN_EMAIL (comma-separated) can add more addresses.
export const MAIN_EMAIL = "islandpayonline@gmail.com";
export const adminEmails = () =>
  Array.from(new Set([MAIN_EMAIL, ...(process.env.ADMIN_EMAIL || "").split(",")].map((s) => s.trim().toLowerCase()).filter(Boolean)));

type Row = [string, string];
function layout(title: string, intro: string, rows: Row[] = [], cta?: { label: string; href: string }, footnote?: string) {
  const table = rows.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:18px 0">${rows
        .map(([k, v]) => `<tr><td style="padding:10px 0;border-bottom:1px solid #dde8f1;color:#5d7690;font-size:14px">${esc(k)}</td><td style="padding:10px 0;border-bottom:1px solid #dde8f1;text-align:right;font-weight:700;font-size:14px;color:#0b2540">${esc(v)}</td></tr>`)
        .join("")}</table>`
    : "";
  const button = cta
    ? `<a href="${esc(cta.href)}" style="display:inline-block;background:#0a66b2;background:linear-gradient(135deg,#0a66b2,#19c3d6);color:#fff;text-decoration:none;font-weight:800;padding:14px 26px;border-radius:12px">${esc(cta.label)}</a>`
    : "";
  return `<!doctype html><html><body style="margin:0;background:#eaf3fb;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0b2540">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:20px;overflow:hidden">
<tr><td align="center" style="background:#06223d;background:linear-gradient(160deg,#06223d,#0a66b2 70%,#19c3d6);padding:26px">
<img src="${site()}/icons/icon-192.png" width="96" height="96" alt="Island Pay" style="display:block;border-radius:20px"></td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 10px;font-size:22px">${esc(title)}</h1>
<p style="margin:0;color:#3d5670;font-size:15px;line-height:1.55">${intro}</p>${table}${button}
${footnote ? `<p style="margin:20px 0 0;color:#5d7690;font-size:12px;line-height:1.5">${footnote}</p>` : ""}
</td></tr>
<tr><td style="background:#f2f7fb;padding:16px 28px;color:#5d7690;font-size:11px;line-height:1.5">Island Pay · Pay · Shop · Book · Enjoy<br>Island Pay will never ask for your password, private keys or recovery phrases by email.<br>Questions? Contact us at <a href="mailto:${MAIN_EMAIL}" style="color:#0a66b2">${MAIN_EMAIL}</a></td></tr>
</table></td></tr></table></body></html>`;
}

export type DepositInfo = {
  id: string; email: string; currency: string; grossMinor: number; companyFeeMinor: number; customerCreditMinor: number;
  providerOrderId?: string | null; succeededAt?: Date | string | null; createdAt?: Date | string | null; failureReason?: string | null;
};
const when = (d?: Date | string | null) => new Date(d ?? Date.now()).toUTCString();
const depositRows = (d: DepositInfo): Row[] => [
  ["Reference", d.id],
  ["Provider reference", d.providerOrderId || "—"],
  ["Deposit amount", formatMoney(d.grossMinor, d.currency)],
  ["Island Pay fee (8.88%)", formatMoney(d.companyFeeMinor, d.currency)],
  ["Credits (91.12%)", formatMoney(d.customerCreditMinor, d.currency)],
  ["Currency", d.currency],
  ["Date (UTC)", when(d.succeededAt ?? d.createdAt)],
];

export const templates = {
  welcome: (p: { name?: string }) => ({
    subject: "Welcome to Island Pay",
    html: layout(`Welcome${p.name ? ", " + esc(p.name) : ""}!`, "Your Island Pay account has been created. Please confirm your email address using the separate verification email we sent, then log in to buy credits and view your balance.", [], { label: "Open Island Pay", href: site() }),
  }),
  depositSucceeded: (d: DepositInfo) => ({
    subject: `Credits added: ${formatMoney(d.customerCreditMinor, d.currency)} · Island Pay receipt`,
    html: layout("Payment confirmed — credits added", "Your payment was confirmed by our payment provider and the credits below have been added to your Island Pay balance. This email is your transaction receipt.", depositRows(d), { label: "View receipt", href: `${site()}/#receipt/${d.id}` }),
  }),
  depositFailed: (d: DepositInfo) => ({
    subject: "Your Island Pay payment was not completed",
    html: layout("Payment not completed", "Your payment was not completed, so no credits were added and no Island Pay fee was charged.", [...depositRows(d).filter(([k]) => !k.startsWith("Credits") && !k.startsWith("Island")), ["Reason", d.failureReason || "Declined, cancelled or expired by the payment provider"]], { label: "Try again", href: `${site()}/#buy` }),
  }),
  depositReversed: (d: DepositInfo & { kind: string }) => ({
    subject: `Island Pay ${d.kind}: ${formatMoney(d.grossMinor, d.currency)}`,
    html: layout(`Deposit ${esc(d.kind)}`, `A ${esc(d.kind)} was recorded for the deposit below. The related credits were removed from your balance.`, depositRows(d), { label: "View activity", href: `${site()}/#activity` }),
  }),
  adminDeposit: (d: DepositInfo) => ({
    subject: `[Island Pay] New deposit ${formatMoney(d.grossMinor, d.currency)} · revenue ${formatMoney(d.companyFeeMinor, d.currency)}`,
    html: layout("New successful deposit", `Customer ${esc(d.email)} completed a deposit. The 8.88% fee was added to the internal company balance.`, depositRows(d), { label: "Open admin dashboard", href: `${site()}/#admin` }),
  }),
  adminFailed: (d: DepositInfo) => ({
    subject: `[Island Pay] Failed transaction ${d.id.slice(0, 8)}`,
    html: layout("Failed transaction", `A deposit by ${esc(d.email)} failed.`, [...depositRows(d), ["Reason", d.failureReason || "—"]], { label: "Open admin dashboard", href: `${site()}/#admin` }),
  }),
  bankPending: (d: DepositInfo & { bankName: string }) => ({
    subject: `Bank transfer started: ${formatMoney(d.grossMinor, d.currency)} · reference ${d.providerOrderId}`,
    html: layout("We're waiting for your bank transfer", `Thanks! Once your ${esc(d.bankName)} transfer with reference <b>${esc(d.providerOrderId)}</b> arrives, your payment will be confirmed within 0-5 minutes and your IP Coins will be credited to your Island Pay account.`, depositRows(d).filter(([k]) => k !== "Reference"), { label: "View transfer details", href: `${site()}/#receipt/${d.id}` }, "Please include the payment reference in your transfer description so we can match your payment."),
  }),
  bankConfirmed: (d: DepositInfo) => ({
    subject: `IP Coins credited: ${formatMoney(d.customerCreditMinor, d.currency)} · Island Pay receipt`,
    html: layout("Bank transfer confirmed: IP Coins credited", "We received your bank transfer and your IP Coins have been credited to your Island Pay account. This email is your transaction receipt.", depositRows(d), { label: "View receipt", href: `${site()}/#receipt/${d.id}` }),
  }),
  adminSignup: (p: { email: string; name?: string }) => ({
    subject: `[Island Pay] New customer signup: ${p.email}`,
    html: layout("New customer signup", "A new customer created an Island Pay account. They must confirm their email address before they can log in or see bank transfer details.", [["Email", p.email], ["Name", p.name || "—"], ["Date (UTC)", when()]], { label: "Open Island Pay", href: `${site()}/#admin` }),
  }),
  adminBankPending: (d: DepositInfo & { bankName: string }) => ({
    subject: `[Island Pay] Bank transfer to confirm: ${formatMoney(d.grossMinor, d.currency)} · ${d.providerOrderId}`,
    html: layout("New bank transfer to confirm", `Customer ${esc(d.email)} started a ${esc(d.bankName)} transfer. Customers were told it will be confirmed within 0-5 minutes. Check the Aruba Bank receiving account for this reference and amount, then confirm it in Admin → Deposits.`, depositRows(d), { label: "Open admin deposits", href: `${site()}/#admin` }, "Only confirm after the money is visible in the receiving account. Confirming credits the customer's IP Coins immediately."),
  }),
  adminBankMarkedPaid: (d: DepositInfo & { bankName: string }) => ({
    subject: `[Island Pay] Customer says they paid: ${formatMoney(d.grossMinor, d.currency)} · ${d.providerOrderId}`,
    html: layout("Customer marked a bank transfer as paid", `Customer ${esc(d.email)} pressed “I've made the payment” for a ${esc(d.bankName)} transfer with reference <b>${esc(d.providerOrderId)}</b>. Their ${esc(formatMoney(d.customerCreditMinor, d.currency))} in IP Coins now show as <b>pending approval</b> in their account. Check the Aruba Bank receiving account for this reference and amount, then approve it in Admin → Deposits with “Confirm received” to release the IP Coins, or choose “Not received”.`, [["Customer", d.email], ...depositRows(d)], { label: "Verify & approve in admin", href: `${site()}/#admin` }, "Only approve after the money is visible in the receiving account. Approving credits the customer's IP Coins immediately."),
  }),
  bankCancelled: (d: DepositInfo & { bankName: string }) => ({
    subject: `Bank transfer cancelled · reference ${d.providerOrderId}`,
    html: layout("Your bank transfer was cancelled", `You cancelled your ${esc(d.bankName)} transfer with reference <b>${esc(d.providerOrderId)}</b>. No money was taken, no IP Coins were added and no Island Pay fee was charged. Please don't send money using this reference. You can buy credits again at any time.`, depositRows(d).filter(([k]) => !k.startsWith("Credits") && !k.startsWith("Island")), { label: "Buy credits again", href: `${site()}/#buy` }),
  }),
  adminBankCancelled: (d: DepositInfo & { bankName: string }) => ({
    subject: `[Island Pay] Bank transfer cancelled by customer: ${formatMoney(d.grossMinor, d.currency)} · ${d.providerOrderId}`,
    html: layout("Customer cancelled a bank transfer", `Customer ${esc(d.email)} cancelled their ${esc(d.bankName)} transfer with reference <b>${esc(d.providerOrderId)}</b> before sending it. No IP Coins were credited and no fee was recorded. There is nothing to approve. If money with this reference still arrives, contact the customer before taking any action.`, [["Customer", d.email], ...depositRows(d)], { label: "Open admin dashboard", href: `${site()}/#admin` }),
  }),
  fundsAdded: (p: { name?: string | null; amountMinor: number; currency: string; asset: string; network: string; address: string; memo?: string | null; note?: string | null; id: string; date: Date | string }) => ({
    subject: `Funds added: ${formatMoney(p.amountMinor, p.currency)} IP Coins · Island Pay`,
    html: layout(
      "Funds added to your account",
      `${p.name ? "Dear " + esc(p.name) + ", " : ""}<b>${esc(formatMoney(p.amountMinor, p.currency))}</b> in IP Coins has been added to your Island Pay account. You can see it now in your account balance. These funds will also be available in your registered crypto wallet address shown below.${p.note ? `<br><br>${esc(p.note)}` : ""}`,
      [
        ["Amount added", `${formatMoney(p.amountMinor, p.currency)} IP Coins`],
        ["Wallet", `${p.asset} · ${p.network}`],
        ["Wallet address", p.address],
        ...(p.memo ? [["Destination tag", p.memo] as Row] : []),
        ["Reference", p.id],
        ["Date (UTC)", when(p.date)],
      ],
      { label: "View my balance", href: `${site()}/#home` },
      "If you did not expect these funds or the wallet address above is not yours, reply to this email before using them.",
    ),
  }),
  fundsDelivered: (p: { name?: string | null; amountMinor: number; currency: string; asset: string; network: string; address: string; memo?: string | null; txHash?: string | null; id: string; date: Date | string; balanceMinor: number }) => ({
    subject: `Funds delivered to your wallet: ${formatMoney(p.amountMinor, p.currency)} · Island Pay`,
    html: layout(
      "Funds delivered to your crypto wallet",
      `${p.name ? "Dear " + esc(p.name) + ", " : ""}the funds for <b>${esc(formatMoney(p.amountMinor, p.currency))}</b> in IP Coins have been delivered to your registered crypto wallet address shown below. Because you now hold these funds in your external wallet, the same amount of IP Coins has been deducted from your Island Pay account balance.`,
      [
        ["IP Coins deducted", `${formatMoney(p.amountMinor, p.currency)} IP Coins`],
        ["Wallet", `${p.asset} · ${p.network}`],
        ["Wallet address", p.address],
        ...(p.memo ? [["Destination tag", p.memo] as Row] : []),
        ...(p.txHash ? [["Transaction ID / hash", p.txHash] as Row] : []),
        ["Account balance now", `${formatMoney(p.balanceMinor, p.currency)} IP Coins`],
        ["Reference", p.id],
        ["Date (UTC)", when(p.date)],
      ],
      { label: "View my account", href: `${site()}/#home` },
      "If these funds have not arrived in your wallet, reply to this email straight away.",
    ),
  }),
  fundsDeducted: (p: { name?: string | null; amountMinor: number; currency: string; reason: string; id: string; date: Date | string; balanceMinor: number }) => ({
    subject: `IP Coins deducted from your account: ${formatMoney(p.amountMinor, p.currency)} · Island Pay`,
    html: layout(
      "IP Coins deducted from your account",
      `${p.name ? "Dear " + esc(p.name) + ", " : ""}<b>${esc(formatMoney(p.amountMinor, p.currency))}</b> in IP Coins has been deducted from your Island Pay account balance by Island Pay.`,
      [
        ["IP Coins deducted", `${formatMoney(p.amountMinor, p.currency)} IP Coins`],
        ["Reason", p.reason],
        ["Account balance now", `${formatMoney(p.balanceMinor, p.currency)} IP Coins`],
        ["Reference", p.id],
        ["Date (UTC)", when(p.date)],
      ],
      { label: "View my account", href: `${site()}/#home` },
      "If you do not recognise this deduction, reply to this email straight away.",
    ),
  }),
  adminSuspicious: (p: { reason: string; details: Row[] }) => ({
    subject: "[Island Pay] Suspicious transaction alert",
    html: layout("Suspicious transaction alert", esc(p.reason), p.details, { label: "Review now", href: `${site()}/#admin` }, "No funds were credited automatically for mismatched or unverified events."),
  }),
  adminWithdrawal: (p: { status: string; id: string; amountMinor: number; feeMinor: number; currency: string; destination: string; actor: string; reference?: string | null }) => ({
    subject: `[Island Pay] Withdrawal ${p.status}: ${formatMoney(p.amountMinor, p.currency)}`,
    html: layout(`Company withdrawal ${esc(p.status)}`, `Withdrawal action performed by ${esc(p.actor)}.`, [
      ["Withdrawal ID", p.id], ["Amount", formatMoney(p.amountMinor, p.currency)], ["Fee", formatMoney(p.feeMinor, p.currency)],
      ["Destination", p.destination], ["Status", p.status], ["Provider reference", p.reference || "—"], ["Date (UTC)", when()],
    ], { label: "Open admin dashboard", href: `${site()}/#admin` }),
  }),
};

/** Sends via Resend when configured and records every attempt. Never throws. */
export async function sendEmail(to: string | string[], tpl: { subject: string; html: string }, template: string, relatedId?: string) {
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean);
  for (const recipient of recipients) {
    let status = "skipped", providerId: string | null = null, err: string | null = null;
    try {
      if (process.env.RESEND_API_KEY && process.env.EMAIL_FROM) {
        const resend = new Resend(process.env.RESEND_API_KEY);
        const r = await resend.emails.send({ from: process.env.EMAIL_FROM, to: recipient, replyTo: MAIN_EMAIL, subject: tpl.subject, html: tpl.html });
        if (r.error) { status = "failed"; err = r.error.message; } else { status = "sent"; providerId = r.data?.id ?? null; }
      } else {
        err = "Resend is not configured (RESEND_API_KEY / EMAIL_FROM)";
      }
    } catch (e: any) {
      status = "failed"; err = String(e?.message || e);
    }
    try {
      await db.insert(emailEvents).values({ recipient, template, relatedId: relatedId ?? null, status, providerId, error: err });
    } catch (e) {
      console.error("email log failed", e);
    }
  }
}

/**
 * Admin-composed message to one customer. The body is plain text written by the admin; it is
 * HTML-escaped here, blank lines become paragraphs and lines wrapped in **double asterisks** are bold.
 */
export function adminMessageEmail(subject: string, body: string) {
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");
  const paras = body.trim().split(/\n\s*\n/).map((p) => `<p style="margin:0 0 14px;color:#3d5670;font-size:15px;line-height:1.6">${inline(p.trim())}</p>`).join("");
  const html = layout(subject, "", [], undefined).replace(
    '<p style="margin:0;color:#3d5670;font-size:15px;line-height:1.55"></p>',
    paras,
  );
  return { subject, html, text: body.replace(/\*\*(.+?)\*\*/g, "$1") };
}
