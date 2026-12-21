ALTER TABLE "wallet_fund_transfers" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wallet_fund_transfers" ADD COLUMN "delivered_by_id" text;--> statement-breakpoint
ALTER TABLE "wallet_fund_transfers" ADD COLUMN "delivered_by_email" text;--> statement-breakpoint
ALTER TABLE "wallet_fund_transfers" ADD COLUMN "delivery_tx_hash" text;--> statement-breakpoint
ALTER TABLE "wallet_fund_transfers" ADD COLUMN "delivery_email_status" text;