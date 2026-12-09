CREATE TABLE "boss_lease" (
	"id" integer PRIMARY KEY NOT NULL,
	"holder_agent_id" text,
	"lease_expires_at" timestamp with time zone,
	"goal_brief" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "boss_lease_singleton" CHECK ("boss_lease"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "wake_mode" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "expected_cadence_minutes" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "parent_task_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "goal_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "hop_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- The boss lease is a singleton: seed its one row (unheld) so claims are
-- plain UPDATEs from here on.
INSERT INTO "boss_lease" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;