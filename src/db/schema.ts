import { sql } from "drizzle-orm";
import { bigint, boolean, check, customType, doublePrecision, index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Relay schema (Postgres). Phase 1: agents, check-ins, tasks with leases,
 * results, and the OAuth 2.1 server state (clients, codes, tokens).
 * Phase 2 adds the approvals queue (AP-1..AP-6) and Web Push subscriptions
 * (NT-1). Phase 3 adds the knowledge base (KB-1..KB-7): documents with
 * full-text search, a complete version history that doubles as the change
 * feed, and the propose-then-curate proposal queue. Phase 4 adds
 * orchestration: the boss lease (TK-5), delegation chains on tasks
 * (parent/goal/hop count, TK-4/TK-6/TK-10), and the wake registry on
 * agents (AG-1). Phase 5 adds the wishlist tranche: approval rules
 * (AP-5), task replay links, the append-only audit log (ST-4), and
 * per-agent budget caps. Phase 6 adds W-1 trust tiers and compartments:
 * a trust tier per agent, sensitivity tier / allowed agents / compartment
 * / categories on KB documents and proposals, task KB references (W-1.6),
 * and an owner-settings table for the trust knobs. Phase 7 (W-4) adds
 * the owner kill switch, wake subscriptions, setup acknowledgement,
 * last-reported usage on agents, and review / hand-off-approval linkage
 * on tasks. Phase 8 (W-5) adds delegation feedback on tasks: when a task
 * was claimed, and when its result was delivered back to its creator.
 * Phase 9 (W-6) turns the agents table into the agent registry: type,
 * role, compartments, tool permissions, transport, auth method and
 * lifecycle status per agent, seeded with the original four, so adding
 * an agent is an owner task in the UI instead of a code change.
 * Phase 10 (W-9) adds kb_chunks: embedded document chunks for semantic
 * KB search, vectors as plain JSONB (no pgvector — the stock
 * postgres:16-alpine image does not ship it, and in-app cosine is
 * plenty at personal-KB scale). Phase 11 (W-10) adds the owner-
 * configured outbound trigger on agents: Relay POSTs to an external
 * platform trigger (generic webhook or Claude Code routine) when work
 * arrives, so pickup latency is seconds instead of a polling interval.
 */

export const agents = pgTable("agents", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  lastStatus: text("last_status"),
  lastCheckinAt: timestamp("last_checkin_at", { withTimezone: true }),
  /** Wake registry (Phase 4): scheduled | background | local | none.
   *  Seeded per agent id at first check-in; null until then. */
  wakeMode: text("wake_mode"),
  /** Expected minutes between check-ins; null = no expectation, never stale. */
  expectedCadenceMinutes: integer("expected_cadence_minutes"),
  /**
   * Trust tier (Phase 6, W-1.1): 1 = most trusted. Owner-set; null until
   * set, in which case the hub falls back to the per-agent seed default
   * (hermes 1, chatgpt/claude/dots/duet 2, muse 3, anything else 3).
   */
  trustTier: integer("trust_tier"),
  /**
   * Owner kill switch (Phase 7, W-4.1): true while the owner has paused
   * this agent individually. The pause-all flag lives in relay_settings
   * (key "w4"); effective pause is either one. `pauseViolationAt` is the
   * last time this agent tried to claim, or completed, work while paused
   * in the current pause episode; `pauseViolationNotifiedAt` dedupes the
   * owner notification to once per episode. Both clear on resume.
   */
  paused: boolean("paused").notNull().default(false),
  pausedAt: timestamp("paused_at", { withTimezone: true }),
  pauseViolationAt: timestamp("pause_violation_at", { withTimezone: true }),
  pauseViolationNotifiedAt: timestamp("pause_violation_notified_at", { withTimezone: true }),
  /**
   * Wake subscription (Phase 7, W-4.2): the agent-registered webhook URL
   * Relay POSTs a signed wake event to when work arrives, and the shared
   * secret it signs with (HMAC-SHA256 over timestamp + "." + body). The
   * secret is a credential: it is never rendered, exported, or returned
   * to any agent.
   */
  wakeWebhookUrl: text("wake_webhook_url"),
  wakeSecret: text("wake_secret"),
  /**
   * Outbound trigger (Phase 11, W-10.1): owner-configured external
   * trigger Relay fires when work arrives for this agent.
   * `triggerType`: none | webhook | claude_code_routine. The secret
   * (webhook signing secret, or the routine's bearer token) is a
   * credential stored like `wakeSecret`: never rendered, exported, or
   * returned to any agent or API — views expose only `has_trigger_secret`.
   * `triggerDailyCap` is the owner-set wakes/day ceiling (null = none);
   * `triggerWakesToday`/`triggerWakesDay` (UTC date) enforce it across
   * restarts. `triggerLastFiredAt`/`triggerLastResult` feed the owner
   * page's last-wake line.
   */
  triggerType: text("trigger_type").notNull().default("none"),
  triggerUrl: text("trigger_url"),
  triggerSecret: text("trigger_secret"),
  triggerEnabled: boolean("trigger_enabled").notNull().default(false),
  triggerDailyCap: integer("trigger_daily_cap"),
  triggerWakesToday: integer("trigger_wakes_today").notNull().default(0),
  triggerWakesDay: text("trigger_wakes_day"),
  triggerLastFiredAt: timestamp("trigger_last_fired_at", { withTimezone: true }),
  triggerLastResult: text("trigger_last_result"),
  /**
   * Setup acknowledgement (Phase 7, W-4.5): the setup-message protocol
   * version this agent last reported adopting at check-in, and the
   * permissions it reported accepting / declining. Null = never reported.
   */
  setupProtocolVersion: text("setup_protocol_version"),
  setupPermissions: jsonb("setup_permissions").$type<{ accepted: string[]; declined: string[] }>(),
  setupReportedAt: timestamp("setup_reported_at", { withTimezone: true }),
  /**
   * Last-reported usage (Phase 7, W-4.6): denormalized from the check-in
   * `usage` object so the owner pages can show it without scanning
   * check_ins. `lowUsageAlerted` is the alert state machine: set when the
   * owner is notified of a threshold crossing, cleared on recovery.
   */
  lastUsageRemainingPct: doublePrecision("last_usage_remaining_pct"),
  lastUsageResetsAt: timestamp("last_usage_resets_at", { withTimezone: true }),
  lowUsageAlerted: boolean("low_usage_alerted").notNull().default(false),
  /**
   * Capability registry (Phase 8, W-5.6; PRD AG-3/TK-4): the external
   * capabilities this agent declares at check-in — [{name, detail?}] with
   * snake_case names (gmail, local_exec, browser, …). Full-snapshot
   * semantics: a check-in carrying capabilities replaces the list, one
   * without leaves it unchanged. Routing (required_capability) reads it.
   */
  capabilities: jsonb("capabilities")
    .$type<{ name: string; detail?: string }[]>()
    .notNull()
    .default([]),
  capabilitiesUpdatedAt: timestamp("capabilities_updated_at", { withTimezone: true }),
  /**
   * Agent registry (Phase 9, W-6.1): the onboarding preset this agent was
   * created from (muse | dots | duet | grok | wajo | hermes | openclaw |
   * custom). Null on rows that predate the registry and were never
   * backfilled (unknown ids that checked in before Phase 9).
   */
  agentType: text("agent_type"),
  /** Registry role (W-6.1): boss | backup_boss | async | curator | executor | observer. */
  role: text("role"),
  /**
   * Registry compartment assignment (W-6.1). Null = no registry
   * assignment; resolution then falls back to the trust-settings map and
   * finally the per-agent default (W-1.5), exactly as before Phase 9.
   */
  compartments: text("compartments").array(),
  /**
   * Tool-permission allow-list (W-6.1/W-6.3): the MCP/REST tool names
   * this agent may call. Null = unrestricted (the pre-Phase-9 behavior,
   * kept for rows the registry never configured); a list is enforced on
   * every tool call. check_in is always allowed so an agent can learn
   * it is restricted instead of failing silently.
   */
  toolPermissions: jsonb("tool_permissions").$type<string[]>(),
  /** Registry transport (W-6.1): mcp | rest. */
  transport: text("transport"),
  /** Registry auth method (W-6.1): oauth (connector + DCR) | bearer (tailnet token). */
  authMethod: text("auth_method"),
  /**
   * Registry lifecycle (W-6.2/W-6.6/W-6.7): pending (created in the UI,
   * never checked in), active, or retired (grants revoked, work refused).
   * Pre-Phase-9 rows default to active.
   */
  registryStatus: text("registry_status").notNull().default("active"),
  /**
   * SHA-256 hex of this agent's bearer token (W-6.3, local agents over
   * the tailnet REST API). The token itself is shown to the owner once
   * at creation/rotation and never stored, logged, or exported.
   */
  tokenHash: text("token_hash"),
  /** First check-in ever recorded for this agent (W-6.6 onboarding state). */
  firstCheckinAt: timestamp("first_checkin_at", { withTimezone: true }),
  /** When the owner retired this agent (W-6.7); null while not retired. */
  retiredAt: timestamp("retired_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const checkIns = pgTable("check_ins", {
  id: serial("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  agentLabel: text("agent_label").notNull(),
  status: text("status").notNull(),
  usage: jsonb("usage"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const tasks = pgTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  instructions: text("instructions").notNull(),
  /** open | claimed | done | pending_approval | cancelled (Phase 7, W-4.7) */
  status: text("status").notNull().default("open"),
  createdByAgentId: text("created_by_agent_id").notNull(),
  assigneeAgentId: text("assignee_agent_id"),
  leaseOwnerAgentId: text("lease_owner_agent_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  resultSummary: text("result_summary"),
  resultByAgentId: text("result_by_agent_id"),
  /** Delegation chain (Phase 4): the task this one was delegated from. */
  parentTaskId: text("parent_task_id"),
  /** The goal this task belongs to; the plan gate counts per goal. */
  goalId: text("goal_id"),
  /** Server-computed delegation depth: 0 for a root, parent + 1 otherwise. */
  hopCount: integer("hop_count").notNull().default(0),
  /** Replay links (Phase 5, wishlist #5): the finished task this one clones. */
  replayOf: text("replay_of"),
  /** The most recent replay clone of this task, when one exists. */
  replayedAs: text("replayed_as"),
  /**
   * KB references (Phase 6, W-1.6): document paths the creator attached
   * as need-to-know context. At claim time the hub embeds the bodies of
   * the refs the claimer may see and names the rest. Null = no refs.
   */
  kbRefs: text("kb_refs").array(),
  /**
   * Review linkage (Phase 7, W-4.4): when this task is a second-agent
   * review, the finished task it reviews. The review's result summary is
   * the verdict; the Results page joins on this column. Null otherwise.
   */
  reviewOf: text("review_of"),
  /**
   * Hand-off approval (Phase 7, W-4.7): the approvals-table row gating
   * this task while it sits in `pending_approval`. Owner approval opens
   * the task; denial or expiry cancels it. Null for ordinary tasks.
   */
  handoffApprovalId: text("handoff_approval_id"),
  /**
   * Delegation feedback (Phase 8, W-5.1): when the current lease holder
   * claimed the task (open → claimed). Cleared when a lease expires back
   * to open; kept after completion so the creator can see the timeline.
   * Null for tasks never claimed (and pre-Phase-8 rows).
   */
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  /**
   * Results back to the sender (Phase 8, W-5.2): set when the task's
   * result is handed to its creator in a check-in's delegated_results
   * (deliver once, like approval answers). Also set at completion when
   * creator == completer, and backfilled by migration 0007 for tasks
   * already done before Phase 8 so history is not re-delivered.
   */
  resultDeliveredToCreatorAt: timestamp("result_delivered_to_creator_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

export const taskResults = pgTable("task_results", {
  id: serial("id").primaryKey(),
  taskId: text("task_id").notNull(),
  agentId: text("agent_id").notNull(),
  agentLabel: text("agent_label").notNull(),
  summary: text("summary").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const oauthClients = pgTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientSecret: text("client_secret"),
  clientName: text("client_name"),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  grantTypes: jsonb("grant_types").$type<string[]>().notNull(),
  responseTypes: jsonb("response_types").$type<string[]>().notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull(),
  scope: text("scope"),
  /** Epoch seconds, matching the DCR response shape from Slice 0. */
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

export const oauthCodes = pgTable("oauth_codes", {
  code: text("code").primaryKey(),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  agentId: text("agent_id").notNull(),
  agentLabel: text("agent_label").notNull(),
  scope: text("scope").notNull(),
  resource: text("resource"),
  /** Epoch milliseconds. */
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
});

export const oauthTokens = pgTable("oauth_tokens", {
  token: text("token").primaryKey(),
  /** access | refresh */
  kind: text("kind").notNull(),
  clientId: text("client_id").notNull(),
  agentId: text("agent_id").notNull(),
  agentLabel: text("agent_label").notNull(),
  scope: text("scope").notNull(),
  resource: text("resource"),
  /** Epoch milliseconds. */
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  familyId: text("family_id").notNull(),
  revoked: boolean("revoked").notNull().default(false),
});

export const approvals = pgTable("approvals", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  agentLabel: text("agent_label").notNull(),
  /** Optional task this question/approval belongs to. */
  taskId: text("task_id"),
  /** question | approval */
  kind: text("kind").notNull(),
  prompt: text("prompt").notNull(),
  context: text("context"),
  /** Choices offered to the owner for a question (AP-1). */
  options: jsonb("options").$type<string[]>(),
  defaultOption: text("default_option"),
  /** Owner-set category for approval rules (Phase 5, AP-5); null = uncategorised, never auto-approved. */
  category: text("category"),
  /** True when an approval rule auto-approved this item (Phase 5, AP-5). */
  autoApproved: boolean("auto_approved").notNull().default(false),
  /** The approval rule that auto-approved this item, when one did. */
  approvalRuleId: integer("approval_rule_id"),
  /** For kind=approval: the exact action the agent wants to execute (AP-6). */
  actionPayload: text("action_payload"),
  /** SHA-256 hex of action_payload; the approval binds to this hash. */
  actionHash: text("action_hash"),
  /** pending | approved | denied | answered | expired */
  status: text("status").notNull().default("pending"),
  /** For questions: the option the owner picked. */
  decision: text("decision"),
  /** Free-text note from the owner, delivered with the answer. */
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** Set when the answer has been handed to the agent in a check-in (deliver once). */
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
});

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: serial("id").primaryKey(),
  endpoint: text("endpoint").notNull().unique(),
  /** { p256dh, auth } as issued by the browser's PushManager. */
  keys: jsonb("keys").$type<{ p256dh: string; auth: string }>().notNull(),
  deviceLabel: text("device_label"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// --- Knowledge base (Phase 3: KB-1..KB-7) ---

/**
 * Full-text index over title (weight A) + body (weight B). The column is
 * maintained by a database trigger (see the Phase 3 migration), never by
 * application code; bodies stay plaintext so Postgres can index them
 * (ANALYSIS.md C8 — encryption would defeat the search).
 */
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const kbDocuments = pgTable("kb_documents", {
  id: text("id").primaryKey(),
  /** Namespace-prefixed, unique: "profile/…", "decisions/…", "topics/…". */
  path: text("path").notNull().unique(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  version: integer("version").notNull().default(1),
  /** owner | curated | external */
  trust: text("trust").notNull().default("curated"),
  /**
   * Sensitivity tier (Phase 6, W-1.2): 1 = most restricted. An agent with
   * trust tier T may read this document iff T <= sensitivity_tier, or the
   * agent is named in allowed_agents — and only within a compartment the
   * agent is assigned to (W-1.5).
   */
  sensitivityTier: integer("sensitivity_tier").notNull().default(3),
  /** Agent ids granted read access regardless of tier (W-1.2). */
  allowedAgents: text("allowed_agents").array().notNull().default([]),
  /** Compartment (Phase 6, W-1.5): personal | work. No cross-compartment reads. */
  compartment: text("compartment").notNull().default("personal"),
  /** Category tags (Phase 6): the combination guard (W-1.7) watches the sensitive ones. */
  categories: text("categories").array().notNull().default([]),
  /** The agent whose content this version carries (the proposal's author). */
  updatedByAgentId: text("updated_by_agent_id").notNull(),
  searchVector: tsvector("search_vector"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const kbVersions = pgTable("kb_versions", {
  /** Serial id; doubles as the change-feed sequence (KB-6). */
  id: serial("id").primaryKey(),
  documentId: text("document_id").notNull(),
  version: integer("version").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  changedByAgentId: text("changed_by_agent_id").notNull(),
  /** The proposal that produced this version, when applied through one. */
  proposalId: text("proposal_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const kbProposals = pgTable("kb_proposals", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  agentLabel: text("agent_label").notNull(),
  /** create | update */
  kind: text("kind").notNull(),
  path: text("path").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  /** For updates: the document version the proposer based the edit on. */
  baseVersion: integer("base_version"),
  /**
   * Trust fields (Phase 6, W-1.2): the sensitivity the document will carry
   * when this proposal is applied. Null on pre-Phase-6 rows; the hub
   * resolves null to the proposer's tier at read time.
   */
  sensitivityTier: integer("sensitivity_tier"),
  /** Agent ids granted read access regardless of tier, once applied (W-1.2). */
  allowedAgents: text("allowed_agents").array().notNull().default([]),
  /** Compartment the document will live in, once applied (W-1.5). */
  compartment: text("compartment").notNull().default("personal"),
  /** Category tags the document will carry, once applied (W-1.7). */
  categories: text("categories").array().notNull().default([]),
  /** pending | applied | rejected */
  status: text("status").notNull().default("pending"),
  decidedByAgentId: text("decided_by_agent_id"),
  decisionNote: text("decision_note"),
  /** KB-7: proposals touching profile/ or decisions/ need the owner too. */
  requiresOwnerApproval: boolean("requires_owner_approval").notNull().default(false),
  /** The approvals-table row gating this proposal, once raised. */
  approvalId: text("approval_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
});

// --- Wishlist tranche (Phase 5) ---

/**
 * Approval rules (AP-5): the owner declares that approvals raised by one
 * agent in exactly one category are low-risk enough to auto-approve.
 * Matching is exact on (agent_id, category); the AP-6 payload hash is
 * still computed and stored for every auto-approved item.
 */
export const approvalRules = pgTable(
  "approval_rules",
  {
    id: serial("id").primaryKey(),
    agentId: text("agent_id").notNull(),
    category: text("category").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("approval_rules_agent_category_idx").on(t.agentId, t.category)],
);

/**
 * Per-agent daily budget caps (wishlist #8). A null cap means unlimited
 * on that dimension. `capNotifiedOn` (a UTC date, YYYY-MM-DD) records the
 * day the owner was last notified about this agent hitting a cap, so the
 * notification fires once per day per agent, not on every check-in.
 */
export const agentCaps = pgTable("agent_caps", {
  agentId: text("agent_id").primaryKey(),
  dailyTaskCap: integer("daily_task_cap"),
  dailyUsageCap: integer("daily_usage_cap"),
  capNotifiedOn: text("cap_notified_on"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Append-only audit log (ST-4, surfaced in Phase 5): auto-approvals,
 * task replays and budget-cap hits land here, with the links the owner's
 * audit timeline renders. Application code only ever inserts.
 */
export const auditEvents = pgTable("audit_events", {
  id: serial("id").primaryKey(),
  actorAgentId: text("actor_agent_id").notNull(),
  action: text("action").notNull(),
  target: text("target").notNull(),
  detail: jsonb("detail"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Owner settings that are data, not environment (Phase 6): a tiny
 * key/value table. The one row today is key "trust" — the W-1 knobs the
 * owner sets on the owner page (search-stub policy, combination-guard
 * threshold and exemptions, per-agent compartment assignments). No
 * agent-facing surface can write here.
 */
export const relaySettings = pgTable("relay_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// --- Orchestration (Phase 4: TK-5) ---

/**
 * The boss lease: exactly one row (id = 1, enforced by the check
 * constraint). Whoever holds a live lease is the boss; when it lapses, the
 * next claimer takes over and inherits `goalBrief` — the short statement of
 * what the previous boss was trying to achieve, so failover transfers
 * intent, not just the title (TK-5).
 */
export const bossLease = pgTable(
  "boss_lease",
  {
    id: integer("id").primaryKey(),
    holderAgentId: text("holder_agent_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    goalBrief: text("goal_brief"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("boss_lease_singleton", sql`${t.id} = 1`)],
);

// --- Semantic KB search (Phase 10, W-9) ---

/**
 * One embedded chunk of a KB document. Documents are chunked because
 * the local all-MiniLM model truncates at 256 tokens (see
 * src/embeddings.ts). `docVersion` pins the chunk set to the document
 * version it was embedded from and `model` to the embedding model, so
 * a stale set (document updated, or model swapped) is detectable and
 * re-indexed by the backfill instead of silently ranking old text.
 * The vector is plain JSONB: no pgvector dependency, no image change;
 * cosine runs in-app over the caller's visible candidate set only.
 * Chunk content is stored for snippet generation and is served under
 * exactly the same visibility predicate as the parent document.
 */
export const kbChunks = pgTable(
  "kb_chunks",
  {
    id: serial("id").primaryKey(),
    documentId: text("document_id").notNull(),
    docVersion: integer("doc_version").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: jsonb("embedding").$type<number[]>().notNull(),
    model: text("model").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("kb_chunks_doc_chunk_idx").on(t.documentId, t.chunkIndex),
    index("kb_chunks_document_idx").on(t.documentId),
  ],
);
