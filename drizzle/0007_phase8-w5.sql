ALTER TABLE "agents" ADD COLUMN "capabilities" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "capabilities_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_delivered_to_creator_at" timestamp with time zone;--> statement-breakpoint
-- W-5.2: results finished before Phase 8 count as already delivered,
-- so creators are not flooded with history at their first 0.9.0 check-in.
UPDATE "tasks" SET "result_delivered_to_creator_at" = "completed_at" WHERE "status" = 'done' AND "completed_at" IS NOT NULL;
