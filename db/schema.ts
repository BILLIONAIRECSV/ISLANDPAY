// Island Pay financial schema. All monetary values are integer minor units (e.g. USD cents).
import {
  pgTable, text, bigint, timestamp, uuid, bigserial, jsonb, boolean, primaryKey, index, uniqueIndex, check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const money = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);
const ts = (name: string) => timestamp(name, { withTimezone: true });

// Customer profile (identity lives in Netlify Identity; id = Identity user id).
export const profiles = pgTable("profiles", {
  userId: text("user_id").primaryKey(),
  email: text("email").notNull(),
  fullName: text("full_name"),
  phone: text("phone"),
  country: text("country"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const customerBalances = pgTable("customer_balances", {
  userId: text("user_id").notNull(),
  currency: text("currency").notNull(),
  availableMinor: money("available_minor"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.currency] })]);

// Internal Island Pay company balance. This is a ledger figure, not money already in a bank.
export const companyBalances = pgTable("company_balances", {
  currency: text("currency").primaryKey(),
  earnedMinor: money("earned_minor"),
  reversedMinor: money("reversed_minor"),
  availableMinor: money("available_minor"),
  reservedMinor: money("reserved_minor"),
  withdrawnMinor: money("withdrawn_minor"),
  withdrawalFeesMinor: money("withdrawal_fees_minor"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const deposits = pgTable("deposits", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  email: text("email").notNull(),
  provider: text("provider").notNull(),
  providerOrderId: text("provider_order_id"),
  idempotencyKey: text("idempotency_key").notNull(),
  currency: text("currency").notNull(),
  grossMinor: bigint("gross_minor", { mode: "number" }).notNull(),
  companyFeeMinor: bigint("company_fee_minor", { mode: "number" }).notNull(),
  customerCreditMinor: bigint("customer_credit_minor", { mode: "number" }).notNull(),
  providerFeeMinor: money("provider_fee_minor"),
  // created | pending | succeeded | failed | expired | refunded | reversed | review
  status: text("status").notNull().default("created"),
  providerStatus: text("provider_status"),
  // unsettled | provider_confirmed | settled
  settlementStatus: text("settlement_status").notNull().default("unsettled"),
  checkoutUrl: text("checkout_url"),
  cryptoAsset: text("crypto_asset"),
  cryptoAmount: text("crypto_amount"),
  transactionHash: text("transaction_hash"),
  failureReason: text("failure_reason"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  succeededAt: ts("succeeded_at"),
  reversedAt: ts("reversed_at"),
  // Set when the customer clears this item from their activity list. The record itself is kept.
  hiddenByCustomerAt: ts("hidden_by_customer_at"),
}, (t) => [
  uniqueIndex("deposits_provider_order_uq").on(t.provider, t.providerOrderId),
  uniqueIndex("deposits_idempotency_uq").on(t.userId, t.idempotencyKey),
  index("deposits_user_idx").on(t.userId, t.createdAt),
  check("deposits_split_ck", sql`${t.companyFeeMinor} + ${t.customerCreditMinor} = ${t.grossMinor}`),
  check("deposits_gross_ck", sql`${t.grossMinor} > 0`),
]);

// Append-only double-entry style ledger (update/delete blocked by trigger).
export const ledgerEntries = pgTable("ledger_entries", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  depositId: uuid("deposit_id"),
  withdrawalId: uuid("withdrawal_id"),
  userId: text("user_id"),
  currency: text("currency").notNull(),
  // customer_credit | company_revenue | company_withdrawal | withdrawal_fee
  account: text("account").notNull(),
  direction: text("direction").notNull(), // credit | debit
  kind: text("kind").notNull(), // deposit | reversal | withdrawal | withdrawal_fee
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  memo: text("memo").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  index("ledger_user_idx").on(t.userId),
  index("ledger_deposit_idx").on(t.depositId),
  check("ledger_amount_ck", sql`${t.amountMinor} > 0`),
]);

export const payoutDestinations = pgTable("payout_destinations", {
  id: uuid("id").primaryKey().defaultRandom(),
  type: text("type").notNull(), // bank | crypto
  label: text("label").notNull(),
  currency: text("currency").notNull(),
  beneficiaryName: text("beneficiary_name"),
  bankName: text("bank_name"),
  accountNumber: text("account_number"),
  swift: text("swift"),
  asset: text("asset"),
  network: text("network"),
  address: text("address"),
  createdBy: text("created_by").notNull(),
  verifiedBy: text("verified_by"),
  verifiedAt: ts("verified_at"),
  disabled: boolean("disabled").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const withdrawals = pgTable("withdrawals", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  destinationId: uuid("destination_id").notNull(),
  type: text("type").notNull(),
  currency: text("currency").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  feeMinor: money("fee_minor"),
  // requested | approved | processing | paid | failed | rejected
  status: text("status").notNull().default("requested"),
  requestedBy: text("requested_by").notNull(),
  requestedByEmail: text("requested_by_email"),
  approvedBy: text("approved_by"),
  providerReference: text("provider_reference"),
  failureReason: text("failure_reason"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  completedAt: ts("completed_at"),
}, (t) => [check("withdrawals_amount_ck", sql`${t.amountMinor} > 0`)]);

export const webhookEvents = pgTable("webhook_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  provider: text("provider").notNull(),
  eventKey: text("event_key").notNull(),
  signatureValid: boolean("signature_valid").notNull(),
  payload: jsonb("payload"),
  result: text("result"),
  createdAt: ts("created_at").notNull().defaultNow(),
  processedAt: ts("processed_at"),
}, (t) => [uniqueIndex("webhook_events_key_uq").on(t.provider, t.eventKey)]);

// Append-only audit trail (update/delete blocked by trigger).
export const auditLog = pgTable("audit_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  actorId: text("actor_id"),
  actorEmail: text("actor_email"),
  action: text("action").notNull(),
  entityType: text("entity_type"),
  entityId: text("entity_id"),
  details: jsonb("details"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const emailEvents = pgTable("email_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  recipient: text("recipient").notNull(),
  template: text("template").notNull(),
  relatedId: text("related_id"),
  status: text("status").notNull(), // sent | failed | skipped
  providerId: text("provider_id"),
  error: text("error"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// Customer-owned public receiving wallet addresses (address book only; no keys, no transactions).
export const customerWallets = pgTable("customer_wallets", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  asset: text("asset").notNull(), // USDT | BTC | ETH | USDC | BNB | SOL | XRP | LTC | DOGE | TRX
  network: text("network").notNull(), // e.g. TRC20 | ERC20 | BEP20 | BTC
  address: text("address").notNull(),
  memo: text("memo"), // destination tag (XRP) when the receiving exchange requires one
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  index("customer_wallets_user_idx").on(t.userId),
  index("customer_wallets_asset_idx").on(t.asset),
  uniqueIndex("customer_wallets_unique_uq").on(t.userId, t.asset, t.network, t.address),
]);

// Admin-composed emails to one customer at a time (Admin → Customer Email Notifications).
// Notification only: sending one never moves funds, changes balances or completes a payment.
export const customerEmails = pgTable("customer_emails", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull(),
  userId: text("user_id").notNull(),
  recipient: text("recipient").notNull(),
  customerName: text("customer_name"),
  template: text("template").notNull(), // wallet_confirmation | custom
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  contentHash: text("content_hash").notNull(),
  status: text("status").notNull().default("sending"), // sending | sent | failed
  providerId: text("provider_id"),
  error: text("error"),
  sentById: text("sent_by_id").notNull(),
  sentByEmail: text("sent_by_email").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  completedAt: ts("completed_at"),
}, (t) => [
  uniqueIndex("customer_emails_idempotency_uq").on(t.idempotencyKey),
  index("customer_emails_user_idx").on(t.userId, t.createdAt),
  index("customer_emails_created_idx").on(t.createdAt),
]);

// Admin → Send Funds: IP Coins an administrator adds to a customer's balance for a saved crypto wallet.
// Each row is credited once (ledger entry kind "admin_credit") and the customer is emailed.
export const walletFundTransfers = pgTable("wallet_fund_transfers", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull(),
  userId: text("user_id").notNull(),
  recipient: text("recipient").notNull(),
  customerName: text("customer_name"),
  currency: text("currency").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  walletId: uuid("wallet_id"),
  walletAsset: text("wallet_asset").notNull(),
  walletNetwork: text("wallet_network").notNull(),
  walletAddress: text("wallet_address").notNull(),
  walletMemo: text("wallet_memo"),
  note: text("note"),
  status: text("status").notNull().default("credited"), // credited | delivered
  emailStatus: text("email_status").notNull().default("pending"), // pending | sent | failed | skipped
  emailError: text("email_error"),
  emailProviderId: text("email_provider_id"),
  sentById: text("sent_by_id").notNull(),
  sentByEmail: text("sent_by_email").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  emailedAt: ts("emailed_at"),
  // Set when an admin confirms the customer received the crypto in their external wallet. The IP Coins
  // are then deducted from the customer's balance (ledger entry kind "wallet_payout").
  deliveredAt: ts("delivered_at"),
  deliveredById: text("delivered_by_id"),
  deliveredByEmail: text("delivered_by_email"),
  deliveryTxHash: text("delivery_tx_hash"),
  deliveryEmailStatus: text("delivery_email_status"), // sent | failed | skipped
}, (t) => [
  uniqueIndex("wallet_fund_transfers_idempotency_uq").on(t.idempotencyKey),
  index("wallet_fund_transfers_user_idx").on(t.userId, t.createdAt),
  index("wallet_fund_transfers_created_idx").on(t.createdAt),
  check("wallet_fund_transfers_amount_ck", sql`${t.amountMinor} > 0`),
]);

// Admin → Deducts: IP Coins an administrator removes from chosen customers' balances, each with an exact
// amount. Every row is one customer in one batch; the whole batch is written in one transaction together
// with a ledger debit (kind "admin_deduction") per customer, so balances keep reconciling.
export const customerDeductions = pgTable("customer_deductions", {
  id: uuid("id").primaryKey().defaultRandom(),
  batchKey: text("batch_key").notNull(),
  userId: text("user_id").notNull(),
  recipient: text("recipient").notNull(),
  customerName: text("customer_name"),
  currency: text("currency").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  balanceBeforeMinor: bigint("balance_before_minor", { mode: "number" }).notNull(),
  balanceAfterMinor: bigint("balance_after_minor", { mode: "number" }).notNull(),
  reason: text("reason").notNull(),
  emailStatus: text("email_status").notNull().default("pending"), // pending | sent | failed | skipped | not_requested
  deductedById: text("deducted_by_id").notNull(),
  deductedByEmail: text("deducted_by_email").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("customer_deductions_batch_user_uq").on(t.batchKey, t.userId),
  index("customer_deductions_user_idx").on(t.userId, t.createdAt),
  index("customer_deductions_created_idx").on(t.createdAt),
  check("customer_deductions_amount_ck", sql`${t.amountMinor} > 0`),
]);
