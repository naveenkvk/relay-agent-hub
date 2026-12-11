ALTER TABLE "agents" ADD COLUMN "agent_type" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "compartments" text[];--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "tool_permissions" jsonb;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "transport" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "auth_method" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "registry_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "first_checkin_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
-- W-6.1: seed the registry with today's four agents. INSERT ... ON
-- CONFLICT DO NOTHING creates rows for agents that have not checked in
-- yet on this database; the UPDATEs backfill registry fields on rows
-- that already exist, touching only NULL columns so owner-set values
-- (trust tier above all) are never overwritten. Compartments stay NULL
-- on purpose: resolution keeps falling back to the trust-settings map
-- and the W-1.5 defaults, so nobody's KB visibility changes on upgrade.
INSERT INTO "agents" ("id", "label", "agent_type", "role", "trust_tier", "tool_permissions", "transport", "auth_method", "registry_status", "wake_mode", "expected_cadence_minutes") VALUES
  ('muse', 'Muse', 'muse', 'boss', 3, '["check_in","boss_status","boss_claim","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","list_agents","replay_task","kb_hygiene","get_task","list_delegated_tasks"]'::jsonb, 'mcp', 'oauth', 'active', 'scheduled', 30),
  ('chatgpt', 'Dots', 'dots', 'backup_boss', 2, '["check_in","boss_status","boss_claim","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","list_agents","replay_task","get_task","list_delegated_tasks"]'::jsonb, 'mcp', 'oauth', 'active', 'scheduled', NULL),
  ('claude', 'Duet', 'duet', 'async', 2, '["check_in","boss_status","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","replay_task","get_task","list_delegated_tasks"]'::jsonb, 'mcp', 'oauth', 'active', 'background', NULL),
  ('hermes', 'Hermes', 'hermes', 'curator', 1, '["check_in","boss_status","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","kb_apply","kb_reject","kb_hygiene","replay_task","list_agents","get_task","list_delegated_tasks"]'::jsonb, 'rest', 'bearer', 'active', 'local', NULL)
ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
UPDATE "agents" SET
  "agent_type" = COALESCE("agent_type", 'muse'),
  "role" = COALESCE("role", 'boss'),
  "trust_tier" = COALESCE("trust_tier", 3),
  "tool_permissions" = COALESCE("tool_permissions", '["check_in","boss_status","boss_claim","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","list_agents","replay_task","kb_hygiene","get_task","list_delegated_tasks"]'::jsonb),
  "transport" = COALESCE("transport", 'mcp'),
  "auth_method" = COALESCE("auth_method", 'oauth')
WHERE "id" = 'muse';--> statement-breakpoint
UPDATE "agents" SET
  "agent_type" = COALESCE("agent_type", 'dots'),
  "role" = COALESCE("role", 'backup_boss'),
  "trust_tier" = COALESCE("trust_tier", 2),
  "tool_permissions" = COALESCE("tool_permissions", '["check_in","boss_status","boss_claim","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","list_agents","replay_task","get_task","list_delegated_tasks"]'::jsonb),
  "transport" = COALESCE("transport", 'mcp'),
  "auth_method" = COALESCE("auth_method", 'oauth')
WHERE "id" = 'chatgpt';--> statement-breakpoint
UPDATE "agents" SET
  "agent_type" = COALESCE("agent_type", 'duet'),
  "role" = COALESCE("role", 'async'),
  "trust_tier" = COALESCE("trust_tier", 2),
  "tool_permissions" = COALESCE("tool_permissions", '["check_in","boss_status","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","replay_task","get_task","list_delegated_tasks"]'::jsonb),
  "transport" = COALESCE("transport", 'mcp'),
  "auth_method" = COALESCE("auth_method", 'oauth')
WHERE "id" = 'claude';--> statement-breakpoint
UPDATE "agents" SET
  "agent_type" = COALESCE("agent_type", 'hermes'),
  "role" = COALESCE("role", 'curator'),
  "trust_tier" = COALESCE("trust_tier", 1),
  "tool_permissions" = COALESCE("tool_permissions", '["check_in","boss_status","create_task","claim_task","post_result","ask_owner","kb_read","kb_search","kb_propose","kb_apply","kb_reject","kb_hygiene","replay_task","list_agents","get_task","list_delegated_tasks"]'::jsonb),
  "transport" = COALESCE("transport", 'rest'),
  "auth_method" = COALESCE("auth_method", 'bearer')
WHERE "id" = 'hermes';--> statement-breakpoint
-- W-6.6: first-check-in state for agents that predate the registry.
UPDATE "agents" a SET "first_checkin_at" = c.first_at
FROM (SELECT "agent_id", MIN("at") AS first_at FROM "check_ins" GROUP BY "agent_id") c
WHERE c."agent_id" = a."id" AND a."first_checkin_at" IS NULL;
