CREATE TABLE "customer_deductions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"batch_key" text NOT NULL,
	"user_id" text NOT NULL,
	"recipient" text NOT NULL,
	"customer_name" text,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"balance_before_minor" bigint NOT NULL,
	"balance_after_minor" bigint NOT NULL,
	"reason" text NOT NULL,
	"email_status" text DEFAULT 'pending' NOT NULL,
	"deducted_by_id" text NOT NULL,
	"deducted_by_email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_deductions_amount_ck" CHECK ("amount_minor" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_deductions_batch_user_uq" ON "customer_deductions" ("batch_key","user_id");--> statement-breakpoint
CREATE INDEX "customer_deductions_user_idx" ON "customer_deductions" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "customer_deductions_created_idx" ON "customer_deductions" ("created_at");