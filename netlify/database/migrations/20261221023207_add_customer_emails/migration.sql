CREATE TABLE "customer_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"idempotency_key" text NOT NULL,
	"user_id" text NOT NULL,
	"recipient" text NOT NULL,
	"customer_name" text,
	"template" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"content_hash" text NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"provider_id" text,
	"error" text,
	"sent_by_id" text NOT NULL,
	"sent_by_email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_emails_idempotency_uq" ON "customer_emails" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "customer_emails_user_idx" ON "customer_emails" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "customer_emails_created_idx" ON "customer_emails" ("created_at");