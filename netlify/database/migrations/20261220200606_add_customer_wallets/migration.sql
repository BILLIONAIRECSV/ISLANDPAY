CREATE TABLE "customer_wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" text NOT NULL,
	"asset" text NOT NULL,
	"network" text NOT NULL,
	"address" text NOT NULL,
	"memo" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "customer_wallets_user_idx" ON "customer_wallets" ("user_id");--> statement-breakpoint
CREATE INDEX "customer_wallets_asset_idx" ON "customer_wallets" ("asset");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_wallets_unique_uq" ON "customer_wallets" ("user_id","asset","network","address");