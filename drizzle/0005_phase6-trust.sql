CREATE TABLE "relay_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "trust_tier" integer;--> statement-breakpoint
ALTER TABLE "kb_documents" ADD COLUMN "sensitivity_tier" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_documents" ADD COLUMN "allowed_agents" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_documents" ADD COLUMN "compartment" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_documents" ADD COLUMN "categories" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_proposals" ADD COLUMN "sensitivity_tier" integer;--> statement-breakpoint
ALTER TABLE "kb_proposals" ADD COLUMN "allowed_agents" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_proposals" ADD COLUMN "compartment" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "kb_proposals" ADD COLUMN "categories" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "kb_refs" text[];--> statement-breakpoint
-- Phase 6 backfill (W-1): seed the owner-confirmed trust tiers for the
-- agents that exist today (hermes 1, chatgpt/claude/dots/duet 2, muse 3).
-- Any other agent row keeps NULL and resolves to the least-trusted
-- default (3) in the hub until the owner sets a tier.
UPDATE "agents" SET "trust_tier" = CASE "id"
  WHEN 'hermes' THEN 1
  WHEN 'chatgpt' THEN 2
  WHEN 'claude' THEN 2
  WHEN 'dots' THEN 2
  WHEN 'duet' THEN 2
  WHEN 'muse' THEN 3
  ELSE "trust_tier" END;--> statement-breakpoint
-- Existing documents default to their proposer's tier (W-1 decision 2),
-- except the owner-gated namespaces (profile/, decisions/), which were
-- owner-approved and start at the most restricted tier.
UPDATE "kb_documents" SET "sensitivity_tier" = CASE
  WHEN "path" LIKE 'profile/%' OR "path" LIKE 'decisions/%' THEN 1
  WHEN "updated_by_agent_id" = 'hermes' THEN 1
  WHEN "updated_by_agent_id" IN ('chatgpt', 'claude', 'dots', 'duet') THEN 2
  ELSE 3 END;--> statement-breakpoint
-- Same rule for proposals still in flight, keyed on their proposer.
UPDATE "kb_proposals" SET "sensitivity_tier" = CASE
  WHEN "path" LIKE 'profile/%' OR "path" LIKE 'decisions/%' THEN 1
  WHEN "agent_id" = 'hermes' THEN 1
  WHEN "agent_id" IN ('chatgpt', 'claude', 'dots', 'duet') THEN 2
  ELSE 3 END
WHERE "sensitivity_tier" IS NULL;