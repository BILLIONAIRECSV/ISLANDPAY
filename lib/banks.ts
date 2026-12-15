// Local bank transfer ("Pay with Local Bank") configuration.
//
// All three banks pay into the same IslandPay receiving account at Aruba Bank: Aruba Bank customers
// make a same-bank transfer, CMB and RBC customers make a local transfer to another bank in Aruba.
//
// Research (Dec 2026): Aruba Bank, CMB (Caribbean Mercantile Bank) and RBC Royal Bank (Aruba)
// publish no public payment-initiation API, payment deep link or app URL scheme that can open
// their app with transfer details prefilled, and no API to confirm incoming transfers. So every bank
// uses a manual transfer: the customer copies the beneficiary details and reference into their own
// banking app. Deposits stay "pending" because no official API exists to verify the transfer.
// Never add a "verified" path here unless it is backed by an official bank or provider API.
import { randomInt } from "node:crypto";

export type BankCode = "aruba_bank" | "cmb" | "rbc";

export type BankAccount = {
  code: BankCode;
  name: string;
  fullName: string;
  beneficiaryName: string | null;
  accountNumber: string | null;
  // Bank that holds the receiving account, and whether the customer's bank is the same one.
  beneficiaryBank: string;
  sameBank: boolean;
  // Official app deep link / payment link. null = the bank publishes none.
  appPaymentLink: null;
  // Automatic verification through an official API. false = the bank publishes none.
  autoVerification: false;
  // Where the customer can open/install the bank's mobile app (store search for the bank's app).
  appStore: { apple: string; play: string };
};

const store = (term: string) => ({
  apple: `https://apps.apple.com/aw/search?term=${encodeURIComponent(term)}`,
  play: `https://play.google.com/store/search?q=${encodeURIComponent(term)}&c=apps`,
});

const env = (k: string) => (process.env[k] || "").trim() || null;

// Receiving account supplied by the account owner (Aruba Bank). It can be overridden with
// BANK_ARUBA_BANK_BENEFICIARY_NAME / BANK_ARUBA_BANK_ACCOUNT_NUMBER without a code change.
const ARUBA_BANK = "Aruba Bank N.V.";
const receiving = () => ({
  beneficiaryName: env("BANK_ARUBA_BANK_BENEFICIARY_NAME") ?? "CLEARSTYLE BY RM",
  accountNumber: env("BANK_ARUBA_BANK_ACCOUNT_NUMBER") ?? "7509540190",
  beneficiaryBank: ARUBA_BANK,
});

export function banks(): BankAccount[] {
  const r = receiving();
  return [
    { code: "aruba_bank", name: "Aruba Bank", fullName: ARUBA_BANK, ...r, sameBank: true, appPaymentLink: null, autoVerification: false, appStore: store("Aruba Bank") },
    { code: "cmb", name: "CMB", fullName: "Caribbean Mercantile Bank N.V.", ...r, sameBank: false, appPaymentLink: null, autoVerification: false, appStore: store("CMB Aruba") },
    { code: "rbc", name: "RBC Royal Bank", fullName: "RBC Royal Bank (Aruba) N.V.", ...r, sameBank: false, appPaymentLink: null, autoVerification: false, appStore: store("RBC Caribbean") },
  ];
}

export const bankReady = (b: BankAccount) => Boolean(b.beneficiaryName && b.accountNumber);
export const findBank = (code: unknown) => banks().find((b) => b.code === code) ?? null;

export const BANK_PROVIDER_PREFIX = "bank:";
export const bankProvider = (code: BankCode) => `${BANK_PROVIDER_PREFIX}${code}`;
export const isBankProvider = (p: string) => p.startsWith(BANK_PROVIDER_PREFIX);
export const bankFromProvider = (p: string) => (isBankProvider(p) ? findBank(p.slice(BANK_PROVIDER_PREFIX.length)) : null);

// The receiving accounts are held in Aruban florin.
export const bankCurrency = () => (process.env.BANK_DEPOSIT_CURRENCY || "AWG").toUpperCase();
export const bankMinMinor = () => Number(process.env.BANK_MIN_DEPOSIT_MINOR || 2_000); // Afl. 20.00
export const bankMaxMinor = () => Number(process.env.BANK_MAX_DEPOSIT_MINOR || 1_800_000); // Afl. 18,000.00

// Unambiguous alphabet (no 0/O/1/I/L) so customers can type the reference reliably.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
// Format: IP-<first 3 letters/digits of the customer's name, or of their email if no name>-<6 random>,
// e.g. IP-JOH-4K7P9X. The random part keeps every reference unique.
export function newPaymentReference(customer?: { name?: string | null; email?: string | null }) {
  const clean = (v?: string | null) => (v || "").normalize("NFD").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const name = clean(customer?.name);
  let prefix = (name.length >= 3 ? name : clean((customer?.email || "").split("@")[0]) || name).slice(0, 3);
  prefix = prefix.padEnd(3, "X");
  let s = "";
  for (let i = 0; i < 6; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `IP-${prefix}-${s}`;
}

/**
 * Transfer instructions for the owner of a bank deposit. Beneficiary details are only included when
 * `reveal` is true, i.e. the caller is logged in with a verified email address.
 */
export function bankTransferInfo(d: { provider: string; providerOrderId: string | null; grossMinor: number; currency: string }, reveal = false) {
  const b = bankFromProvider(d.provider);
  if (!b) return null;
  return {
    bankCode: b.code, bankName: b.name, bankFullName: b.fullName, sameBank: b.sameBank, detailsHidden: !reveal,
    beneficiaryName: reveal ? b.beneficiaryName : null, accountNumber: reveal ? b.accountNumber : null,
    beneficiaryBank: reveal ? b.beneficiaryBank : null,
    reference: d.providerOrderId, amountMinor: d.grossMinor, currency: d.currency,
    appPaymentLink: b.appPaymentLink, autoVerification: b.autoVerification, appStore: b.appStore,
  };
}
