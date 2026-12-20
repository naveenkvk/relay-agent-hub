ALTER TABLE "agents" ADD COLUMN "trigger_type" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_url" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_secret" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_daily_cap" integer;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_wakes_today" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_wakes_day" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_last_fired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trigger_last_result" text;