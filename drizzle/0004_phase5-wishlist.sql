CREATE TABLE "agent_caps" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"daily_task_cap" integer,
	"daily_usage_cap" integer,
	"cap_notified_on" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approval_rules" (
	"id" serial PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"category" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"actor_agent_id" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"detail" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "category" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "auto_approved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "approval_rule_id" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "replay_of" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "replayed_as" text;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_rules_agent_category_idx" ON "approval_rules" USING btree ("agent_id","category");