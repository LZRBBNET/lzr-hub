CREATE TABLE "ai_redirects" (
	"phone" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"city_name" text,
	"first_name" text,
	"invoice_ids" text DEFAULT '' NOT NULL,
	"reason" text NOT NULL,
	"until" text NOT NULL,
	"notified_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "store_attendants" (
	"city_name" text PRIMARY KEY NOT NULL,
	"attendant_name" text NOT NULL,
	"phone" text NOT NULL,
	"updated_by" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
