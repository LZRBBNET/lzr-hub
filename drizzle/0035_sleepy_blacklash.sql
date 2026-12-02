ALTER TABLE "staff_notify_recipients" ADD COLUMN "team" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "staff_notify_recipients" ADD COLUMN "cities" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "staff_notify_recipients" ADD COLUMN "technicians" jsonb DEFAULT '[]'::jsonb NOT NULL;