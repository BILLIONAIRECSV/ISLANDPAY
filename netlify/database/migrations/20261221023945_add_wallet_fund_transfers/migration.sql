CREATE TABLE "wallet_fund_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"idempotency_key" text NOT NULL,
	"user_id" text NOT NULL,
	"recipient" text NOT NULL,
	"customer_name" text,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"wallet_id" uuid,
	"wallet_asset" text NOT NULL,
	"wallet_network" text NOT NULL,
	"wallet_address" text NOT NULL,
	"wallet_memo" text,
	"note" text,
	"status" text DEFAULT 'credited' NOT NULL,
	"email_status" text DEFAULT 'pending' NOT NULL,
	"email_error" text,
	"email_provider_id" text,
	"sent_by_id" text NOT NULL,
	"sent_by_email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"emailed_at" timestamp with time zone,
	CONSTRAINT "wallet_fund_transfers_amount_ck" CHECK ("amount_minor" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_fund_transfers_idempotency_uq" ON "wallet_fund_transfers" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "wallet_fund_transfers_user_idx" ON "wallet_fund_transfers" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "wallet_fund_transfers_created_idx" ON "wallet_fund_transfers" ("created_at");--> statement-breakpoint
-- Fund transfers are financial history: never deleted.
CREATE TRIGGER wallet_fund_transfers_no_delete BEFORE DELETE ON "wallet_fund_transfers"
  FOR EACH ROW EXECUTE FUNCTION island_pay_block_mutation();
