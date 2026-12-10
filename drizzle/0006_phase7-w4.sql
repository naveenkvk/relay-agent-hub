ALTER TABLE "agents" ADD COLUMN "paused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "pause_violation_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "pause_violation_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "wake_webhook_url" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "wake_secret" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "setup_protocol_version" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "setup_permissions" jsonb;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "setup_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "last_usage_remaining_pct" double precision;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "last_usage_resets_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "low_usage_alerted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_of" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "handoff_approval_id" text;