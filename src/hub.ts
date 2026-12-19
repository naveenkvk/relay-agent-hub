import { createHash, createHmac, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { RelayConfig, WakeMode } from "./config.js";
import type { RelayDb } from "./db/index.js";
import * as s from "./db/schema.js";
import { newId, newSecret, type AgentIdentity } from "./store.js";
import { AGENT_ROLES, ALL_TOOLS, presetFor, type AgentPreset } from "./agent-presets.js";
import { scanFields, secretKindLabel } from "./secrets.js";
import {
  TRIGGER_TYPES,
  WakeDispatcher,
  validateTriggerUrl,
  type TriggerConfig,
  type TriggerType,
  type WakeFetchFn,
  type WakeOutcome,
  type WakeReason,
} from "./wake-dispatcher.js";
import {
  chunkDocument,
  cosineSimilarity,
  HttpEmbeddingProvider,
  type EmbeddingProvider,
} from "./embeddings.js";

export const PROTOCOL_VERSION = "0.12.0";

/** KB paths are namespace/name: lowercase segments, at least one slash. */
const KB_PATH_RE = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-_.]*)+$/;

export type TaskStatus = "open" | "claimed" | "done" | "pending_approval" | "cancelled";

export type TaskView = {
  id: string;
  title: string;
  instructions: string;
  status: TaskStatus;
  created_by_agent_id: string;
  assignee_agent_id: string | null;
  lease_owner_agent_id: string | null;
  lease_expires_at: string | null;
  result_summary: string | null;
  result_by_agent_id: string | null;
  /** Delegation chain (Phase 4): parent task, goal, server-computed depth. */
  parent_task_id: string | null;
  goal_id: string | null;
  hop_count: number;
  /** Replay links (Phase 5): the finished task this clones / its latest clone. */
  replay_of: string | null;
  replayed_as: string | null;
  /** KB references (Phase 6, W-1.6): attached document paths, or null. */
  kb_refs: string[] | null;
  /** Review linkage (Phase 7, W-4.4): the finished task this reviews, or null. */
  review_of: string | null;
  /** Hand-off approval gate (Phase 7, W-4.7): the gating approval, or null. */
  handoff_approval_id: string | null;
  created_at: string;
  /** When the lease holder claimed it (Phase 8, W-5.1); null if never claimed. */
  claimed_at: string | null;
  completed_at: string | null;
}

/**
 * Task status read (Phase 8, W-5.1): the task view with kb_refs filtered
 * to the paths the reader may see, plus kb_refs_withheld naming the
 * attached paths they may not — paths only, never bodies (bodies ride
 * the claim, W-1.6).
 */
export type TaskStatusView = TaskView & {
  kb_refs_withheld: string[];
}

/**
 * A finished delegated task's result, handed back to its creator in a
 * check-in (Phase 8, W-5.2). Delivered exactly once.
 */
export type DelegatedResultView = {
  task_id: string;
  title: string;
  status: TaskStatus;
  assignee_agent_id: string | null;
  result_summary: string | null;
  result_by_agent_id: string | null;
  goal_id: string | null;
  parent_task_id: string | null;
  review_of: string | null;
  created_at: string;
  completed_at: string | null;
}

export type ApprovalKind = "question" | "approval";
export type ApprovalStatus = "pending" | "approved" | "denied" | "answered" | "expired";

export type ApprovalView = {
  id: string;
  agent_id: string;
  agent_label: string;
  task_id: string | null;
  kind: ApprovalKind;
  prompt: string;
  context: string | null;
  options: string[] | null;
  default_option: string | null;
  action_payload: string | null;
  action_hash: string | null;
  /** Approval-rule category (Phase 5, AP-5); null when uncategorised. */
  category: string | null;
  auto_approved: boolean;
  approval_rule_id: number | null;
  status: ApprovalStatus;
  /** For questions: the option the owner picked. */
  decision: string | null;
  note: string | null;
  created_at: string;
  decided_at: string | null;
  expires_at: string;
}

/** One decided approval, delivered to its agent at check-in (AP-3). */
export type AnswerView = {
  approval_id: string;
  decision: "approved" | "denied" | "answered";
  note?: string;
  /** Present only on an approved approval that carried a payload (AP-6):
   *  the exact payload the owner approved, verbatim. */
  action_payload?: string;
}

// --- Knowledge base (Phase 3) ---

/** The one agent allowed to curate the KB (KB-3): Hermes. */
export const CURATOR_AGENT_ID = "hermes";

/** Namespaces only the owner may change (KB-7). */
export const OWNER_ONLY_PREFIXES = ["profile/", "decisions/"] as const;

export type KbDocView = {
  id: string;
  path: string;
  title: string;
  body: string;
  version: number;
  trust: string;
  /** Trust fields (Phase 6, W-1.2/W-1.5): who may see this document. */
  sensitivity_tier: number;
  allowed_agents: string[];
  compartment: string;
  categories: string[];
  updated_by_agent_id: string;
  created_at: string;
  updated_at: string;
}

export type KbDocSummary = {
  path: string;
  title: string;
  version: number;
  trust: string;
  sensitivity_tier: number;
  allowed_agents: string[];
  compartment: string;
  categories: string[];
  updated_by_agent_id: string;
  updated_at: string;
}

export type KbSearchHit = {
  path: string;
  title: string;
  snippet: string;
  version: number;
  rank: number;
  /** Trust fields (Phase 6, W-1.2): the hit document's own visibility data. */
  sensitivity_tier: number;
  compartment: string;
  categories: string[];
  /**
   * Routing hints (Phase 6, W-1.4): true when the hit is a redacted stub —
   * the caller may not read this document, so the snippet is empty and
   * `visible_to_agent_ids` names the agents that may use it instead.
   * Absent (undefined) on ordinary hits.
   */
  restricted?: boolean;
  visible_to_agent_ids?: string[];
}

export type KbProposalKind = "create" | "update";
export type KbProposalStatus = "pending" | "applied" | "rejected";

export type KbProposalView = {
  id: string;
  agent_id: string;
  kind: KbProposalKind;
  path: string;
  title: string;
  body: string;
  base_version: number | null;
  /** Trust fields (Phase 6, W-1.2/W-1.5): what the document will carry once applied. */
  sensitivity_tier: number;
  allowed_agents: string[];
  compartment: string;
  categories: string[];
  status: KbProposalStatus;
  decided_by_agent_id: string | null;
  decision_note: string | null;
  requires_owner_approval: boolean;
  approval_id: string | null;
  /** Set on the kb_apply response: the document version the apply produced. */
  resulting_version: number | null;
  created_at: string;
  decided_at: string | null;
}

/** One KB change, delivered in check_in's kb_changes since the caller's cursor (KB-6). */
export type KbChangeView = {
  path: string;
  version: number;
  updated_at: string;
  changed_by_agent_id: string;
}

// --- Orchestration (Phase 4: TK-5, TK-6, TK-10, AG-1) ---

export type BossView = {
  /** The live lease holder, or null when the lease is free or expired. */
  holder_agent_id: string | null;
  lease_expires_at: string | null;
  /** The stored goal brief — the failover context, readable by anyone. */
  goal_brief: string | null;
  you_are_boss: boolean;
}

export type BossClaimView = {
  holder_agent_id: string;
  lease_expires_at: string;
  goal_brief: string | null;
  /** True when the claim took over from a different previous holder. */
  failover: boolean;
  previous_holder_agent_id: string | null;
  /** On a failover: the brief the previous holder left, so the new boss
   *  can pick up the goal where they left off (TK-5). */
  previous_goal_brief: string | null;
}

/** One declared external capability (Phase 8, W-5.6): snake_case tag + optional one-liner. */
export type Capability = { name: string; detail?: string };

export type RosterEntry = {
  agent_id: string;
  /** Friendly display name (W-2.6); falls back to the id when unknown. */
  label: string;
  last_check_in_at: string | null;
  wake_mode: WakeMode;
  expected_cadence_minutes: number | null;
  /** True when the last check-in is older than 2× the expected cadence.
   *  Never true when no cadence is expected. */
  stale: boolean;
  /** Owner kill switch (Phase 7, W-4.1): effective pause (own or pause-all). */
  paused: boolean;
  /** Last claim/completion attempt while paused, this episode (W-4.1). */
  pause_violation_at: string | null;
  /** A wake webhook is registered for this agent (Phase 7, W-4.2). */
  wake_registered: boolean;
  /** Setup acknowledgement (Phase 7, W-4.5): adopted version, null = never reported. */
  setup_protocol_version: string | null;
  /** True when the adopted setup version is not the current protocol. */
  setup_stale: boolean;
  setup_permissions: { accepted: string[]; declined: string[] } | null;
  /** Last reported usage (Phase 7, W-4.6); null when never reported. */
  usage_remaining_pct: number | null;
  usage_resets_at: string | null;
  /** Declared external capabilities (Phase 8, W-5.6); [] when never declared. */
  capabilities: Capability[];
  capabilities_updated_at: string | null;
  /** Agent registry (Phase 9, W-6.1): preset type + role; null pre-registry. */
  agent_type: string | null;
  role: string | null;
  /** Registry lifecycle (W-6.7): pending | active | retired. */
  registry_status: string;
}

/**
 * Wake-registry seed defaults by agent id (AG-1). Relay cannot wake any of
 * these agents externally (ANALYSIS.md: no platform offers a wake
 * mechanism) — the registry records how each agent *does* arrive, so the
 * boss can tell a quiet agent from a missing one. WAKE_CONFIG overrides
 * these; a value stored on the agent row wins over both.
 */
const WAKE_SEED_DEFAULTS: Record<string, { wakeMode: WakeMode; expectedCadenceMinutes: number | null }> = {
  muse: { wakeMode: "scheduled", expectedCadenceMinutes: 30 },
  dots: { wakeMode: "scheduled", expectedCadenceMinutes: null },
  duet: { wakeMode: "background", expectedCadenceMinutes: null },
  hermes: { wakeMode: "local", expectedCadenceMinutes: null },
};

// --- Trust tiers and compartments (Phase 6, W-1) ---

/**
 * Seed trust tiers by agent id (W-1.1, owner-confirmed Dec 9, 2026):
 * hermes 1 (self-hosted, most trusted), chatgpt/claude 2 (Dots and Duet;
 * the pre-rename ids dots/duet keep the same tier), muse 3. Lower number
 * = more trusted. A tier stored on the agent row (owner-set) wins over
 * the seed; an agent with neither resolves to DEFAULT_TRUST_TIER.
 */
export const AGENT_TIER_DEFAULTS: Record<string, number> = {
  hermes: 1,
  chatgpt: 2,
  claude: 2,
  dots: 2,
  duet: 2,
  muse: 3,
};

/** The least-trusted tier: what an unknown agent resolves to (fail closed). */
export const DEFAULT_TRUST_TIER = 3;

/** Valid tier range in v1 (W-1 plan): 1 = most trusted / most restricted. */
export const TRUST_TIERS = [1, 2, 3] as const;

/** The two KB compartments (W-1.5). Reads never cross compartments. */
export const KB_COMPARTMENTS = ["personal", "work"] as const;
export type KbCompartment = (typeof KB_COMPARTMENTS)[number];

/** Category tags the combination guard watches (W-1.7). */
export const SENSITIVE_CATEGORIES = ["travel", "location", "routine", "people"] as const;

/** people/ facts are name + relationship + context only (W-1.8): the lint cap. */
export const PEOPLE_BODY_MAX_CHARS = 2000;

const PEOPLE_EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const PEOPLE_PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const PEOPLE_ADDRESS_RE =
  /\b\d{1,6}\s+(?:[A-Za-z0-9.'-]+\s+){0,3}(?:street|st|road|rd|avenue|ave|boulevard|blvd|drive|dr|lane|ln|court|ct|way|place|pl)\b/i;

/**
 * The people/ lint (W-1.8): people facts are limited to name, relationship
 * and context regardless of what an agent proposes, so contact details and
 * addresses never enter the KB through a people/ document. Heuristic by
 * design — the curator's review is the backstop — and every rejection
 * names the rule it tripped.
 */
function lintPeopleBody(body: string): void {
  const rule = "people/ facts are limited to name, relationship and context (W-1.8)";
  if (body.length > PEOPLE_BODY_MAX_CHARS) {
    throw new HubError(
      "kb_invalid_request",
      `${rule}: the body is ${body.length} characters, over the ${PEOPLE_BODY_MAX_CHARS}-character cap`,
    );
  }
  if (PEOPLE_EMAIL_RE.test(body)) {
    throw new HubError("kb_invalid_request", `${rule}: the body contains an email address`);
  }
  if (PEOPLE_PHONE_RE.test(body)) {
    throw new HubError("kb_invalid_request", `${rule}: the body contains a phone number`);
  }
  if (PEOPLE_ADDRESS_RE.test(body)) {
    throw new HubError("kb_invalid_request", `${rule}: the body contains a street address`);
  }
}

/**
 * The W-1 knobs the owner sets on the owner page. Stored as one JSON row
 * in relay_settings (key "trust"); anything absent falls back to these
 * defaults. Compartments default per agent: hermes (local curator) sees
 * both compartments; every other agent is personal-only until the owner
 * assigns more (W-1.5).
 */
export type TrustSettings = {
  /** Routing-hint stubs in kb_search for tier-3 callers (default off, W-1.4). */
  search_stubs_for_tier3: boolean;
  /** Distinct sensitive-category docs served in 24h that trip the guard (W-1.7). */
  guard_threshold: number;
  /** Agents the combination guard never flags. */
  guard_exempt_agents: string[];
  /** Per-agent compartment assignments, overriding the defaults. */
  agent_compartments: Record<string, string[]>;
}

export const DEFAULT_TRUST_SETTINGS: TrustSettings = {
  search_stubs_for_tier3: false,
  guard_threshold: 3,
  guard_exempt_agents: [],
  agent_compartments: {},
};

/** One agent's trust picture, for the owner page and the W-1.9 view. */
export type AgentTrustView = {
  agent_id: string;
  label: string;
  trust_tier: number;
  compartments: string[];
}

/**
 * One agent-registry entry (Phase 9, W-6.1), as the owner onboarding
 * page renders it. `compartments` and `trust_tier` are the effective
 * values (registry assignment, else settings/default resolution);
 * `tool_permissions` is null when unrestricted (pre-registry behavior).
 * The bearer token itself is never in this view — only whether one is set.
 */
export type RegistryAgentView = {
  agent_id: string;
  label: string;
  agent_type: string | null;
  role: string | null;
  trust_tier: number;
  compartments: string[];
  tool_permissions: string[] | null;
  transport: string | null;
  auth_method: string | null;
  wake_mode: WakeMode;
  expected_cadence_minutes: number | null;
  /** pending | active | retired (W-6.2/W-6.6/W-6.7). */
  registry_status: string;
  /** A bearer token is set for this agent (value never shown again). */
  has_bearer_token: boolean;
  first_checkin_at: string | null;
  last_check_in_at: string | null;
  setup_protocol_version: string | null;
  setup_permissions: { accepted: string[]; declined: string[] } | null;
  retired_at: string | null;
  created_at: string;
  /** Outbound trigger (Phase 11, W-10.1): owner-configured wake target.
   *  The secret itself is never in this view — only whether one is set. */
  trigger_type: TriggerType;
  trigger_url: string | null;
  has_trigger_secret: boolean;
  trigger_enabled: boolean;
  trigger_daily_cap: number | null;
  trigger_last_fired_at: string | null;
  trigger_last_result: string | null;
}

/** The W-1.9 dashboard data: what each agent can see, and what each doc has been exposed to. */
export type TrustDashboard = {
  settings: TrustSettings;
  agents: (AgentTrustView & {
    /** Visible document counts grouped by the documents' sensitivity tier. */
    visible_by_tier: { sensitivity_tier: number; count: number }[];
    visible_count: number;
  })[];
  documents: {
    path: string;
    title: string;
    sensitivity_tier: number;
    compartment: string;
    categories: string[];
    allowed_agents: string[];
    /** Agents this document's content has been served to (audit-derived). */
    exposed_to: string[];
  }[];
}

/** A KB document body embedded into a task at claim time (W-1.6). */
export type KbContextEntry = {
  path: string;
  title: string;
  body: string;
  version: number;
}

/** claim_task's return: the task view plus its resolved KB context (W-1.6). */
export type ClaimTaskView = TaskView & {
  kb_context: KbContextEntry[];
  /** Attached refs the claimer may not see (or that do not exist): named, never embedded. */
  kb_refs_withheld: string[];
}

// --- Wishlist tranche (Phase 5) ---

export type ApprovalRuleView = {
  id: number;
  agent_id: string;
  category: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export type AgentCapView = {
  agent_id: string;
  daily_task_cap: number | null;
  daily_usage_cap: number | null;
  tasks_completed_today: number;
  usage_units_today: number;
  capped: boolean;
  resets_at: string;
}

export type AuditEventView = {
  id: number;
  actor_agent_id: string;
  action: string;
  target: string;
  detail: Record<string, unknown> | null;
  at: string;
}

export type KbHygieneReport = {
  generated_at: string;
  stale_threshold_days: number;
  stale: { path: string; title: string; version: number; updated_at: string; age_days: number }[];
  conflicting: {
    path: string;
    proposal_id: string;
    proposer_agent_id: string;
    kind: string;
    base_version: number | null;
    current_version: number | null;
    reason: string;
  }[];
}

/** Per-agent track record for routing (Phase 5, wishlist #1). */
export type AgentStatsView = RosterEntry & {
  completed_count: number;
  success_count: number;
  /** Relay has no failed task state, so this is 0 until one exists — see PHASE5.md. */
  failure_count: number;
  avg_completion_minutes: number | null;
}

// --- W-4 gaps (Phase 7) ---

/** Hand-off approval mode (W-4.7): delegations pass through, or wait for the owner. */
export type HandoffMode = "through" | "approval";

/**
 * The W-4 owner settings, stored as one JSON row in relay_settings
 * (key "w4"): the pause-all flag, the low-usage threshold, and the
 * hand-off approval modes (default, per delegating agent, per goal —
 * goal wins over agent wins over default). Owner page only; no
 * agent-facing surface can write here.
 */
export type W4Settings = {
  pause_all: boolean;
  low_usage_threshold_pct: number;
  handoff_default: HandoffMode;
  handoff_by_agent: Record<string, HandoffMode>;
  handoff_by_goal: Record<string, HandoffMode>;
}

/** One finished task with its reviews, for the Results inbox (W-4.4). */
export type ResultInboxEntry = {
  task: TaskView;
  reviews: {
    task_id: string;
    reviewer_agent_id: string | null;
    status: TaskStatus;
    /** The verdict: the review task's result summary, once posted. */
    verdict: string | null;
    created_at: string;
    completed_at: string | null;
  }[];
}

/** Waiting-work counts per agent, for "Tell it now" (W-4.2). */
export type AgentWaitingView = {
  agent_id: string;
  label: string;
  open_tasks: number;
  pending_answers: number;
}

export type CheckInResult = {
  protocol_version: string;
  paused: boolean;
  tasks: { id: string; title: string; instructions: string }[];
  answers: AnswerView[];
  /**
   * Results of tasks this agent created for others, finished since its
   * last check-in (Phase 8, W-5.2). Each result is delivered once.
   */
  delegated_results: DelegatedResultView[];
  kb_changes: KbChangeView[];
  next_kb_cursor: string;
  next_check_in_by: string;
  /** Boss lease visibility (Phase 4, TK-5): who holds it and whether it's you. */
  boss: { holder_agent_id: string | null; expires_at: string | null; you_are_boss: boolean };
  /** The agent roster — present only when the caller is the current boss. */
  agents?: RosterEntry[];
  /** Budget-cap state (Phase 5): present when the owner set a cap for this agent. */
  budget?: AgentCapView;
  /** Owner pause state (Phase 7, W-4.1): present when the owner has paused this agent. */
  pause?: { owner_paused: true; pause_all: boolean; paused_at: string | null };
}

export class HubError extends Error {
  constructor(
    readonly code:
      | "task_not_found"
      | "task_done"
      | "task_not_claimed"
      | "task_not_held"
      | "task_assigned_to_other"
      | "task_claimed_by_other"
      | "task_parent_not_found"
      | "hop_limit_exceeded"
      | "plan_gate_required"
      | "boss_held"
      | "kb_not_found"
      | "kb_already_exists"
      | "kb_invalid_request"
      | "kb_proposal_not_found"
      | "kb_proposal_not_pending"
      | "kb_version_conflict"
      | "kb_owner_approval_required"
      | "not_curator"
      | "task_not_done"
      | "agent_capped"
      | "approval_rule_invalid"
      | "trust_invalid"
      | "agent_paused"
      | "secret_detected"
      | "task_pending_approval"
      | "review_invalid"
      | "wake_invalid"
      | "w4_invalid"
      | "duplicate_task"
      | "task_invalid_request"
      | "capability_invalid"
      | "no_capable_agent"
      | "capability_mismatch"
      | "agent_registry_invalid"
      | "agent_retired"
      | "tool_not_permitted",
    message: string,
    /** Structured context for the caller (e.g. the duplicate task, W-5.4). */
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type TaskRow = typeof s.tasks.$inferSelect;
type ApprovalRow = typeof s.approvals.$inferSelect;
type KbDocRow = typeof s.kbDocuments.$inferSelect;
type KbProposalRow = typeof s.kbProposals.$inferSelect;
type AgentRow = typeof s.agents.$inferSelect;
type BossLeaseRow = typeof s.bossLease.$inferSelect;

function approvalToView(row: ApprovalRow): ApprovalView {
  return {
    id: row.id,
    agent_id: row.agentId,
    agent_label: row.agentLabel,
    task_id: row.taskId,
    kind: row.kind as ApprovalKind,
    prompt: row.prompt,
    context: row.context,
    options: row.options,
    default_option: row.defaultOption,
    action_payload: row.actionPayload,
    action_hash: row.actionHash,
    category: row.category,
    auto_approved: row.autoApproved,
    approval_rule_id: row.approvalRuleId,
    status: row.status as ApprovalStatus,
    decision: row.decision,
    note: row.note,
    created_at: row.createdAt.toISOString(),
    decided_at: row.decidedAt?.toISOString() ?? null,
    expires_at: row.expiresAt.toISOString(),
  };
}

function kbDocToView(row: KbDocRow): KbDocView {
  return {
    id: row.id,
    path: row.path,
    title: row.title,
    body: row.body,
    version: row.version,
    trust: row.trust,
    sensitivity_tier: row.sensitivityTier,
    allowed_agents: row.allowedAgents,
    compartment: row.compartment,
    categories: row.categories,
    updated_by_agent_id: row.updatedByAgentId,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function kbDocToSummary(row: KbDocRow): KbDocSummary {
  return {
    path: row.path,
    title: row.title,
    version: row.version,
    trust: row.trust,
    sensitivity_tier: row.sensitivityTier,
    allowed_agents: row.allowedAgents,
    compartment: row.compartment,
    categories: row.categories,
    updated_by_agent_id: row.updatedByAgentId,
    updated_at: row.updatedAt.toISOString(),
  };
}

function kbProposalToView(row: KbProposalRow, resultingVersion: number | null = null): KbProposalView {
  return {
    id: row.id,
    agent_id: row.agentId,
    kind: row.kind as KbProposalKind,
    path: row.path,
    title: row.title,
    body: row.body,
    base_version: row.baseVersion,
    sensitivity_tier: row.sensitivityTier ?? AGENT_TIER_DEFAULTS[row.agentId] ?? DEFAULT_TRUST_TIER,
    allowed_agents: row.allowedAgents,
    compartment: row.compartment,
    categories: row.categories,
    status: row.status as KbProposalStatus,
    decided_by_agent_id: row.decidedByAgentId,
    decision_note: row.decisionNote,
    requires_owner_approval: row.requiresOwnerApproval,
    approval_id: row.approvalId,
    resulting_version: resultingVersion,
    created_at: row.createdAt.toISOString(),
    decided_at: row.decidedAt?.toISOString() ?? null,
  };
}

function isTrustTier(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && (TRUST_TIERS as readonly number[]).includes(n);
}

function isCompartment(v: unknown): v is KbCompartment {
  return typeof v === "string" && (KB_COMPARTMENTS as readonly string[]).includes(v);
}

/** Trim, drop empties, dedupe — for agent-id and category lists. */
function cleanStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const t = item.trim().toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Duplicate-guard title comparison (Phase 8, W-5.4): case/whitespace-insensitive. */
function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Capability tag shape (Phase 8, W-5.6): short snake_case, e.g. local_exec. */
const CAPABILITY_NAME_RE = /^[a-z0-9]+(_[a-z0-9]+)*$/;
const CAPABILITY_MAX_ENTRIES = 32;
const CAPABILITY_NAME_MAX = 64;
const CAPABILITY_DETAIL_MAX = 200;

function isCapabilityName(v: unknown): v is string {
  return typeof v === "string" && v.length <= CAPABILITY_NAME_MAX && CAPABILITY_NAME_RE.test(v);
}

function cleanCompartments(v: unknown): string[] {
  return cleanStringList(v).filter(isCompartment);
}

export function isOwnerOnlyPath(path: string): boolean {
  return OWNER_ONLY_PREFIXES.some((p) => path.startsWith(p));
}

function toView(row: TaskRow): TaskView {
  return {
    id: row.id,
    title: row.title,
    instructions: row.instructions,
    status: row.status as TaskStatus,
    created_by_agent_id: row.createdByAgentId,
    assignee_agent_id: row.assigneeAgentId,
    lease_owner_agent_id: row.leaseOwnerAgentId,
    lease_expires_at: row.leaseExpiresAt?.toISOString() ?? null,
    result_summary: row.resultSummary,
    result_by_agent_id: row.resultByAgentId,
    parent_task_id: row.parentTaskId,
    goal_id: row.goalId,
    hop_count: row.hopCount,
    replay_of: row.replayOf,
    replayed_as: row.replayedAs,
    kb_refs: row.kbRefs,
    review_of: row.reviewOf,
    handoff_approval_id: row.handoffApprovalId,
    created_at: row.createdAt.toISOString(),
    claimed_at: row.claimedAt?.toISOString() ?? null,
    completed_at: row.completedAt?.toISOString() ?? null,
  };
}

/**
 * The core hub: one implementation of the task lifecycle, shared by the MCP
 * tools and the Hermes REST API so both transports behave identically.
 *
 * Lifecycle: open → claimed (lease, default 30 min) → done.
 * An expired lease returns the task to open; expiry is applied lazily at the
 * start of every operation, so no background job is needed.
 */
export class Hub {
  constructor(
    private db: RelayDb,
    private cfg: RelayConfig,
    private log: (msg: string) => void = (msg) => console.error(msg),
    private hooks: {
      onApprovalRequested?: (approval: ApprovalView) => void;
      onBudgetCapReached?: (cap: AgentCapView) => void;
      /** Generic owner alert (Phase 7): pause violations, secret hits, low usage. */
      onOwnerAlert?: (title: string, body: string) => void;
      /** Injectable outbound-trigger fetch (Phase 11, W-10.1); tests fake it. */
      wakeFetchFn?: WakeFetchFn;
    } = {},
  ) {
    this.wakeDispatcher = new WakeDispatcher({
      loadConfig: (agentId) => this.loadTriggerConfig(agentId),
      recordResult: (agentId, outcome, firedAt) => this.recordTriggerResult(agentId, outcome, firedAt),
      audit: (agentId, action, detail) => this.audit(agentId, action, agentId, detail),
      isPaused: async (agentId) => (await this.pauseState(agentId)).ownerPaused,
      log,
      fetchFn: hooks.wakeFetchFn,
    });
  }

  private readonly wakeDispatcher: WakeDispatcher;

  private get approvalExpiryMs(): number {
    return this.cfg.approvalExpiryMs ?? 24 * 3_600_000;
  }

  private get bossLeaseMs(): number {
    return this.cfg.bossLeaseMs ?? 10 * 60_000;
  }

  private get maxHops(): number {
    return this.cfg.maxHops ?? 4;
  }

  private get planGateThreshold(): number {
    return this.cfg.planGateThreshold ?? 3;
  }

  // --- Wake registry (Phase 4, AG-1) ---

  /** The seed for an agent id: WAKE_CONFIG override over the built-in default. */
  private wakeSeedFor(agentId: string): { wakeMode: WakeMode; expectedCadenceMinutes: number | null } {
    const seed = WAKE_SEED_DEFAULTS[agentId] ?? { wakeMode: "none" as WakeMode, expectedCadenceMinutes: null };
    const override = this.cfg.wakeConfig?.[agentId];
    if (!override) return seed;
    return {
      wakeMode: (override.wakeMode as WakeMode | undefined) ?? seed.wakeMode,
      expectedCadenceMinutes:
        override.expectedCadenceMinutes !== undefined ? override.expectedCadenceMinutes : seed.expectedCadenceMinutes,
    };
  }

  /** Effective wake info for an agent row: stored values win, else the seed. */
  private wakeInfoFor(row: AgentRow): { wakeMode: WakeMode; expectedCadenceMinutes: number | null } {
    if (row.wakeMode != null) {
      return { wakeMode: row.wakeMode as WakeMode, expectedCadenceMinutes: row.expectedCadenceMinutes };
    }
    return this.wakeSeedFor(row.id);
  }

  /** The agent roster the boss (and the owner's status page) sees. */
  async agentRoster(now: Date = new Date()): Promise<RosterEntry[]> {
    const settings = await this.getW4Settings();
    const rows = await this.db.select().from(s.agents).orderBy(asc(s.agents.id));
    return rows.map((row) => {
      const info = this.wakeInfoFor(row);
      const stale =
        info.expectedCadenceMinutes != null &&
        row.lastCheckinAt != null &&
        now.getTime() - row.lastCheckinAt.getTime() > 2 * info.expectedCadenceMinutes * 60_000;
      return {
        agent_id: row.id,
        label: row.label,
        last_check_in_at: row.lastCheckinAt?.toISOString() ?? null,
        wake_mode: info.wakeMode,
        expected_cadence_minutes: info.expectedCadenceMinutes,
        stale,
        paused: row.paused || settings.pause_all,
        pause_violation_at: row.pauseViolationAt?.toISOString() ?? null,
        wake_registered: Boolean(row.wakeWebhookUrl),
        setup_protocol_version: row.setupProtocolVersion,
        setup_stale: row.setupProtocolVersion !== PROTOCOL_VERSION,
        setup_permissions: row.setupPermissions,
        usage_remaining_pct: row.lastUsageRemainingPct,
        usage_resets_at: row.lastUsageResetsAt?.toISOString() ?? null,
        capabilities: row.capabilities ?? [],
        capabilities_updated_at: row.capabilitiesUpdatedAt?.toISOString() ?? null,
        agent_type: row.agentType,
        role: row.role,
        registry_status: row.registryStatus,
      };
    });
  }

  // --- W-4 gaps (Phase 7) ---
  //
  // Owner kill switch (W-4.1), wake subscriptions (W-4.2), the secret
  // scanner gate (W-4.3), the Results inbox (W-4.4), setup
  // acknowledgement (W-4.5), usage display/alerts (W-4.6), hand-off
  // approval mode (W-4.7) and the owner export (W-4.8). Owner control
  // lives on the owner page; these Hub methods are the single
  // implementation every surface calls.

  private get defaultLowUsageThresholdPct(): number {
    const n = this.cfg.lowUsageThresholdPct;
    return n != null && n > 0 && n < 100 ? n : 20;
  }

  /** The W-4 owner settings, merged over the defaults. */
  async getW4Settings(): Promise<W4Settings> {
    const [row] = await this.db.select().from(s.relaySettings).where(eq(s.relaySettings.key, "w4"));
    const raw = (row?.value ?? {}) as Partial<W4Settings>;
    const modes = (v: unknown): Record<string, HandoffMode> => {
      const out: Record<string, HandoffMode> = {};
      if (v && typeof v === "object") {
        for (const [k, mode] of Object.entries(v as Record<string, unknown>)) {
          if (mode === "through" || mode === "approval") out[k] = mode;
        }
      }
      return out;
    };
    return {
      pause_all: raw.pause_all === true,
      low_usage_threshold_pct:
        typeof raw.low_usage_threshold_pct === "number" &&
        raw.low_usage_threshold_pct > 0 &&
        raw.low_usage_threshold_pct < 100
          ? raw.low_usage_threshold_pct
          : this.defaultLowUsageThresholdPct,
      handoff_default: raw.handoff_default === "approval" ? "approval" : "through",
      handoff_by_agent: modes(raw.handoff_by_agent),
      handoff_by_goal: modes(raw.handoff_by_goal),
    };
  }

  /** Owner-only: replace the given W-4 settings (owner page forms). */
  async setW4Settings(patch: Partial<W4Settings>): Promise<W4Settings> {
    const current = await this.getW4Settings();
    const next: W4Settings = {
      pause_all: patch.pause_all !== undefined ? patch.pause_all === true : current.pause_all,
      low_usage_threshold_pct:
        patch.low_usage_threshold_pct !== undefined &&
        patch.low_usage_threshold_pct > 0 &&
        patch.low_usage_threshold_pct < 100
          ? patch.low_usage_threshold_pct
          : current.low_usage_threshold_pct,
      handoff_default:
        patch.handoff_default === "approval" || patch.handoff_default === "through"
          ? patch.handoff_default
          : current.handoff_default,
      handoff_by_agent: patch.handoff_by_agent !== undefined ? patch.handoff_by_agent : current.handoff_by_agent,
      handoff_by_goal: patch.handoff_by_goal !== undefined ? patch.handoff_by_goal : current.handoff_by_goal,
    };
    await this.db
      .insert(s.relaySettings)
      .values({ key: "w4", value: next, updatedAt: new Date() })
      .onConflictDoUpdate({ target: s.relaySettings.key, set: { value: next, updatedAt: new Date() } });
    await this.audit("owner", "w4.settings_updated", "w4", { ...next });
    return next;
  }

  // Kill switch (W-4.1). Effective pause = the agent's own flag OR the
  // pause-all flag. It composes with budget-cap pausing: check_in's
  // `paused` is true when either applies, and each keeps its own object
  // (`pause` / `budget`) so the agent can tell why.

  /** Effective owner-pause state for one agent. */
  async pauseState(agentId: string): Promise<{ ownerPaused: boolean; pauseAll: boolean; pausedAt: string | null }> {
    const settings = await this.getW4Settings();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    return {
      ownerPaused: Boolean(row?.paused) || settings.pause_all,
      pauseAll: settings.pause_all,
      pausedAt: row?.pausedAt?.toISOString() ?? null,
    };
  }

  /** Owner-only: pause or resume one agent. */
  async setAgentPaused(agentId: string, paused: boolean): Promise<void> {
    const id = agentId.trim();
    if (!id) throw new HubError("w4_invalid", "agent_id is required to pause or resume an agent");
    const now = new Date();
    await this.db
      .insert(s.agents)
      .values({ id, label: id, paused, pausedAt: paused ? now : null })
      .onConflictDoUpdate({
        target: s.agents.id,
        set: paused
          ? { paused: true, pausedAt: now, pauseViolationAt: null, pauseViolationNotifiedAt: null }
          : { paused: false, pausedAt: null, pauseViolationAt: null, pauseViolationNotifiedAt: null },
      });
    await this.audit("owner", paused ? "agent.paused" : "agent.resumed", id, {});
    this.postWebhook({ event: paused ? "agent.paused" : "agent.resumed", agent_id: id, at: now.toISOString() });
    this.notifyAgent(id, paused ? "paused" : "resumed", paused ? "paused" : "resumed");
  }

  /** Owner-only: the pause-all kill switch. Individual pauses are untouched. */
  async setPauseAll(paused: boolean): Promise<W4Settings> {
    const settings = await this.setW4Settings({ pause_all: paused });
    await this.audit("owner", paused ? "agent.pause_all" : "agent.resume_all", "all", {});
    const rows = await this.db.select({ id: s.agents.id }).from(s.agents);
    for (const r of rows) this.notifyAgent(r.id, paused ? "paused" : "resumed", paused ? "paused" : "resumed");
    return settings;
  }

  /**
   * Flag work attempted while paused (W-4.1): audit every attempt, and
   * notify the owner (push + webhook) once per pause episode. The flag
   * itself is the agents-row timestamp the owner/status pages render.
   */
  private async flagPauseViolation(agentId: string, what: string, taskId?: string): Promise<void> {
    const now = new Date();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    const alreadyNotified = row?.pauseViolationNotifiedAt != null;
    await this.db
      .update(s.agents)
      .set({ pauseViolationAt: now, ...(alreadyNotified ? {} : { pauseViolationNotifiedAt: now }) })
      .where(eq(s.agents.id, agentId));
    await this.audit(agentId, "agent.pause_violation", agentId, { what, task_id: taskId ?? null });
    if (!alreadyNotified) {
      this.postWebhook({
        event: "agent.pause_violation",
        agent_id: agentId,
        what,
        task_id: taskId ?? null,
        at: now.toISOString(),
      });
      this.hooks.onOwnerAlert?.(
        "Relay: paused agent kept working",
        `${agentId} tried to ${what} while paused${taskId ? ` (task ${taskId})` : ""}. Relay flagged it on the status page.`,
      );
    }
  }

  /**
   * Record a check-in usage report (W-4.6): denormalize remaining_pct /
   * resets_at onto the agent row for display, and run the low-usage
   * alert state machine — notify once on crossing at/below the owner's
   * threshold, stay quiet while low, re-arm on recovery above it.
   */
  private async noteUsageReport(agent: AgentIdentity, usage: unknown): Promise<void> {
    const u = (usage ?? {}) as { remaining_pct?: unknown; resets_at?: unknown };
    const remaining = typeof u.remaining_pct === "number" && Number.isFinite(u.remaining_pct)
      ? Math.min(100, Math.max(0, u.remaining_pct))
      : null;
    if (remaining === null) return;
    const resetsAt =
      typeof u.resets_at === "string" && Number.isFinite(Date.parse(u.resets_at))
        ? new Date(u.resets_at)
        : null;
    const settings = await this.getW4Settings();
    const threshold = settings.low_usage_threshold_pct;
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agent.agentId));
    const wasAlerted = row?.lowUsageAlerted ?? false;
    const low = remaining <= threshold;
    await this.db
      .update(s.agents)
      .set({
        lastUsageRemainingPct: remaining,
        ...(resetsAt ? { lastUsageResetsAt: resetsAt } : {}),
        lowUsageAlerted: low,
      })
      .where(eq(s.agents.id, agent.agentId));
    if (low && !wasAlerted) {
      await this.audit(agent.agentId, "usage.low", agent.agentId, {
        remaining_pct: remaining,
        threshold_pct: threshold,
        resets_at: resetsAt?.toISOString() ?? null,
      });
      this.postWebhook({
        event: "usage.low",
        agent_id: agent.agentId,
        remaining_pct: remaining,
        threshold_pct: threshold,
        resets_at: resetsAt?.toISOString() ?? null,
        at: new Date().toISOString(),
      });
      this.hooks.onOwnerAlert?.(
        "Relay: agent usage low",
        `${agent.agentLabel} (${agent.agentId}) reports ${remaining}% usage remaining` +
          `${resetsAt ? `, resetting ${resetsAt.toISOString()}` : ""} — at or below your ${threshold}% alert threshold.`,
      );
    }
  }

  /** Throw agent_paused when the owner has paused this agent. */
  private async assertNotOwnerPaused(agentId: string): Promise<void> {
    const state = await this.pauseState(agentId);
    if (state.ownerPaused) {
      throw new HubError(
        "agent_paused",
        `agent ${agentId} is paused by the owner${state.pauseAll ? " (pause-all is on)" : ""}; ` +
          "new work is stopped until the owner resumes it",
      );
    }
  }

  // Wake subscriptions (W-4.2). An agent registers {webhook_url, secret}
  // at check-in; Relay POSTs a signed wake event when work arrives for
  // that agent. Signing follows the PRD webhook pattern: header
  // X-Relay-Signature: sha256=<HMAC-SHA256(secret, timestamp + "." + body)>
  // with X-Relay-Timestamp and a unique X-Relay-Event-Id; receivers
  // reject signatures older than 5 minutes.

  /** Validate + store a wake subscription reported at check-in. */
  private async registerWake(agentId: string, wake: { webhook_url?: unknown; secret?: unknown }): Promise<void> {
    const url = typeof wake.webhook_url === "string" ? wake.webhook_url.trim() : "";
    const secret = typeof wake.secret === "string" ? wake.secret : "";
    if (!url && !secret) return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new HubError("wake_invalid", "wake.webhook_url must be a valid URL");
    }
    const localHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname.endsWith(".ts.net") ||
        parsed.hostname.endsWith(".local"));
    if (parsed.protocol !== "https:" && !localHttp) {
      throw new HubError(
        "wake_invalid",
        "wake.webhook_url must be https (http is allowed only for localhost / tailnet hosts)",
      );
    }
    if (parsed.username || parsed.password) {
      throw new HubError("wake_invalid", "wake.webhook_url must not embed credentials");
    }
    if (secret.length < 16) {
      throw new HubError("wake_invalid", "wake.secret must be at least 16 characters (generate a long random secret)");
    }
    await this.db
      .update(s.agents)
      .set({ wakeWebhookUrl: url, wakeSecret: secret })
      .where(eq(s.agents.id, agentId));
    await this.audit(agentId, "agent.wake_registered", agentId, { webhook_host: parsed.host });
  }

  /**
   * Capability declaration (Phase 8, W-5.6): validate and store the
   * agent's full capability snapshot. Absent from a check-in = unchanged
   * (handled by the caller); present = replaces, including an empty list.
   */
  private async declareCapabilities(agent: AgentIdentity, raw: unknown, at: Date): Promise<void> {
    if (!Array.isArray(raw)) {
      throw new HubError("capability_invalid", "capabilities must be an array of {name, detail?}");
    }
    if (raw.length > CAPABILITY_MAX_ENTRIES) {
      throw new HubError(
        "capability_invalid",
        `capabilities holds at most ${CAPABILITY_MAX_ENTRIES} entries; got ${raw.length}`,
      );
    }
    const byName = new Map<string, Capability>();
    for (const entry of raw) {
      const e = entry as { name?: unknown; detail?: unknown } | null;
      if (!e || typeof e !== "object" || !isCapabilityName(e.name)) {
        throw new HubError(
          "capability_invalid",
          "each capability needs a snake_case name (lowercase letters, digits, underscores; " +
            `max ${CAPABILITY_NAME_MAX} chars), e.g. "gmail" or "local_exec"`,
        );
      }
      let detail: string | undefined;
      if (e.detail !== undefined) {
        if (typeof e.detail !== "string" || e.detail.length > CAPABILITY_DETAIL_MAX) {
          throw new HubError(
            "capability_invalid",
            `capability detail must be a string of at most ${CAPABILITY_DETAIL_MAX} characters`,
          );
        }
        detail = e.detail.trim() || undefined;
      }
      byName.set(e.name, detail ? { name: e.name, detail } : { name: e.name });
    }
    const capabilities = [...byName.values()];
    // Secret scanner (W-4.3) applies to the free-text detail.
    await this.assertNoSecrets(
      agent,
      "check_in capabilities",
      capabilities.filter((c) => c.detail).map((c) => ({ field: `capabilities.${c.name}.detail`, value: c.detail! })),
    );
    await this.db
      .update(s.agents)
      .set({ capabilities, capabilitiesUpdatedAt: at })
      .where(eq(s.agents.id, agent.agentId));
    await this.audit(agent.agentId, "agent.capabilities_declared", agent.agentId, {
      capabilities: capabilities.map((c) => c.name),
    });
  }

  /** Fire-and-forget signed wake event to one agent, if it subscribed. */
  private fireWake(agentId: string, reason: string, detail: Record<string, unknown> = {}): void {
    void (async () => {
      try {
        const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
        if (!row?.wakeWebhookUrl || !row.wakeSecret) return;
        const body = JSON.stringify({
          event: "relay.wake",
          reason,
          agent_id: agentId,
          at: new Date().toISOString(),
          ...detail,
        });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac("sha256", row.wakeSecret)
          .update(`${timestamp}.${body}`)
          .digest("hex");
        const res = await fetch(row.wakeWebhookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-relay-timestamp": timestamp,
            "x-relay-signature": `sha256=${signature}`,
            "x-relay-event-id": randomUUID(),
          },
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) this.log(`wake webhook for ${agentId} (${reason}) returned HTTP ${res.status}`);
      } catch (err) {
        this.log(`wake webhook for ${agentId} (${reason}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }

  /** Waiting-work counts per agent — what "Tell it now" names (W-4.2). */
  async agentWaitingCounts(): Promise<AgentWaitingView[]> {
    await this.releaseExpiredLeases();
    const roster = await this.agentRoster();
    const open = await this.db.select().from(s.tasks).where(eq(s.tasks.status, "open"));
    const decided = await this.db
      .select()
      .from(s.approvals)
      .where(
        and(
          isNull(s.approvals.deliveredAt),
          inArray(s.approvals.status, ["approved", "denied", "answered", "expired"]),
        ),
      );
    return roster.map((r) => ({
      agent_id: r.agent_id,
      label: r.label,
      open_tasks: open.filter((t) => t.assigneeAgentId === r.agent_id).length,
      pending_answers: decided.filter((a) => a.agentId === r.agent_id).length,
    }));
  }


  // Outbound triggers (Phase 11, W-10.1/W-10.2). The owner configures
  // an external trigger per agent on the agents page; the dispatcher
  // (src/wake-dispatcher.ts) owns debounce/caps/signing/SSRF rules.
  // The trigger secret is write-only: no view, export or API returns it.

  private async loadTriggerConfig(agentId: string): Promise<TriggerConfig | null> {
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    if (!row) return null;
    return {
      type: (TRIGGER_TYPES as readonly string[]).includes(row.triggerType)
        ? (row.triggerType as TriggerType)
        : "none",
      url: row.triggerUrl,
      secret: row.triggerSecret,
      enabled: row.triggerEnabled && row.registryStatus !== "retired",
      dailyCap: row.triggerDailyCap,
      wakesToday: row.triggerWakesToday,
      wakesDay: row.triggerWakesDay,
      lastFiredAt: row.triggerLastFiredAt,
    };
  }

  private async recordTriggerResult(agentId: string, outcome: WakeOutcome, firedAt: Date): Promise<void> {
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    if (!row) return;
    const today = firedAt.toISOString().slice(0, 10);
    await this.db
      .update(s.agents)
      .set({
        triggerLastFiredAt: firedAt,
        triggerLastResult: outcome.result,
        triggerWakesDay: today,
        triggerWakesToday: row.triggerWakesDay === today ? row.triggerWakesToday + 1 : 1,
      })
      .where(eq(s.agents.id, agentId));
  }

  /**
   * Owner-only: set/replace an agent's outbound trigger. A blank secret
   * keeps the stored one (the UI never shows it, so edit forms submit
   * blank); type "none" clears URL + secret and disables. Audit records
   * the host only, never the secret or full URL path.
   */
  async setAgentTrigger(
    agentId: string,
    args: {
      type: string;
      url?: string;
      secret?: string;
      enabled?: boolean;
      dailyCap?: number | null;
    },
  ): Promise<RegistryAgentView> {
    const id = agentId.trim();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (!row) throw new HubError("agent_registry_invalid", `unknown agent: ${id}`);
    if (!(TRIGGER_TYPES as readonly string[]).includes(args.type)) {
      throw new HubError("wake_invalid", `trigger type must be one of ${TRIGGER_TYPES.join(", ")}`);
    }
    const type = args.type as TriggerType;
    if (
      args.dailyCap !== undefined &&
      args.dailyCap !== null &&
      (!Number.isInteger(args.dailyCap) || args.dailyCap < 1 || args.dailyCap > 10_000)
    ) {
      throw new HubError("wake_invalid", "trigger daily cap must be blank or 1..10000");
    }
    if (type === "none") {
      await this.db
        .update(s.agents)
        .set({
          triggerType: "none",
          triggerUrl: null,
          triggerSecret: null,
          triggerEnabled: false,
          triggerDailyCap: args.dailyCap !== undefined ? args.dailyCap : row.triggerDailyCap,
        })
        .where(eq(s.agents.id, id));
      await this.audit("owner", "agent.trigger_cleared", id, {});
      return (await this.getRegistryAgent(id))!;
    }
    const url = (args.url ?? row.triggerUrl ?? "").trim();
    if (!url) throw new HubError("wake_invalid", "trigger URL is required");
    let parsed: URL;
    try {
      parsed = validateTriggerUrl(url);
    } catch (err) {
      throw new HubError("wake_invalid", err instanceof Error ? err.message : String(err));
    }
    if (type === "claude_code_routine" && parsed.hostname !== "api.anthropic.com") {
      throw new HubError(
        "wake_invalid",
        "a Claude Code routine trigger URL must be the api.anthropic.com fire URL from the routine's API trigger",
      );
    }
    const secret = args.secret?.trim() ? args.secret.trim() : row.triggerSecret;
    if (!secret || secret.length < 16) {
      throw new HubError(
        "wake_invalid",
        type === "claude_code_routine"
          ? "paste the routine's bearer token (shown once when the API trigger was created)"
          : "trigger secret must be at least 16 characters",
      );
    }
    const enabled = args.enabled !== undefined ? args.enabled : true;
    await this.db
      .update(s.agents)
      .set({
        triggerType: type,
        triggerUrl: url,
        triggerSecret: secret,
        triggerEnabled: enabled,
        triggerDailyCap: args.dailyCap !== undefined ? args.dailyCap : row.triggerDailyCap,
      })
      .where(eq(s.agents.id, id));
    await this.audit("owner", "agent.trigger_updated", id, {
      trigger_type: type,
      trigger_host: parsed.host,
      enabled,
      daily_cap: args.dailyCap !== undefined ? args.dailyCap : row.triggerDailyCap,
      secret_rotated: Boolean(args.secret?.trim()),
    });
    return (await this.getRegistryAgent(id))!;
  }

  /** Owner-only: fire the agent's trigger once, now, and report the outcome. */
  async testFireTrigger(agentId: string): Promise<WakeOutcome> {
    const id = agentId.trim();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (!row) throw new HubError("agent_registry_invalid", `unknown agent: ${id}`);
    return this.wakeDispatcher.testFire(id);
  }

  /**
   * Notify an agent work arrived: the W-4.2 agent-registered wake
   * webhook and the W-10.1 owner-configured trigger, both
   * fire-and-forget. Reasons may differ (the webhook keeps its
   * historical vocabulary).
   */
  private notifyAgent(
    agentId: string,
    wakeReason: string,
    triggerReason: WakeReason,
    detail: Record<string, unknown> = {},
  ): void {
    this.fireWake(agentId, wakeReason, detail);
    this.wakeDispatcher.dispatch(agentId, triggerReason, detail);
  }

  // Secret scanner gate (W-4.3): scan before anything is stored. The
  // rejection names the field and the kind — never the secret — and the
  // owner is told it happened (audit + webhook + push).

  private async assertNoSecrets(
    agent: AgentIdentity,
    surface: string,
    fields: { field: string; value: string | null | undefined }[],
  ): Promise<void> {
    const hit = scanFields(fields);
    if (!hit) return;
    await this.audit(agent.agentId, "secret.detected", surface, { field: hit.field, kind: hit.kind });
    this.postWebhook({
      event: "secret.detected",
      agent_id: agent.agentId,
      surface,
      field: hit.field,
      kind: hit.kind,
      at: new Date().toISOString(),
    });
    this.hooks.onOwnerAlert?.(
      "Relay: secret blocked",
      `${agent.agentLabel} (${agent.agentId}) sent ${secretKindLabel(hit.kind)} in ${surface} field "${hit.field}"; ` +
        "Relay rejected it and stored nothing.",
    );
    throw new HubError(
      "secret_detected",
      `${surface} rejected: field "${hit.field}" appears to contain ${secretKindLabel(hit.kind)}. ` +
        "Relay does not store credentials — remove the secret, refer to it by where it lives instead of by value, and retry.",
    );
  }

  // Results inbox (W-4.4): finished tasks with their reviews joined on
  // review_of. Requesting a review is an owner action; the review task
  // carries the original title/instructions/result in its instructions
  // (the owner choosing the reviewer is the owner choosing to share that
  // result with them) and the original's kb_refs, which still resolve
  // against the reviewer's visibility at claim time.

  async listResults(limit = 50): Promise<ResultInboxEntry[]> {
    const done = await this.db
      .select()
      .from(s.tasks)
      .where(eq(s.tasks.status, "done"))
      .orderBy(desc(s.tasks.completedAt))
      .limit(Math.min(Math.max(limit, 1), 200));
    const reviews = await this.db
      .select()
      .from(s.tasks)
      .where(sql`${s.tasks.reviewOf} IS NOT NULL`)
      .orderBy(asc(s.tasks.createdAt));
    return done.map((t) => ({
      task: toView(t),
      reviews: reviews
        .filter((r) => r.reviewOf === t.id)
        .map((r) => ({
          task_id: r.id,
          reviewer_agent_id: r.assigneeAgentId ?? r.resultByAgentId,
          status: r.status as TaskStatus,
          verdict: r.resultSummary,
          created_at: r.createdAt.toISOString(),
          completed_at: r.completedAt?.toISOString() ?? null,
        })),
    }));
  }

  /** Owner-only: assign a second agent to review a finished task. */
  async requestReview(taskId: string, reviewerAgentId: string): Promise<TaskView> {
    const original = await this.getTask(taskId);
    if (!original) throw new HubError("task_not_found", `no such task: ${taskId}`);
    if (original.status !== "done") {
      throw new HubError("task_not_done", `task ${taskId} is ${original.status}; only a finished task can be reviewed`);
    }
    const reviewer = reviewerAgentId.trim();
    if (!reviewer) throw new HubError("review_invalid", "reviewer_agent_id is required");
    if (reviewer === original.resultByAgentId) {
      throw new HubError(
        "review_invalid",
        `${reviewer} produced this result; a review needs a second agent`,
      );
    }
    await this.assertNotOwnerPaused(reviewer);
    await this.assertNotCapped(reviewer);
    const now = new Date();
    const row: TaskRow = {
      id: newId("tsk"),
      title: `Review: ${original.title}`,
      instructions:
        `Second-agent review of task ${original.id}, requested by the owner from the Results inbox.\n\n` +
        `Original task title: ${original.title}\n\nOriginal instructions:\n${original.instructions}\n\n` +
        `Result posted by ${original.resultByAgentId ?? "unknown"}:\n${original.resultSummary ?? "(no summary)"}\n\n` +
        "Verify the result against the original task: claim this review task, check the work, then post your " +
        'verdict as the result summary, starting with "Confirmed" or "Disputed" followed by the evidence. ' +
        "If attached KB references are withheld from you, say so in the verdict instead of guessing.",
      status: "open",
      createdByAgentId: "owner",
      assigneeAgentId: reviewer,
      leaseOwnerAgentId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultByAgentId: null,
      parentTaskId: null,
      goalId: original.goalId,
      hopCount: 0,
      replayOf: null,
      replayedAs: null,
      kbRefs: original.kbRefs,
      reviewOf: original.id,
      handoffApprovalId: null,
      claimedAt: null,
      resultDeliveredToCreatorAt: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await this.db.insert(s.tasks).values(row);
    await this.audit("owner", "task.review_requested", original.id, {
      review_task_id: row.id,
      reviewer_agent_id: reviewer,
    });
    const view = toView(row);
    this.fireWebhook("task.created", view);
    this.notifyAgent(reviewer, "task_assigned", "task_assigned", { task_id: row.id });
    return view;
  }

  // Hand-off approval mode (W-4.7). Resolution: per-goal mode wins over
  // per-delegating-agent mode wins over the default. Default "through"
  // preserves pre-Phase-7 behaviour exactly, plan gate included.

  private handoffModeFor(settings: W4Settings, creatorAgentId: string, goalId: string | null): HandoffMode {
    if (goalId && settings.handoff_by_goal[goalId]) return settings.handoff_by_goal[goalId];
    return settings.handoff_by_agent[creatorAgentId] ?? settings.handoff_default;
  }

  /**
   * Reconcile pending_approval tasks with their gating approvals: an
   * approved hand-off opens (and wakes its assignee), a denied/expired
   * one is cancelled. Runs lazily, like lease/approval expiry.
   */
  private async syncHandoffApprovals(): Promise<void> {
    await this.expireApprovals();
    const pending = await this.db.select().from(s.tasks).where(eq(s.tasks.status, "pending_approval"));
    for (const task of pending) {
      if (!task.handoffApprovalId) continue;
      const [appr] = await this.db.select().from(s.approvals).where(eq(s.approvals.id, task.handoffApprovalId));
      if (!appr) continue;
      if (appr.status === "approved") {
        await this.db
          .update(s.tasks)
          .set({ status: "open", updatedAt: new Date() })
          .where(and(eq(s.tasks.id, task.id), eq(s.tasks.status, "pending_approval")));
        await this.audit("relay", "task.handoff_approved", task.id, { approval_id: appr.id });
        if (task.assigneeAgentId) this.notifyAgent(task.assigneeAgentId, "task_assigned", "task_assigned", { task_id: task.id });
      } else if (appr.status === "denied" || appr.status === "expired") {
        await this.db
          .update(s.tasks)
          .set({
            status: "cancelled",
            resultSummary: `Hand-off ${appr.status} by the owner; the task was never made claimable.`,
            updatedAt: new Date(),
          })
          .where(and(eq(s.tasks.id, task.id), eq(s.tasks.status, "pending_approval")));
        await this.audit("relay", "task.handoff_denied", task.id, { approval_id: appr.id, status: appr.status });
      }
    }
  }

  // Owner export (W-4.8): everything Relay holds, minus credentials.
  // OAuth clients/codes/tokens, push subscription keys, wake secrets and
  // every env secret are excluded by construction — the export is built
  // from explicit field lists, never by dumping tables wholesale.

  async ownerExport(): Promise<Record<string, unknown>> {
    const [agents, tasks, results, docs, versions, proposals, approvals, rules, caps, audit, boss, checkIns] =
      await Promise.all([
        this.db.select().from(s.agents).orderBy(asc(s.agents.id)),
        this.db.select().from(s.tasks).orderBy(asc(s.tasks.createdAt)),
        this.db.select().from(s.taskResults).orderBy(asc(s.taskResults.id)),
        this.db.select().from(s.kbDocuments).orderBy(asc(s.kbDocuments.path)),
        this.db.select().from(s.kbVersions).orderBy(asc(s.kbVersions.id)),
        this.db.select().from(s.kbProposals).orderBy(asc(s.kbProposals.createdAt)),
        this.db.select().from(s.approvals).orderBy(asc(s.approvals.createdAt)),
        this.listApprovalRules(),
        this.listAgentCaps(),
        this.db.select().from(s.auditEvents).orderBy(asc(s.auditEvents.id)),
        this.getBossRow(),
        this.db.select().from(s.checkIns).orderBy(asc(s.checkIns.id)),
      ]);
    const iso = (d: Date | null) => d?.toISOString() ?? null;
    const data: Record<string, unknown> = {
      exported_at: new Date().toISOString(),
      protocol_version: PROTOCOL_VERSION,
      excluded:
        "Credentials are never exported: OAuth clients/codes/tokens, agent bearer tokens, push subscription keys, wake secrets, " +
        "and all environment secrets are omitted. Wake webhook and trigger URLs are included; their secrets are not.",
      agents: agents.map((a) => ({
        id: a.id,
        label: a.label,
        last_status: a.lastStatus,
        last_checkin_at: iso(a.lastCheckinAt),
        wake_mode: a.wakeMode,
        expected_cadence_minutes: a.expectedCadenceMinutes,
        trust_tier: a.trustTier,
        paused: a.paused,
        wake_webhook_url: a.wakeWebhookUrl,
        trigger_type: a.triggerType,
        trigger_url: a.triggerUrl,
        trigger_enabled: a.triggerEnabled,
        trigger_daily_cap: a.triggerDailyCap,
        trigger_last_fired_at: iso(a.triggerLastFiredAt),
        trigger_last_result: a.triggerLastResult,
        setup_protocol_version: a.setupProtocolVersion,
        setup_permissions: a.setupPermissions,
        capabilities: a.capabilities ?? [],
        capabilities_updated_at: iso(a.capabilitiesUpdatedAt),
        agent_type: a.agentType,
        role: a.role,
        compartments: a.compartments,
        tool_permissions: a.toolPermissions,
        transport: a.transport,
        auth_method: a.authMethod,
        registry_status: a.registryStatus,
        first_checkin_at: iso(a.firstCheckinAt),
        retired_at: iso(a.retiredAt),
        last_usage_remaining_pct: a.lastUsageRemainingPct,
        last_usage_resets_at: iso(a.lastUsageResetsAt),
        created_at: iso(a.createdAt),
      })),
      tasks: tasks.map(toView),
      task_results: results.map((r) => ({
        id: r.id, task_id: r.taskId, agent_id: r.agentId, agent_label: r.agentLabel,
        summary: r.summary, at: iso(r.at),
      })),
      kb_documents: docs.map(kbDocToView),
      kb_versions: versions.map((v) => ({
        id: v.id, document_id: v.documentId, version: v.version, title: v.title, body: v.body,
        changed_by_agent_id: v.changedByAgentId, proposal_id: v.proposalId, created_at: iso(v.createdAt),
      })),
      kb_proposals: proposals.map((p) => kbProposalToView(p)),
      approvals: approvals.map(approvalToView),
      approval_rules: rules,
      agent_caps: caps,
      audit_events: audit.map((e) => ({
        id: e.id, actor_agent_id: e.actorAgentId, action: e.action, target: e.target,
        detail: e.detail, at: iso(e.at),
      })),
      boss_lease: {
        holder_agent_id: boss.holderAgentId,
        lease_expires_at: iso(boss.leaseExpiresAt),
        goal_brief: boss.goalBrief,
      },
      check_ins: checkIns.map((c) => ({
        id: c.id, agent_id: c.agentId, agent_label: c.agentLabel, status: c.status,
        usage: c.usage, at: iso(c.at),
      })),
      settings: { trust: await this.getTrustSettings(), w4: await this.getW4Settings() },
    };
    await this.audit("owner", "owner.export", "export", {
      tasks: tasks.length,
      kb_documents: docs.length,
      approvals: approvals.length,
      audit_events: audit.length,
    });
    return data;
  }


  // --- Boss lease (Phase 4, TK-5) ---
  //
  // Boss duties are held under a lease, like task claims. Any agent may
  // claim a free or expired lease — who *should* (Muse primary, Dots
  // backup) is policy in the agents' setup messages, not Relay enforcement.

  private async getBossRow(): Promise<BossLeaseRow> {
    const [row] = await this.db.select().from(s.bossLease).where(eq(s.bossLease.id, 1));
    if (row) return row;
    // Defensive: the Phase 4 migration seeds the singleton row, but a read
    // should never fail over its absence.
    await this.db.insert(s.bossLease).values({ id: 1 }).onConflictDoNothing();
    const [created] = await this.db.select().from(s.bossLease).where(eq(s.bossLease.id, 1));
    return created;
  }

  private bossLive(row: BossLeaseRow, now: Date = new Date()): boolean {
    return row.holderAgentId != null && row.leaseExpiresAt != null && row.leaseExpiresAt > now;
  }

  async bossStatus(agent: AgentIdentity): Promise<BossView> {
    const row = await this.getBossRow();
    const live = this.bossLive(row);
    return {
      holder_agent_id: live ? row.holderAgentId : null,
      lease_expires_at: live ? row.leaseExpiresAt!.toISOString() : null,
      goal_brief: row.goalBrief,
      you_are_boss: live && row.holderAgentId === agent.agentId,
    };
  }

  /**
   * Claim or renew the boss lease. Succeeds when the lease is free,
   * expired, or already the caller's; fails with boss_held while another
   * agent's lease is live. Passing goal_brief stores/updates the brief;
   * omitting it keeps the stored one. On a takeover the response carries
   * the previous holder and their brief (failover context, TK-5).
   */
  async bossClaim(agent: AgentIdentity, args: { goalBrief?: string } = {}): Promise<BossClaimView> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.bossLeaseMs);
    const outcome = await this.db.transaction(async (tx) => {
      await tx.insert(s.bossLease).values({ id: 1 }).onConflictDoNothing();
      const [row] = await tx.select().from(s.bossLease).where(eq(s.bossLease.id, 1)).for("update");
      if (this.bossLive(row, now) && row.holderAgentId !== agent.agentId) {
        throw new HubError(
          "boss_held",
          `the boss lease is held by ${row.holderAgentId} until ${row.leaseExpiresAt!.toISOString()}`,
        );
      }
      const previousHolder = row.holderAgentId;
      const failover = previousHolder != null && previousHolder !== agent.agentId;
      const previousBrief = failover ? row.goalBrief : null;
      const brief = args.goalBrief !== undefined ? args.goalBrief : row.goalBrief;
      await tx
        .update(s.bossLease)
        .set({ holderAgentId: agent.agentId, leaseExpiresAt: expiresAt, goalBrief: brief, updatedAt: now })
        .where(eq(s.bossLease.id, 1));
      return { failover, previousHolder: failover ? previousHolder : null, previousBrief, brief };
    });
    const view: BossClaimView = {
      holder_agent_id: agent.agentId,
      lease_expires_at: expiresAt.toISOString(),
      goal_brief: outcome.brief,
      failover: outcome.failover,
      previous_holder_agent_id: outcome.previousHolder,
      previous_goal_brief: outcome.previousBrief,
    };
    this.postWebhook({
      event: "boss.claimed",
      boss: {
        holder_agent_id: view.holder_agent_id,
        previous_holder_agent_id: view.previous_holder_agent_id,
        failover: view.failover,
        lease_expires_at: view.lease_expires_at,
      },
      at: now.toISOString(),
    });
    return view;
  }

  private async releaseExpiredLeases(): Promise<void> {
    await this.db
      .update(s.tasks)
      .set({ status: "open", leaseOwnerAgentId: null, leaseExpiresAt: null, claimedAt: null, updatedAt: new Date() })
      .where(and(eq(s.tasks.status, "claimed"), lt(s.tasks.leaseExpiresAt, new Date())));
  }

  private async getTask(taskId: string): Promise<TaskRow | undefined> {
    const [row] = await this.db.select().from(s.tasks).where(eq(s.tasks.id, taskId));
    return row;
  }

  async checkIn(
    agent: AgentIdentity,
    args: {
      status?: string;
      usage?: unknown;
      kb_cursor?: string;
      /** Setup acknowledgement (Phase 7, W-4.5). */
      setup?: { protocol_version?: unknown; permissions_accepted?: unknown; permissions_declined?: unknown };
      /** Wake subscription registration (Phase 7, W-4.2). */
      wake?: { webhook_url?: unknown; secret?: unknown };
      /** Capability declaration (Phase 8, W-5.6): full snapshot when present. */
      capabilities?: unknown;
    },
  ): Promise<CheckInResult> {
    await this.releaseExpiredLeases();
    await this.syncHandoffApprovals();
    const at = new Date();
    const [registryRow] = await this.db.select().from(s.agents).where(eq(s.agents.id, agent.agentId));
    if (registryRow?.registryStatus === "retired") {
      throw new HubError("agent_retired", `agent '${agent.agentId}' has been retired by the owner`);
    }
    const wakeSeed = this.wakeSeedFor(agent.agentId);
    // Registry rows keep the owner-set label (W-6.1); legacy rows keep
    // following the label the agent presents, as before Phase 9.
    const insertAgent = this.db.insert(s.agents).values({
      id: agent.agentId,
      label: agent.agentLabel,
      wakeMode: wakeSeed.wakeMode,
      expectedCadenceMinutes: wakeSeed.expectedCadenceMinutes,
    });
    if (registryRow?.agentType) {
      await insertAgent.onConflictDoNothing();
    } else {
      await insertAgent.onConflictDoUpdate({ target: s.agents.id, set: { label: agent.agentLabel } });
    }
    // First check-in (W-6.6): stamp it, and flip a pending registry
    // entry to active — onboarding is complete when the agent shows up.
    await this.db
      .update(s.agents)
      .set({
        firstCheckinAt: registryRow?.firstCheckinAt ?? at,
        ...(registryRow?.registryStatus === "pending" ? { registryStatus: "active" } : {}),
      })
      .where(eq(s.agents.id, agent.agentId));
    if (registryRow?.registryStatus === "pending") {
      await this.audit(agent.agentId, "agent.onboarded", agent.agentId, {
        agent_type: registryRow.agentType,
        setup_protocol_version:
          args.setup && typeof args.setup.protocol_version === "string" ? args.setup.protocol_version : null,
      });
      this.hooks.onOwnerAlert?.(
        "Relay: new agent checked in",
        `${registryRow.label} (${agent.agentId}) completed onboarding with its first check-in.`,
      );
    }
    // Rows created before Phase 4 (or at OAuth consent) have no wake seed
    // yet; fill it in on first check-in without overwriting a stored value.
    await this.db
      .update(s.agents)
      .set({ wakeMode: wakeSeed.wakeMode, expectedCadenceMinutes: wakeSeed.expectedCadenceMinutes })
      .where(and(eq(s.agents.id, agent.agentId), isNull(s.agents.wakeMode)));
    await this.db.insert(s.checkIns).values({
      agentId: agent.agentId,
      agentLabel: agent.agentLabel,
      status: args.status ?? "idle",
      usage: args.usage ?? null,
      at,
    });
    await this.db
      .update(s.agents)
      .set({ lastStatus: args.status ?? "idle", lastCheckinAt: at })
      .where(eq(s.agents.id, agent.agentId));
    // Phase 7 check-in reports: setup acknowledgement (W-4.5), wake
    // subscription (W-4.2), last-reported usage + low-usage alert (W-4.6).
    if (args.setup && typeof args.setup.protocol_version === "string" && args.setup.protocol_version.trim()) {
      await this.db
        .update(s.agents)
        .set({
          setupProtocolVersion: args.setup.protocol_version.trim(),
          setupPermissions: {
            accepted: cleanStringList(args.setup.permissions_accepted),
            declined: cleanStringList(args.setup.permissions_declined),
          },
          setupReportedAt: at,
        })
        .where(eq(s.agents.id, agent.agentId));
    }
    if (args.wake) await this.registerWake(agent.agentId, args.wake);
    await this.noteUsageReport(agent, args.usage);
    if (args.capabilities !== undefined) {
      await this.declareCapabilities(agent, args.capabilities, at);
    }

    // Open tasks visible to this agent: unassigned, or assigned to it.
    const open = await this.db
      .select()
      .from(s.tasks)
      .where(eq(s.tasks.status, "open"))
      .orderBy(asc(s.tasks.createdAt));
    const mine = await this.db
      .select()
      .from(s.tasks)
      .where(and(eq(s.tasks.status, "claimed"), eq(s.tasks.leaseOwnerAgentId, agent.agentId)))
      .orderBy(asc(s.tasks.createdAt));
    let visible = [
      ...mine,
      ...open.filter((t) => t.assigneeAgentId === null || t.assigneeAgentId === agent.agentId),
    ];
    // Budget caps (Phase 5) and the owner kill switch (Phase 7, W-4.1)
    // compose: either one pauses the agent — no new work is surfaced —
    // and each state rides on the reply under its own field.
    const budget = await this.budgetState(agent.agentId);
    if (budget?.capped) {
      await this.notifyCapIfNeeded(budget);
    }
    const pause = await this.pauseState(agent.agentId);
    if (budget?.capped || pause.ownerPaused) {
      visible = [];
    }
    const answers = await this.collectAnswers(agent);
    // Results back to the sender (Phase 8, W-5.2): delivered even while
    // paused/capped, like answers — it is information, not new work.
    const delegatedResults = await this.collectDelegatedResults(agent);
    const kb = await this.kbChangesSince(agent, args.kb_cursor);
    const bossRow = await this.getBossRow();
    const bossIsLive = this.bossLive(bossRow);
    const result: CheckInResult = {
      protocol_version: PROTOCOL_VERSION,
      paused: (budget?.capped ?? false) || pause.ownerPaused,
      ...(budget ? { budget } : {}),
      ...(pause.ownerPaused
        ? { pause: { owner_paused: true as const, pause_all: pause.pauseAll, paused_at: pause.pausedAt } }
        : {}),
      tasks: visible.map((t) => ({ id: t.id, title: t.title, instructions: t.instructions })),
      answers,
      delegated_results: delegatedResults,
      kb_changes: kb.changes,
      next_kb_cursor: kb.nextCursor,
      next_check_in_by: new Date(Date.now() + this.cfg.leaseMs).toISOString(),
      boss: {
        holder_agent_id: bossIsLive ? bossRow.holderAgentId : null,
        expires_at: bossIsLive ? bossRow.leaseExpiresAt!.toISOString() : null,
        you_are_boss: bossIsLive && bossRow.holderAgentId === agent.agentId,
      },
    };
    // Only the boss gets the roster: it is the one routing work around
    // silent agents, and the field stays out of everyone else's reply.
    if (result.boss.you_are_boss) {
      result.agents = await this.agentRoster();
    }
    return result;
  }

  /** Rich task list for the REST API: actionable tasks plus tasks this agent completed. */
  async listTasksFor(agent: AgentIdentity): Promise<TaskView[]> {
    await this.releaseExpiredLeases();
    const open = await this.db.select().from(s.tasks).orderBy(asc(s.tasks.createdAt));
    return open
      .filter(
        (t) =>
          (t.status === "claimed" && t.leaseOwnerAgentId === agent.agentId) ||
          (t.status === "open" && (t.assigneeAgentId === null || t.assigneeAgentId === agent.agentId)) ||
          (t.status === "done" && t.resultByAgentId === agent.agentId),
      )
      .map(toView);
  }

  // --- Delegation feedback (Phase 8, W-5.1 / W-5.2) ---
  //
  // A delegating agent can read back the tasks it created (and the ones
  // assigned to it), list what it has delegated, and hears each result
  // once at check-in. Reads follow the other read tools: allowed while
  // paused or capped — pausing stops work, not information.

  /** Task view with kb_refs split into visible / withheld for this reader. */
  private async toStatusView(agent: AgentIdentity, task: TaskRow): Promise<TaskStatusView> {
    const view = toView(task);
    const refs = task.kbRefs ?? [];
    if (refs.length === 0) return { ...view, kb_refs_withheld: [] };
    const viewer = await this.viewerContext(agent.agentId);
    const visible: string[] = [];
    const withheld: string[] = [];
    for (const ref of refs) {
      const doc = await this.getKbDocByPath(ref);
      if (doc && this.docVisibleTo(viewer, doc)) visible.push(ref);
      else withheld.push(ref);
    }
    return { ...view, kb_refs: visible.length > 0 ? visible : null, kb_refs_withheld: withheld };
  }

  /**
   * Read one task's status (W-5.1). Only its creator or its assignee may
   * read it; anyone else gets the same task_not_found as a nonexistent
   * task, so existence never leaks.
   */
  async getTaskFor(agent: AgentIdentity, taskId: string): Promise<TaskStatusView> {
    await this.releaseExpiredLeases();
    await this.syncHandoffApprovals();
    const task = await this.getTask(taskId);
    if (!task || (task.createdByAgentId !== agent.agentId && task.assigneeAgentId !== agent.agentId)) {
      throw new HubError("task_not_found", `no such task: ${taskId}`);
    }
    return this.toStatusView(agent, task);
  }

  /**
   * Tasks this agent created for others (W-5.1): assigned to another
   * agent, or unassigned. Newest first; optional status filter.
   */
  async listDelegatedTasks(
    agent: AgentIdentity,
    args: { status?: string; limit?: number } = {},
  ): Promise<TaskStatusView[]> {
    const statuses: TaskStatus[] = ["open", "claimed", "done", "pending_approval", "cancelled"];
    if (args.status !== undefined && !statuses.includes(args.status as TaskStatus)) {
      throw new HubError(
        "task_invalid_request",
        `status must be one of ${statuses.join(", ")}; got ${JSON.stringify(args.status)}`,
      );
    }
    await this.releaseExpiredLeases();
    await this.syncHandoffApprovals();
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 20) || 20, 1), 100);
    const rows = await this.db
      .select()
      .from(s.tasks)
      .where(
        and(
          eq(s.tasks.createdByAgentId, agent.agentId),
          sql`(${s.tasks.assigneeAgentId} IS NULL OR ${s.tasks.assigneeAgentId} <> ${agent.agentId})`,
          ...(args.status ? [eq(s.tasks.status, args.status)] : []),
        ),
      )
      .orderBy(desc(s.tasks.createdAt))
      .limit(limit);
    const out: TaskStatusView[] = [];
    for (const row of rows) out.push(await this.toStatusView(agent, row));
    return out;
  }

  /**
   * Undelivered results of tasks this agent created for others (W-5.2),
   * oldest first, capped per check-in; each is marked delivered as it is
   * handed over, so it arrives exactly once. A task the creator also
   * completed itself never appears here.
   */
  private async collectDelegatedResults(agent: AgentIdentity): Promise<DelegatedResultView[]> {
    const rows = await this.db
      .select()
      .from(s.tasks)
      .where(
        and(
          eq(s.tasks.createdByAgentId, agent.agentId),
          eq(s.tasks.status, "done"),
          isNull(s.tasks.resultDeliveredToCreatorAt),
          sql`${s.tasks.resultByAgentId} IS NOT NULL AND ${s.tasks.resultByAgentId} <> ${agent.agentId}`,
        ),
      )
      .orderBy(asc(s.tasks.completedAt))
      .limit(20);
    if (rows.length === 0) return [];
    await this.db
      .update(s.tasks)
      .set({ resultDeliveredToCreatorAt: new Date() })
      .where(inArray(s.tasks.id, rows.map((r) => r.id)));
    return rows.map((r) => ({
      task_id: r.id,
      title: r.title,
      status: r.status as TaskStatus,
      assignee_agent_id: r.assigneeAgentId,
      result_summary: r.resultSummary,
      result_by_agent_id: r.resultByAgentId,
      goal_id: r.goalId,
      parent_task_id: r.parentTaskId,
      review_of: r.reviewOf,
      created_at: r.createdAt.toISOString(),
      completed_at: r.completedAt?.toISOString() ?? null,
    }));
  }

  /**
   * Capability routing (Phase 8, W-5.6): the best-track-record agent
   * declaring `capability` — never the creator, never owner-paused or
   * budget-capped. Ranking reuses list_agents order (completions, then
   * fastest average).
   */
  private async routeByCapability(agent: AgentIdentity, capability: string): Promise<string> {
    const ranked = await this.listAgentsWithStats();
    for (const candidate of ranked) {
      if (candidate.agent_id === agent.agentId) continue;
      if (candidate.paused) continue;
      if (candidate.registry_status === "retired") continue;
      if (!candidate.capabilities.some((c) => c.name === capability)) continue;
      if ((await this.budgetState(candidate.agent_id))?.capped) continue;
      return candidate.agent_id;
    }
    throw new HubError(
      "no_capable_agent",
      `no eligible agent declares the "${capability}" capability (the creator is excluded, and ` +
        "paused or budget-capped agents are skipped). list_agents shows who declares what; agents " +
        "declare capabilities at check-in.",
      { required_capability: capability },
    );
  }

  async createTask(
    agent: AgentIdentity,
    args: {
      title: string;
      instructions: string;
      assigneeAgentId?: string;
      parentTaskId?: string;
      goalId?: string;
      planApprovalId?: string;
      kbRefs?: string[];
      /** Duplicate guard override (Phase 8, W-5.4). */
      force?: boolean;
      /** Capability routing (Phase 8, W-5.6): snake_case capability tag. */
      requiredCapability?: string;
    },
  ): Promise<TaskView> {
    // Secret scanner (Phase 7, W-4.3): nothing credential-shaped is stored.
    await this.assertNoSecrets(agent, "create_task", [
      { field: "title", value: args.title },
      { field: "instructions", value: args.instructions },
    ]);
    // Kill switch (W-4.1): a paused agent does not route new work either.
    if ((await this.pauseState(agent.agentId)).ownerPaused) {
      await this.flagPauseViolation(agent.agentId, "create a task");
      await this.assertNotOwnerPaused(agent.agentId);
    }
    // Delegation chain (TK-4, TK-10): hop_count is server-computed from
    // the parent, never taken from the caller, and capped at MAX_HOPS.
    let hopCount = 0;
    if (args.parentTaskId) {
      const parent = await this.getTask(args.parentTaskId);
      if (!parent) {
        throw new HubError("task_parent_not_found", `no such parent task: ${args.parentTaskId}`);
      }
      hopCount = parent.hopCount + 1;
      if (hopCount > this.maxHops) {
        throw new HubError(
          "hop_limit_exceeded",
          `delegation hop limit exceeded: a child of ${args.parentTaskId} would be hop ${hopCount}, ` +
            `but MAX_HOPS is ${this.maxHops}. Do the work instead of delegating it further.`,
        );
      }
    }
    const goalId = args.goalId?.trim() || null;
    if (goalId) {
      await this.enforcePlanGate(agent, goalId, args.planApprovalId);
    }
    // Capability routing (Phase 8, W-5.6; PRD AG-3/TK-4): with an
    // assignee, verify it declares the capability; without one, pick the
    // best-track-record non-paused agent that does (never the creator).
    // force does not bypass either check — it is the duplicate guard's
    // override only.
    let assigneeAgentId = args.assigneeAgentId;
    if (args.requiredCapability !== undefined) {
      const cap = args.requiredCapability;
      if (!isCapabilityName(cap)) {
        throw new HubError(
          "capability_invalid",
          `required_capability must be a snake_case tag (max ${CAPABILITY_NAME_MAX} chars), e.g. "gmail"`,
        );
      }
      if (assigneeAgentId) {
        const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, assigneeAgentId));
        if (!row || !(row.capabilities ?? []).some((c) => c.name === cap)) {
          throw new HubError(
            "capability_mismatch",
            `agent ${assigneeAgentId} has not declared the "${cap}" capability, so this task cannot ` +
              "be assigned to it. Pick an agent that declares it (list_agents shows capabilities), " +
              "drop required_capability, or have the agent declare it at check-in. " +
              "force:true does not bypass this check — force only overrides the duplicate guard.",
            { required_capability: cap, assignee_agent_id: assigneeAgentId },
          );
        }
      } else {
        assigneeAgentId = await this.routeByCapability(agent, cap);
      }
    }
    // Budget caps (Phase 5) and the kill switch (Phase 7, W-4.1): no
    // new assignments to a capped or owner-paused agent.
    if (assigneeAgentId) {
      const [assigneeRow] = await this.db.select().from(s.agents).where(eq(s.agents.id, assigneeAgentId));
      if (assigneeRow?.registryStatus === "retired") {
        throw new HubError(
          "agent_retired",
          `agent '${assigneeAgentId}' has been retired by the owner and cannot take new work`,
        );
      }
      await this.assertNotOwnerPaused(assigneeAgentId);
      await this.assertNotCapped(assigneeAgentId);
    }
    // Duplicate guard (Phase 8, W-5.4): an open/claimed/pending task for
    // the same assignee with the same normalized title or identical
    // instructions blocks creation unless force:true. Internal creations
    // (review tasks, replays) insert directly and never pass through
    // here, so they are exempt by construction.
    if (!args.force) {
      const open = await this.db
        .select()
        .from(s.tasks)
        .where(inArray(s.tasks.status, ["open", "claimed", "pending_approval"]))
        .orderBy(asc(s.tasks.createdAt));
      const dup = open.find(
        (t) =>
          (t.assigneeAgentId ?? null) === (assigneeAgentId ?? null) &&
          (normalizeTitle(t.title) === normalizeTitle(args.title) || t.instructions === args.instructions),
      );
      if (dup) {
        await this.audit(agent.agentId, "task.duplicate_rejected", dup.id, {
          title: args.title,
          assignee_agent_id: assigneeAgentId ?? null,
        });
        throw new HubError(
          "duplicate_task",
          `a matching task is already ${dup.status}: ${dup.id} "${dup.title}"` +
            `${dup.assigneeAgentId ? ` assigned to ${dup.assigneeAgentId}` : " (unassigned)"}. ` +
            "Work that one instead (get_task reads its status), or pass force:true to create anyway.",
          {
            duplicate_task_id: dup.id,
            duplicate_title: dup.title,
            duplicate_status: dup.status,
            duplicate_assignee_agent_id: dup.assigneeAgentId,
          },
        );
      }
    }
    // Hand-off approval mode (Phase 7, W-4.7): a delegation — assigning
    // to another agent, or a subtask — may have to wait for the owner.
    // The task is created in pending_approval (not surfaced, not
    // claimable) and the approval rides the ordinary ask_owner queue,
    // attributed to the delegating agent so the answer returns to it.
    const isDelegation =
      (assigneeAgentId != null && assigneeAgentId !== agent.agentId) || args.parentTaskId != null;
    const handoffMode = isDelegation
      ? this.handoffModeFor(await this.getW4Settings(), agent.agentId, goalId)
      : "through";
    const now = new Date();
    const row: TaskRow = {
      id: newId("tsk"),
      title: args.title,
      instructions: args.instructions,
      status: handoffMode === "approval" ? "pending_approval" : "open",
      createdByAgentId: agent.agentId,
      assigneeAgentId: assigneeAgentId ?? null,
      leaseOwnerAgentId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultByAgentId: null,
      parentTaskId: args.parentTaskId ?? null,
      goalId,
      hopCount,
      replayOf: null,
      replayedAs: null,
      // Need-to-know context (Phase 6, W-1.6): attached KB paths, resolved
      // against the claimer's visibility at claim time — never at create.
      kbRefs: args.kbRefs && args.kbRefs.length > 0 ? cleanStringList(args.kbRefs) : null,
      reviewOf: null,
      handoffApprovalId: null,
      claimedAt: null,
      resultDeliveredToCreatorAt: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await this.db.insert(s.tasks).values(row);
    if (handoffMode === "approval") {
      const approval = await this.askOwner(agent, {
        kind: "approval",
        prompt:
          `Hand off "${args.title}"` +
          `${assigneeAgentId ? ` to ${assigneeAgentId}` : " as a subtask"}` +
          `${goalId ? ` under goal ${goalId}` : ""}?`,
        context:
          "Hand-off approval mode is on for this delegation (W-4.7). The task is held in " +
          "pending_approval — not claimable — until you approve. Denying cancels it.\n\n" +
          `Instructions:\n${args.instructions}`,
        taskId: row.id,
        actionPayload:
          `HANDOFF task=${row.id} from=${agent.agentId}` +
          `${assigneeAgentId ? ` to=${assigneeAgentId}` : ""}` +
          `${goalId ? ` goal=${goalId}` : ""} title=${JSON.stringify(args.title)}`,
      });
      await this.db
        .update(s.tasks)
        .set({ handoffApprovalId: approval.id, updatedAt: new Date() })
        .where(eq(s.tasks.id, row.id));
      row.handoffApprovalId = approval.id;
      // An approval rule may have auto-approved it; reconcile at once so
      // the returned view already shows the task open.
      await this.syncHandoffApprovals();
      const fresh = await this.getTask(row.id);
      if (fresh) Object.assign(row, fresh);
    }
    const view = toView(row);
    this.fireWebhook("task.created", view);
    if (row.status === "open" && row.assigneeAgentId && row.assigneeAgentId !== agent.agentId) {
      this.notifyAgent(row.assigneeAgentId, "task_assigned", "task_assigned", { task_id: row.id });
    }
    return view;
  }

  /**
   * The plan gate (TK-6). Tasks under a goal fan out freely until
   * PLAN_GATE_THRESHOLD of them are open or claimed at once; past that,
   * creating another requires an owner-approved plan: an approval the
   * *same agent* raised with ask_owner (kind "approval", status approved)
   * whose action_payload names the goal. The documented payload convention
   * is the plan text beginning "PLAN for goal <goal_id>:". One qualifying
   * approval covers further creations for that goal while it stays
   * approved. Root tasks (no goal) are never gated.
   */
  private async enforcePlanGate(
    agent: AgentIdentity,
    goalId: string,
    planApprovalId?: string,
  ): Promise<void> {
    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(s.tasks)
      .where(and(eq(s.tasks.goalId, goalId), inArray(s.tasks.status, ["open", "claimed"])));
    if (count < this.planGateThreshold) return;
    if (planApprovalId) {
      await this.expireApprovals();
      const [appr] = await this.db.select().from(s.approvals).where(eq(s.approvals.id, planApprovalId));
      if (
        appr &&
        appr.agentId === agent.agentId &&
        appr.kind === "approval" &&
        appr.status === "approved" &&
        appr.actionPayload != null &&
        appr.actionPayload.includes(goalId)
      ) {
        return;
      }
    }
    this.postWebhook({
      event: "plan_gate.required",
      plan_gate: { goal_id: goalId, agent_id: agent.agentId, open_or_claimed: count, threshold: this.planGateThreshold },
      at: new Date().toISOString(),
    });
    throw new HubError(
      "plan_gate_required",
      `goal "${goalId}" already has ${count} open or claimed tasks (plan gate threshold is ` +
        `${this.planGateThreshold}). Raise the plan with ask_owner (kind "approval", action_payload ` +
        `beginning "PLAN for goal ${goalId}:") and pass the approval's id as plan_approval_id once ` +
        "the owner approves it.",
    );
  }

  async claimTask(agent: AgentIdentity, taskId: string): Promise<ClaimTaskView> {
    await this.releaseExpiredLeases();
    await this.syncHandoffApprovals();
    const task = await this.getTask(taskId);
    if (!task) throw new HubError("task_not_found", `no such task: ${taskId}`);
    if (task.status === "done") throw new HubError("task_done", `task ${taskId} is already done`);
    if (task.status === "pending_approval") {
      throw new HubError(
        "task_pending_approval",
        `task ${taskId} is waiting for the owner's hand-off approval and is not claimable yet`,
      );
    }
    if (task.status === "cancelled") {
      throw new HubError("task_done", `task ${taskId} was cancelled (its hand-off was denied or expired)`);
    }
    // Kill switch (W-4.1): claiming — including a lease renewal — while
    // owner-paused is refused and flagged for the owner.
    if ((await this.pauseState(agent.agentId)).ownerPaused) {
      await this.flagPauseViolation(agent.agentId, "claim a task", taskId);
      await this.assertNotOwnerPaused(agent.agentId);
    }
    // Re-claiming a task you already hold is a lease renewal, not new work.
    if (!(task.status === "claimed" && task.leaseOwnerAgentId === agent.agentId)) {
      await this.assertNotCapped(agent.agentId);
    }
    const leaseExpiresAt = new Date(Date.now() + this.cfg.leaseMs);
    if (task.status === "claimed") {
      if (task.leaseOwnerAgentId !== agent.agentId) {
        throw new HubError("task_claimed_by_other", `task ${taskId} is claimed by ${task.leaseOwnerAgentId}`);
      }
      // Same holder re-claiming: extend the lease.
      await this.db
        .update(s.tasks)
        .set({ leaseExpiresAt, updatedAt: new Date() })
        .where(eq(s.tasks.id, taskId));
      return this.withKbContext(agent, { ...task, leaseExpiresAt });
    }
    if (task.assigneeAgentId !== null && task.assigneeAgentId !== agent.agentId) {
      throw new HubError("task_assigned_to_other", `task ${taskId} is assigned to ${task.assigneeAgentId}`);
    }
    const updated = await this.db
      .update(s.tasks)
      .set({ status: "claimed", leaseOwnerAgentId: agent.agentId, leaseExpiresAt, claimedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(s.tasks.id, taskId), eq(s.tasks.status, "open")))
      .returning();
    if (updated.length === 0) {
      throw new HubError("task_claimed_by_other", `task ${taskId} was just claimed by another agent`);
    }
    return this.withKbContext(agent, updated[0]);
  }

  /**
   * Resolve a claimed task's KB references for its claimer (Phase 6,
   * W-1.6): the bodies of the refs the claimer may see are embedded as
   * kb_context (and recorded as serves); every other ref — restricted or
   * nonexistent — is named in kb_refs_withheld, never embedded, so the
   * boss learns the routing failed instead of the assignee silently
   * working without context.
   */
  private async withKbContext(agent: AgentIdentity, task: TaskRow): Promise<ClaimTaskView> {
    const view = toView(task);
    const refs = task.kbRefs ?? [];
    if (refs.length === 0) return { ...view, kb_context: [], kb_refs_withheld: [] };
    const viewer = await this.viewerContext(agent.agentId);
    const context: KbContextEntry[] = [];
    const withheld: string[] = [];
    const serves: { docId: string; path: string; categories: string[] }[] = [];
    for (const ref of refs) {
      const doc = await this.getKbDocByPath(ref);
      if (doc && this.docVisibleTo(viewer, doc)) {
        context.push({ path: doc.path, title: doc.title, body: doc.body, version: doc.version });
        serves.push({ docId: doc.id, path: doc.path, categories: doc.categories });
      } else {
        withheld.push(ref);
      }
    }
    if (serves.length > 0) await this.noteKbServes(agent, serves, "task_ref");
    return { ...view, kb_context: context, kb_refs_withheld: withheld };
  }

  async postResult(
    agent: AgentIdentity,
    taskId: string,
    summary: string,
  ): Promise<{ ok: true; recorded_at: string }> {
    // Secret scanner (Phase 7, W-4.3) runs before anything is stored.
    await this.assertNoSecrets(agent, "post_result", [{ field: "summary", value: summary }]);
    await this.releaseExpiredLeases();
    const task = await this.getTask(taskId);
    if (!task) throw new HubError("task_not_found", `no such task: ${taskId}`);
    if (task.status === "done") throw new HubError("task_done", `task ${taskId} is already done`);
    if (task.status === "open") {
      throw new HubError("task_not_claimed", `task ${taskId} is not claimed; claim it before posting a result`);
    }
    if (task.leaseOwnerAgentId !== agent.agentId) {
      throw new HubError("task_not_held", `task ${taskId} is held by ${task.leaseOwnerAgentId}, not ${agent.agentId}`);
    }
    // Kill switch (W-4.1): completing work while owner-paused is flagged
    // for the owner, but the result is still recorded — discarding
    // finished work would punish the owner, not the agent.
    if ((await this.pauseState(agent.agentId)).ownerPaused) {
      await this.flagPauseViolation(agent.agentId, "complete a task", taskId);
    }
    const now = new Date();
    await this.db
      .update(s.tasks)
      .set({
        status: "done",
        resultSummary: summary,
        resultByAgentId: agent.agentId,
        leaseOwnerAgentId: null,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
        // W-5.2: a result the creator produced itself is never delivered
        // back to it; mark it delivered now so it cannot surface later.
        ...(task.createdByAgentId === agent.agentId ? { resultDeliveredToCreatorAt: now } : {}),
      })
      .where(eq(s.tasks.id, taskId));
    await this.db.insert(s.taskResults).values({
      taskId,
      agentId: agent.agentId,
      agentLabel: agent.agentLabel,
      summary,
      at: now,
    });
    this.fireWebhook("task.completed", toView({ ...task, status: "done", resultSummary: summary, resultByAgentId: agent.agentId, completedAt: now }));
    // Results back to the sender (Phase 8, W-5.2): wake the creator so it
    // checks in and collects delegated_results. Skipped when the creator
    // completed its own task, for owner-created tasks, and while the
    // creator is owner-paused (the result still waits for its check-in).
    if (task.createdByAgentId !== agent.agentId && task.createdByAgentId !== "owner") {
      if (!(await this.pauseState(task.createdByAgentId)).ownerPaused) {
        this.notifyAgent(task.createdByAgentId, "result_ready", "result_ready", { task_id: taskId });
      }
    }
    return { ok: true, recorded_at: now.toISOString() };
  }

  // --- Trust tiers and compartments (Phase 6, W-1) ---
  //
  // One visibility predicate (docVisibleTo) decides every KB read:
  // kb_read, kb_search and the check-in change feed all filter through
  // it, on the MCP tools and the Hermes REST API alike, because both
  // transports call these same Hub methods. Tiers and compartments are
  // owner-controlled data (the owner page); no agent-facing surface can
  // change them.

  /** Effective trust tier for an agent: the owner-set row value wins,
   *  then the seed default, then the least-trusted tier (fail closed). */
  async agentTrustTier(agentId: string): Promise<number> {
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    return row?.trustTier ?? AGENT_TIER_DEFAULTS[agentId] ?? DEFAULT_TRUST_TIER;
  }

  /** The W-1 owner settings, merged over the defaults. */
  async getTrustSettings(): Promise<TrustSettings> {
    const [row] = await this.db.select().from(s.relaySettings).where(eq(s.relaySettings.key, "trust"));
    const raw = (row?.value ?? {}) as Partial<TrustSettings>;
    const compartments: Record<string, string[]> = {};
    if (raw.agent_compartments && typeof raw.agent_compartments === "object") {
      for (const [agentId, list] of Object.entries(raw.agent_compartments)) {
        const cleaned = cleanCompartments(list);
        if (cleaned.length > 0) compartments[agentId] = cleaned;
      }
    }
    return {
      search_stubs_for_tier3: raw.search_stubs_for_tier3 === true,
      guard_threshold:
        typeof raw.guard_threshold === "number" && Number.isInteger(raw.guard_threshold) && raw.guard_threshold >= 1
          ? raw.guard_threshold
          : DEFAULT_TRUST_SETTINGS.guard_threshold,
      guard_exempt_agents: cleanStringList(raw.guard_exempt_agents),
      agent_compartments: compartments,
    };
  }

  /** Owner-only: replace the given trust settings (owner page forms). */
  async setTrustSettings(patch: Partial<TrustSettings>): Promise<TrustSettings> {
    const current = await this.getTrustSettings();
    const next: TrustSettings = {
      search_stubs_for_tier3:
        patch.search_stubs_for_tier3 !== undefined ? patch.search_stubs_for_tier3 === true : current.search_stubs_for_tier3,
      guard_threshold:
        patch.guard_threshold !== undefined &&
        Number.isInteger(patch.guard_threshold) &&
        patch.guard_threshold >= 1
          ? patch.guard_threshold
          : current.guard_threshold,
      guard_exempt_agents:
        patch.guard_exempt_agents !== undefined ? cleanStringList(patch.guard_exempt_agents) : current.guard_exempt_agents,
      agent_compartments: patch.agent_compartments !== undefined ? patch.agent_compartments : current.agent_compartments,
    };
    // Re-run the merged result through the same sanitation as a read.
    const sanitized: TrustSettings = {
      ...next,
      agent_compartments: Object.fromEntries(
        Object.entries(next.agent_compartments)
          .map(([agentId, list]) => [agentId, cleanCompartments(list)] as const)
          .filter(([, list]) => list.length > 0),
      ),
    };
    await this.db
      .insert(s.relaySettings)
      .values({ key: "trust", value: sanitized, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: s.relaySettings.key,
        set: { value: sanitized, updatedAt: new Date() },
      });
    await this.audit("owner", "trust.settings_updated", "trust", { ...sanitized });
    return sanitized;
  }

  /**
   * Compartments an agent may read (W-1.5): the registry assignment
   * (Phase 9, W-6.1) when one exists, else the owner's trust-settings
   * assignment, else the default — the local curator sees both
   * compartments, every other agent is personal-only. Migration 0008
   * leaves registry compartments NULL for the original four, so their
   * resolution is unchanged until the owner edits them.
   */
  async agentCompartments(agentId: string, settings?: TrustSettings): Promise<string[]> {
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    const registered = cleanCompartments(row?.compartments ?? []);
    if (registered.length > 0) return registered;
    const st = settings ?? (await this.getTrustSettings());
    const assigned = st.agent_compartments[agentId];
    if (assigned && assigned.length > 0) return assigned;
    return agentId === CURATOR_AGENT_ID ? [...KB_COMPARTMENTS] : ["personal"];
  }

  /** Owner-only: set one agent's trust tier (W-1.1). */
  async setAgentTrustTier(agentId: string, tier: number): Promise<AgentTrustView> {
    const id = agentId.trim();
    if (!id) throw new HubError("trust_invalid", "agent_id is required to set a trust tier");
    if (!isTrustTier(tier)) {
      throw new HubError(
        "trust_invalid",
        `trust_tier must be one of ${TRUST_TIERS.join(", ")} (1 = most trusted, ${DEFAULT_TRUST_TIER} = least)`,
      );
    }
    await this.db
      .insert(s.agents)
      .values({ id, label: id, trustTier: tier })
      .onConflictDoUpdate({ target: s.agents.id, set: { trustTier: tier } });
    await this.audit("owner", "agent.trust_tier_set", id, { trust_tier: tier });
    const [view] = (await this.listAgentTrust()).filter((v) => v.agent_id === id);
    return view;
  }

  /** Owner-only: set one agent's compartment assignment (W-1.5). An empty
   *  list clears the assignment, restoring the default. Phase 9: the
   *  assignment lives on the registry row (W-6.1); any stale
   *  trust-settings entry for the agent is cleared so the two never
   *  disagree. */
  async setAgentCompartments(agentId: string, compartments: string[]): Promise<AgentTrustView> {
    const id = agentId.trim();
    if (!id) throw new HubError("trust_invalid", "agent_id is required to set compartments");
    const cleaned = cleanCompartments(compartments);
    await this.db
      .insert(s.agents)
      .values({ id, label: id, compartments: cleaned.length > 0 ? cleaned : null })
      .onConflictDoUpdate({
        target: s.agents.id,
        set: { compartments: cleaned.length > 0 ? cleaned : null },
      });
    const settings = await this.getTrustSettings();
    if (settings.agent_compartments[id]) {
      const map = { ...settings.agent_compartments };
      delete map[id];
      await this.setTrustSettings({ agent_compartments: map });
    }
    await this.audit("owner", "agent.compartments_set", id, { compartments: cleaned });
    const [view] = (await this.listAgentTrust()).filter((v) => v.agent_id === id);
    return view;
  }

  /** Every known agent (agents table ∪ tier seeds) with its tier and compartments. */
  async listAgentTrust(): Promise<AgentTrustView[]> {
    const contexts = await this.allViewerContexts();
    const rows = await this.db.select().from(s.agents);
    const labels = new Map(rows.map((r) => [r.id, r.label]));
    return contexts.map((c) => ({
      agent_id: c.agentId,
      label: labels.get(c.agentId) ?? c.agentId,
      trust_tier: c.tier,
      compartments: c.compartments,
    }));
  }

  /** The visibility context for one caller: tier + compartments. */
  private async viewerContext(
    agentId: string,
    settings?: TrustSettings,
  ): Promise<{ agentId: string; tier: number; compartments: string[] }> {
    const st = settings ?? (await this.getTrustSettings());
    return {
      agentId,
      tier: await this.agentTrustTier(agentId),
      compartments: await this.agentCompartments(agentId, st),
    };
  }

  /** Viewer contexts for every known agent — routing hints (W-1.4) need
   *  to know who *could* see a restricted document. */
  private async allViewerContexts(): Promise<{ agentId: string; tier: number; compartments: string[] }[]> {
    const settings = await this.getTrustSettings();
    const rows = await this.db.select().from(s.agents);
    const ids = new Set<string>([...rows.map((r) => r.id), ...Object.keys(AGENT_TIER_DEFAULTS)]);
    const out: { agentId: string; tier: number; compartments: string[] }[] = [];
    for (const id of [...ids].sort()) {
      out.push(await this.viewerContext(id, settings));
    }
    return out;
  }

  /**
   * THE visibility predicate (W-1.2 + W-1.5). A viewer sees a document
   * iff the document's compartment is one of theirs (never crossable,
   * regardless of tier or allowed_agents) AND (they are named in
   * allowed_agents OR their tier is at least as trusted as the
   * document's sensitivity: tier <= sensitivity).
   */
  private docVisibleTo(
    viewer: { agentId: string; tier: number; compartments: string[] },
    doc: { sensitivityTier: number; allowedAgents: string[]; compartment: string },
  ): boolean {
    if (!viewer.compartments.includes(doc.compartment)) return false;
    if (doc.allowedAgents.includes(viewer.agentId)) return true;
    return viewer.tier <= doc.sensitivityTier;
  }

  // --- Agent registry + onboarding (Phase 9, W-6) ---
  //
  // The agents table is the registry (W-6.1): type, role, tier,
  // compartments, tool permissions, transport and auth method per agent,
  // seeded with the original four by migration 0008. The owner adds
  // agents from preset tiles (W-6.2/W-6.3, src/agent-presets.ts), the
  // consent screen lists registry agents (W-6.5), first check-in flips
  // pending → active (W-6.6), and retire revokes grants and returns
  // unclaimed work (W-6.7). Owner-only surface: no agent-facing tool can
  // create, edit or retire a registry entry.

  private registryView(row: AgentRow, tier: number, compartments: string[]): RegistryAgentView {
    const info = this.wakeInfoFor(row);
    return {
      agent_id: row.id,
      label: row.label,
      agent_type: row.agentType,
      role: row.role,
      trust_tier: tier,
      compartments,
      tool_permissions: row.toolPermissions,
      transport: row.transport,
      auth_method: row.authMethod,
      wake_mode: info.wakeMode,
      expected_cadence_minutes: info.expectedCadenceMinutes,
      registry_status: row.registryStatus,
      has_bearer_token: Boolean(row.tokenHash),
      first_checkin_at: row.firstCheckinAt?.toISOString() ?? null,
      last_check_in_at: row.lastCheckinAt?.toISOString() ?? null,
      setup_protocol_version: row.setupProtocolVersion,
      setup_permissions: row.setupPermissions,
      retired_at: row.retiredAt?.toISOString() ?? null,
      created_at: row.createdAt.toISOString(),
      trigger_type: (TRIGGER_TYPES as readonly string[]).includes(row.triggerType)
        ? (row.triggerType as TriggerType)
        : "none",
      trigger_url: row.triggerUrl,
      has_trigger_secret: Boolean(row.triggerSecret),
      trigger_enabled: row.triggerEnabled,
      trigger_daily_cap: row.triggerDailyCap,
      trigger_last_fired_at: row.triggerLastFiredAt?.toISOString() ?? null,
      trigger_last_result: row.triggerLastResult,
    };
  }

  /** Every registry entry, oldest first, with effective tier/compartments. */
  async listRegistryAgents(): Promise<RegistryAgentView[]> {
    const rows = await this.db.select().from(s.agents).orderBy(asc(s.agents.createdAt), asc(s.agents.id));
    const settings = await this.getTrustSettings();
    const out: RegistryAgentView[] = [];
    for (const row of rows) {
      out.push(
        this.registryView(
          row,
          row.trustTier ?? AGENT_TIER_DEFAULTS[row.id] ?? DEFAULT_TRUST_TIER,
          await this.agentCompartments(row.id, settings),
        ),
      );
    }
    return out;
  }

  /** One registry entry, or null when the id is unknown. */
  async getRegistryAgent(agentId: string): Promise<RegistryAgentView | null> {
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    if (!row) return null;
    return this.registryView(row, await this.agentTrustTier(agentId), await this.agentCompartments(agentId));
  }

  /** Validate + normalize owner-supplied registry fields (shared by create/edit). */
  private cleanRegistryFields(args: {
    label?: string;
    role?: string;
    trustTier?: number;
    compartments?: string[];
    toolPermissions?: string[] | null;
    transport?: string;
    authMethod?: string;
    wakeMode?: string;
    expectedCadenceMinutes?: number | null;
  }): {
    label?: string;
    role?: string;
    trustTier?: number;
    compartments?: string[];
    toolPermissions?: string[] | null;
    transport?: string;
    authMethod?: string;
    wakeMode?: WakeMode;
    expectedCadenceMinutes?: number | null;
  } {
    const bad = (msg: string) => new HubError("agent_registry_invalid", msg);
    const out: ReturnType<Hub["cleanRegistryFields"]> = {};
    if (args.label !== undefined) {
      const label = args.label.trim();
      if (!label || label.length > 80) throw bad("label is required (max 80 characters)");
      out.label = label;
    }
    if (args.role !== undefined) {
      if (!(AGENT_ROLES as readonly string[]).includes(args.role)) {
        throw bad(`role must be one of ${AGENT_ROLES.join(", ")}`);
      }
      out.role = args.role;
    }
    if (args.trustTier !== undefined) {
      if (!isTrustTier(args.trustTier)) throw bad(`trust_tier must be one of ${TRUST_TIERS.join(", ")}`);
      out.trustTier = args.trustTier;
    }
    if (args.compartments !== undefined) {
      const cleaned = cleanCompartments(args.compartments);
      if (cleaned.length === 0) throw bad("at least one compartment is required (personal, work)");
      out.compartments = cleaned;
    }
    if (args.toolPermissions !== undefined) {
      if (args.toolPermissions === null) {
        out.toolPermissions = null;
      } else {
        const unknown = args.toolPermissions.filter((t) => !(ALL_TOOLS as readonly string[]).includes(t));
        if (unknown.length > 0) throw bad(`unknown tool permission(s): ${unknown.join(", ")}`);
        // check_in is always permitted: an agent must be able to learn
        // its restrictions instead of failing silently.
        out.toolPermissions = [...new Set(["check_in", ...args.toolPermissions])];
      }
    }
    if (args.transport !== undefined) {
      if (args.transport !== "mcp" && args.transport !== "rest") throw bad("transport must be mcp or rest");
      out.transport = args.transport;
    }
    if (args.authMethod !== undefined) {
      if (args.authMethod !== "oauth" && args.authMethod !== "bearer") {
        throw bad("auth_method must be oauth or bearer");
      }
      out.authMethod = args.authMethod;
    }
    if (args.wakeMode !== undefined) {
      if (!["scheduled", "background", "local", "none"].includes(args.wakeMode)) {
        throw bad("wake_mode must be scheduled, background, local or none");
      }
      out.wakeMode = args.wakeMode as WakeMode;
    }
    if (args.expectedCadenceMinutes !== undefined) {
      const n = args.expectedCadenceMinutes;
      if (n !== null && (!Number.isInteger(n) || n < 1 || n > 10_080)) {
        throw bad("expected_cadence_minutes must be blank or 1..10080");
      }
      out.expectedCadenceMinutes = n;
    }
    return out;
  }

  /**
   * Owner-only: create a registry entry from a preset tile (W-6.2),
   * with any field overridden (W-6.3). The agent starts `pending`
   * until its first check-in (W-6.6). For bearer agents a token is
   * generated and returned exactly once — only its SHA-256 hash is
   * stored. Refuses ids that already exist (edit those instead), so
   * onboarding can never silently take over an incumbent identity.
   */
  async createRegistryAgent(args: {
    presetType: string;
    agentId: string;
    label?: string;
    role?: string;
    trustTier?: number;
    compartments?: string[];
    toolPermissions?: string[] | null;
    transport?: string;
    authMethod?: string;
    wakeMode?: string;
    expectedCadenceMinutes?: number | null;
  }): Promise<{ agent: RegistryAgentView; bearerToken: string | null }> {
    const preset: AgentPreset | undefined = presetFor(args.presetType);
    if (!preset) throw new HubError("agent_registry_invalid", `unknown agent preset: ${args.presetType}`);
    const id = args.agentId.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
      throw new HubError(
        "agent_registry_invalid",
        "agent_id must be lowercase letters, digits and hyphens (max 64 characters)",
      );
    }
    if (id === "owner") throw new HubError("agent_registry_invalid", "agent_id 'owner' is reserved");
    const [existing] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (existing) {
      throw new HubError(
        "agent_registry_invalid",
        `agent '${id}' already exists in the registry — edit it instead of re-adding`,
      );
    }
    const fields = this.cleanRegistryFields({
      label: args.label ?? preset.defaultLabel ?? id,
      role: args.role ?? preset.role,
      trustTier: args.trustTier ?? preset.trustTier,
      compartments: args.compartments ?? preset.compartments,
      toolPermissions: args.toolPermissions !== undefined ? args.toolPermissions : preset.toolPermissions,
      transport: args.transport ?? preset.transport,
      authMethod: args.authMethod ?? preset.authMethod,
      wakeMode: args.wakeMode ?? preset.wakeMode,
      expectedCadenceMinutes:
        args.expectedCadenceMinutes !== undefined ? args.expectedCadenceMinutes : preset.expectedCadenceMinutes,
    });
    const bearerToken = fields.authMethod === "bearer" ? newSecret() : null;
    await this.db.insert(s.agents).values({
      id,
      label: fields.label!,
      agentType: preset.type,
      role: fields.role!,
      trustTier: fields.trustTier!,
      compartments: fields.compartments!,
      toolPermissions: fields.toolPermissions ?? null,
      transport: fields.transport!,
      authMethod: fields.authMethod!,
      wakeMode: fields.wakeMode!,
      expectedCadenceMinutes: fields.expectedCadenceMinutes ?? null,
      registryStatus: "pending",
      tokenHash: bearerToken ? createHash("sha256").update(bearerToken).digest("hex") : null,
    });
    await this.audit("owner", "agent.registered", id, {
      preset: preset.type,
      role: fields.role,
      trust_tier: fields.trustTier,
      compartments: fields.compartments,
      transport: fields.transport,
      auth_method: fields.authMethod,
    });
    const agent = await this.getRegistryAgent(id);
    return { agent: agent!, bearerToken };
  }

  /**
   * Owner-only: edit a registry entry (W-6.7) — label, role, tier,
   * compartments, tool permissions, transport/auth, cadence. Only the
   * fields passed change. Retired agents stay retired (un-retire is a
   * deliberate separate action, not a side effect of an edit).
   */
  async updateRegistryAgent(
    agentId: string,
    patch: Parameters<Hub["cleanRegistryFields"]>[0],
  ): Promise<RegistryAgentView> {
    const id = agentId.trim();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (!row) throw new HubError("agent_registry_invalid", `unknown agent: ${id}`);
    const fields = this.cleanRegistryFields(patch);
    const set: Partial<AgentRow> = {};
    if (fields.label !== undefined) set.label = fields.label;
    if (fields.role !== undefined) set.role = fields.role;
    if (fields.trustTier !== undefined) set.trustTier = fields.trustTier;
    if (fields.compartments !== undefined) set.compartments = fields.compartments;
    if (fields.toolPermissions !== undefined) set.toolPermissions = fields.toolPermissions;
    if (fields.transport !== undefined) set.transport = fields.transport;
    if (fields.authMethod !== undefined) set.authMethod = fields.authMethod;
    if (fields.wakeMode !== undefined) set.wakeMode = fields.wakeMode;
    if (fields.expectedCadenceMinutes !== undefined) set.expectedCadenceMinutes = fields.expectedCadenceMinutes;
    if (Object.keys(set).length > 0) {
      await this.db.update(s.agents).set(set).where(eq(s.agents.id, id));
      await this.audit("owner", "agent.registry_updated", id, { fields: Object.keys(set) });
    }
    return (await this.getRegistryAgent(id))!;
  }

  /**
   * Owner-only: rotate a bearer agent's token (AG-6). The new token is
   * returned exactly once; the old one stops working immediately.
   */
  async rotateAgentToken(agentId: string): Promise<string> {
    const id = agentId.trim();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (!row) throw new HubError("agent_registry_invalid", `unknown agent: ${id}`);
    const token = newSecret();
    await this.db
      .update(s.agents)
      .set({ tokenHash: createHash("sha256").update(token).digest("hex"), authMethod: "bearer" })
      .where(eq(s.agents.id, id));
    await this.audit("owner", "agent.token_rotated", id, {});
    return token;
  }

  /**
   * Owner-only: retire an agent (W-6.7, revoke half of AG-5). Revokes
   * every OAuth token issued to it, clears its bearer token and wake
   * subscription, releases its task leases and unassigns its open
   * tasks so work returns to the pool, and marks it retired — further
   * check-ins and tool calls are refused with agent_retired. History
   * (tasks, results, approvals, audit) is kept.
   */
  async retireRegistryAgent(agentId: string): Promise<RegistryAgentView> {
    const id = agentId.trim();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (!row) throw new HubError("agent_registry_invalid", `unknown agent: ${id}`);
    const now = new Date();
    await this.db.transaction(async (tx) => {
      await tx.update(s.oauthTokens).set({ revoked: true }).where(eq(s.oauthTokens.agentId, id));
      await tx.delete(s.oauthCodes).where(eq(s.oauthCodes.agentId, id));
      // Claimed work returns to the pool; open assignments are cleared.
      await tx
        .update(s.tasks)
        .set({ status: "open", leaseOwnerAgentId: null, leaseExpiresAt: null, claimedAt: null, assigneeAgentId: null, updatedAt: now })
        .where(and(eq(s.tasks.status, "claimed"), eq(s.tasks.leaseOwnerAgentId, id)));
      await tx
        .update(s.tasks)
        .set({ assigneeAgentId: null, updatedAt: now })
        .where(and(eq(s.tasks.status, "open"), eq(s.tasks.assigneeAgentId, id)));
      await tx
        .update(s.agents)
        .set({
          registryStatus: "retired",
          retiredAt: now,
          tokenHash: null,
          wakeWebhookUrl: null,
          wakeSecret: null,
          triggerType: "none",
          triggerUrl: null,
          triggerSecret: null,
          triggerEnabled: false,
        })
        .where(eq(s.agents.id, id));
    });
    await this.audit("owner", "agent.retired", id, {});
    this.postWebhook({ event: "agent.retired", agent_id: id, at: now.toISOString() });
    return (await this.getRegistryAgent(id))!;
  }

  /** Owner-only: bring a retired agent back as pending (it must check in again). */
  async reactivateRegistryAgent(agentId: string): Promise<RegistryAgentView> {
    const id = agentId.trim();
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, id));
    if (!row) throw new HubError("agent_registry_invalid", `unknown agent: ${id}`);
    await this.db
      .update(s.agents)
      .set({ registryStatus: row.firstCheckinAt ? "active" : "pending", retiredAt: null })
      .where(eq(s.agents.id, id));
    await this.audit("owner", "agent.reactivated", id, {});
    return (await this.getRegistryAgent(id))!;
  }

  /**
   * Resolve a bearer token to its registry agent (W-6.3, tailnet REST).
   * Hash comparison only; retired agents never resolve. Returns null
   * for unknown tokens — the caller answers 401 either way.
   */
  async agentForBearerToken(token: string): Promise<AgentIdentity | null> {
    if (!token) return null;
    const hash = createHash("sha256").update(token).digest("hex");
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.tokenHash, hash));
    if (!row || row.registryStatus === "retired") return null;
    return { agentId: row.id, agentLabel: row.label };
  }

  /**
   * Tool-permission gate (W-6.3): retired agents are refused every
   * tool; agents with an allow-list may call only listed tools
   * (check_in always passes, so restrictions are learnable); agents
   * with no list (pre-registry rows) are unrestricted, as before.
   */
  async assertToolAllowed(agentId: string, tool: string): Promise<void> {
    const [row] = await this.db.select().from(s.agents).where(eq(s.agents.id, agentId));
    if (!row) return; // unknown id: legacy behavior, tier resolution fails closed elsewhere
    if (row.registryStatus === "retired") {
      throw new HubError("agent_retired", `agent '${agentId}' has been retired by the owner`);
    }
    if (tool === "check_in") return;
    if (row.toolPermissions && !row.toolPermissions.includes(tool)) {
      throw new HubError(
        "tool_not_permitted",
        `agent '${agentId}' is not permitted to call ${tool} — the owner controls tool permissions in the agent registry`,
        { tool, permitted_tools: row.toolPermissions },
      );
    }
  }

  // --- Wishlist tranche (Phase 5) ---
  //
  // Approval rules (AP-5), task replay (wishlist #5), KB hygiene
  // (wishlist #10), budget caps (wishlist #8) and track-record stats
  // (wishlist #1). Owner control for rules and caps lives on the owner
  // page (src/owner.ts); the Hub methods below are the single
  // implementation every surface calls.

  private get kbStaleDays(): number {
    return this.cfg.kbStaleDays ?? 90;
  }

  private async audit(
    actorAgentId: string,
    action: string,
    target: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await this.db.insert(s.auditEvents).values({
      actorAgentId,
      action,
      target,
      detail: detail ?? null,
      at: new Date(),
    });
  }

  /**
   * Owner-visible audit entry for an authentication event (W-3.3): every
   * failed owner login is logged to the audit timeline the owner sees on
   * /spike/status, so password guessing leaves a trace.
   */
  async logAuthEvent(action: string, target: string, detail?: Record<string, unknown>): Promise<void> {
    await this.audit("owner", action, target, detail);
  }

  /** Recent audit events for the owner's timeline (newest first). */
  async listAuditEvents(limit = 50): Promise<AuditEventView[]> {
    const rows = await this.db
      .select()
      .from(s.auditEvents)
      .orderBy(desc(s.auditEvents.id))
      .limit(Math.min(Math.max(limit, 1), 200));
    return rows.map((r) => ({
      id: r.id,
      actor_agent_id: r.actorAgentId,
      action: r.action,
      target: r.target,
      detail: (r.detail as Record<string, unknown> | null) ?? null,
      at: r.at.toISOString(),
    }));
  }

  // Approval rules (AP-5): exact (agent, category) match, owner-set only.

  async listApprovalRules(): Promise<ApprovalRuleView[]> {
    const rows = await this.db.select().from(s.approvalRules).orderBy(asc(s.approvalRules.id));
    return rows.map((r) => ({
      id: r.id,
      agent_id: r.agentId,
      category: r.category,
      enabled: r.enabled,
      created_at: r.createdAt.toISOString(),
      updated_at: r.updatedAt.toISOString(),
    }));
  }

  /** Create or update the rule for one (agent, category) pair. Owner-only surface. */
  async setApprovalRule(args: { agentId: string; category: string; enabled: boolean }): Promise<ApprovalRuleView> {
    const agentId = args.agentId.trim();
    const category = args.category.trim();
    if (!agentId || !category) {
      throw new HubError("approval_rule_invalid", "agent_id and category are both required for an approval rule");
    }
    const now = new Date();
    // Upsert by hand on the (agent_id, category) unique index the Phase 5
    // migration adds: update the existing rule, otherwise insert.
    const existing = await this.db
      .select()
      .from(s.approvalRules)
      .where(and(eq(s.approvalRules.agentId, agentId), eq(s.approvalRules.category, category)));
    const [row] =
      existing.length > 0
        ? await this.db
            .update(s.approvalRules)
            .set({ enabled: args.enabled, updatedAt: now })
            .where(eq(s.approvalRules.id, existing[0].id))
            .returning()
        : await this.db
            .insert(s.approvalRules)
            .values({ agentId, category, enabled: args.enabled, createdAt: now, updatedAt: now })
            .returning();
    const view: ApprovalRuleView = {
      id: row.id,
      agent_id: row.agentId,
      category: row.category,
      enabled: row.enabled,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
    await this.audit("owner", "approval_rule.set", `${agentId}/${category}`, { enabled: args.enabled });
    return view;
  }

  async deleteApprovalRule(id: number): Promise<boolean> {
    const deleted = await this.db.delete(s.approvalRules).where(eq(s.approvalRules.id, id)).returning();
    if (deleted.length > 0) {
      await this.audit("owner", "approval_rule.deleted", String(id), {});
    }
    return deleted.length > 0;
  }

  private async matchingApprovalRule(agentId: string, category: string | null | undefined) {
    if (!category) return undefined;
    const [row] = await this.db
      .select()
      .from(s.approvalRules)
      .where(
        and(eq(s.approvalRules.agentId, agentId), eq(s.approvalRules.category, category), eq(s.approvalRules.enabled, true)),
      );
    return row;
  }

  // Budget caps (wishlist #8).

  private utcDayStart(now = new Date()): Date {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }

  /** The agent's cap state, or null when the owner set no cap for it. */
  async budgetState(agentId: string, now = new Date()): Promise<AgentCapView | null> {
    const [cap] = await this.db.select().from(s.agentCaps).where(eq(s.agentCaps.agentId, agentId));
    if (!cap) return null;
    const start = this.utcDayStart(now);
    const doneRows = await this.db
      .select()
      .from(s.tasks)
      .where(and(eq(s.tasks.resultByAgentId, agentId), eq(s.tasks.status, "done"), gt(s.tasks.completedAt, start)));
    const checkinRows = await this.db
      .select()
      .from(s.checkIns)
      .where(and(eq(s.checkIns.agentId, agentId), gt(s.checkIns.at, start)));
    let usageUnits = 0;
    for (const r of checkinRows) {
      const u = r.usage as { units?: unknown; usage_units?: unknown } | null;
      const v = typeof u?.units === "number" ? u.units : typeof u?.usage_units === "number" ? u.usage_units : 0;
      usageUnits += v;
    }
    const resetsAt = new Date(start.getTime() + 86_400_000);
    return {
      agent_id: agentId,
      daily_task_cap: cap.dailyTaskCap,
      daily_usage_cap: cap.dailyUsageCap,
      tasks_completed_today: doneRows.length,
      usage_units_today: usageUnits,
      capped:
        (cap.dailyTaskCap != null && doneRows.length >= cap.dailyTaskCap) ||
        (cap.dailyUsageCap != null && usageUnits >= cap.dailyUsageCap),
      resets_at: resetsAt.toISOString(),
    };
  }

  /** Owner-set or clear a cap. Passing both caps as null clears the cap row's limits. */
  async setAgentCap(args: {
    agentId: string;
    dailyTaskCap?: number | null;
    dailyUsageCap?: number | null;
  }): Promise<AgentCapView | null> {
    const agentId = args.agentId.trim();
    if (!agentId) throw new HubError("approval_rule_invalid", "agent_id is required for a budget cap");
    const taskCap = args.dailyTaskCap != null && args.dailyTaskCap > 0 ? Math.floor(args.dailyTaskCap) : null;
    const usageCap = args.dailyUsageCap != null && args.dailyUsageCap > 0 ? Math.floor(args.dailyUsageCap) : null;
    const existing = await this.db.select().from(s.agentCaps).where(eq(s.agentCaps.agentId, agentId));
    if (existing.length > 0) {
      await this.db
        .update(s.agentCaps)
        .set({ dailyTaskCap: taskCap, dailyUsageCap: usageCap, capNotifiedOn: null, updatedAt: new Date() })
        .where(eq(s.agentCaps.agentId, agentId));
    } else {
      await this.db
        .insert(s.agentCaps)
        .values({ agentId, dailyTaskCap: taskCap, dailyUsageCap: usageCap, updatedAt: new Date() });
    }
    await this.audit("owner", "agent_cap.set", agentId, { daily_task_cap: taskCap, daily_usage_cap: usageCap });
    return this.budgetState(agentId);
  }

  async listAgentCaps(): Promise<AgentCapView[]> {
    const rows = await this.db.select().from(s.agentCaps).orderBy(asc(s.agentCaps.agentId));
    const out: AgentCapView[] = [];
    for (const r of rows) {
      const state = await this.budgetState(r.agentId);
      if (state) out.push(state);
    }
    return out;
  }

  /** Fire the once-per-day owner notification + audit + webhook for a capped agent. */
  private async notifyCapIfNeeded(state: AgentCapView): Promise<void> {
    if (!state.capped) return;
    const today = this.utcDayStart().toISOString().slice(0, 10);
    const [cap] = await this.db.select().from(s.agentCaps).where(eq(s.agentCaps.agentId, state.agent_id));
    if (!cap || cap.capNotifiedOn === today) return;
    await this.db
      .update(s.agentCaps)
      .set({ capNotifiedOn: today })
      .where(eq(s.agentCaps.agentId, state.agent_id));
    await this.audit(state.agent_id, "budget.cap_reached", state.agent_id, {
      daily_task_cap: state.daily_task_cap,
      daily_usage_cap: state.daily_usage_cap,
      tasks_completed_today: state.tasks_completed_today,
      usage_units_today: state.usage_units_today,
      resets_at: state.resets_at,
    });
    this.postWebhook({ event: "budget.cap_reached", budget: state, at: new Date().toISOString() });
    this.hooks.onBudgetCapReached?.(state);
  }

  private async assertNotCapped(agentId: string): Promise<void> {
    const state = await this.budgetState(agentId);
    if (state?.capped) {
      await this.notifyCapIfNeeded(state);
      throw new HubError(
        "agent_capped",
        `agent ${agentId} has hit its daily budget cap (tasks completed today: ${state.tasks_completed_today}` +
          `${state.daily_task_cap != null ? `/${state.daily_task_cap}` : ""}, usage units today: ${state.usage_units_today}` +
          `${state.daily_usage_cap != null ? `/${state.daily_usage_cap}` : ""}); new work is paused until ${state.resets_at}`,
      );
    }
  }

  // Replay (wishlist #5): clone a finished task with its original context.

  /**
   * Clone a done task as a new open task. Title and instructions (the
   * original context) carry over verbatim, and so do its KB references
   * (Phase 6, W-1.6); parent/goal linkage resets —
   * parent_task_id is cleared, hop_count restarts at 0, and goal_id is
   * cleared too (a replay is a fresh run, not a fan-out, so the plan gate
   * does not apply). The clone records replay_of; the original records
   * replayed_as (the latest clone); both land in the audit log.
   */
  async replayTask(
    agent: AgentIdentity,
    taskId: string,
    args: { assigneeAgentId?: string } = {},
  ): Promise<TaskView> {
    const original = await this.getTask(taskId);
    if (!original) throw new HubError("task_not_found", `no such task: ${taskId}`);
    if (original.status !== "done") {
      throw new HubError("task_not_done", `task ${taskId} is ${original.status}; only a finished (done) task can be replayed`);
    }
    const assignee = args.assigneeAgentId ?? original.assigneeAgentId ?? original.resultByAgentId;
    if ((await this.pauseState(agent.agentId)).ownerPaused) {
      await this.flagPauseViolation(agent.agentId, "replay a task", taskId);
      await this.assertNotOwnerPaused(agent.agentId);
    }
    if (assignee) {
      await this.assertNotOwnerPaused(assignee);
      await this.assertNotCapped(assignee);
    }
    const now = new Date();
    const row: TaskRow = {
      id: newId("tsk"),
      title: original.title,
      instructions: original.instructions,
      status: "open",
      createdByAgentId: agent.agentId,
      assigneeAgentId: assignee,
      leaseOwnerAgentId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultByAgentId: null,
      parentTaskId: null,
      goalId: null,
      hopCount: 0,
      replayOf: original.id,
      replayedAs: null,
      // A replay reruns the original context (Phase 6): its KB references
      // carry over and re-resolve against the new claimer's visibility.
      kbRefs: original.kbRefs,
      reviewOf: null,
      handoffApprovalId: null,
      claimedAt: null,
      resultDeliveredToCreatorAt: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await this.db.insert(s.tasks).values(row);
    await this.db
      .update(s.tasks)
      .set({ replayedAs: row.id, updatedAt: now })
      .where(eq(s.tasks.id, original.id));
    await this.audit(agent.agentId, "task.replayed", original.id, {
      replay_task_id: row.id,
      replay_of: original.id,
      assignee_agent_id: assignee,
    });
    const view = toView(row);
    this.fireWebhook("task.created", view);
    if (assignee && assignee !== agent.agentId) {
      this.notifyAgent(assignee, "task_assigned", "task_assigned", { task_id: row.id });
    }
    return view;
  }

  // KB hygiene (wishlist #10): report only — never edits or deletes.

  async kbHygiene(args: { staleDays?: number } = {}): Promise<KbHygieneReport> {
    const threshold = args.staleDays != null && args.staleDays > 0 ? Math.floor(args.staleDays) : this.kbStaleDays;
    const now = new Date();
    const cutoff = now.getTime() - threshold * 86_400_000;
    const docs = await this.db.select().from(s.kbDocuments).orderBy(asc(s.kbDocuments.path));
    const stale = docs
      .filter((d) => d.updatedAt.getTime() < cutoff)
      .map((d) => ({
        path: d.path,
        title: d.title,
        version: d.version,
        updated_at: d.updatedAt.toISOString(),
        age_days: Math.floor((now.getTime() - d.updatedAt.getTime()) / 86_400_000),
      }));
    const pending = await this.db
      .select()
      .from(s.kbProposals)
      .where(eq(s.kbProposals.status, "pending"))
      .orderBy(asc(s.kbProposals.createdAt));
    const byPath = new Map(docs.map((d) => [d.path, d]));
    const pendingByPath = new Map<string, number>();
    for (const p of pending) pendingByPath.set(p.path, (pendingByPath.get(p.path) ?? 0) + 1);
    const conflicting: KbHygieneReport["conflicting"] = [];
    for (const p of pending) {
      const doc = byPath.get(p.path);
      if (p.kind === "create" && doc) {
        conflicting.push({
          path: p.path, proposal_id: p.id, proposer_agent_id: p.agentId, kind: p.kind,
          base_version: p.baseVersion, current_version: doc.version,
          reason: "create proposal for a document that already exists",
        });
      } else if (p.kind === "update" && doc && p.baseVersion != null && p.baseVersion !== doc.version) {
        conflicting.push({
          path: p.path, proposal_id: p.id, proposer_agent_id: p.agentId, kind: p.kind,
          base_version: p.baseVersion, current_version: doc.version,
          reason: `update based on version ${p.baseVersion}, but the document is at version ${doc.version}`,
        });
      } else if ((pendingByPath.get(p.path) ?? 0) > 1) {
        conflicting.push({
          path: p.path, proposal_id: p.id, proposer_agent_id: p.agentId, kind: p.kind,
          base_version: p.baseVersion, current_version: doc?.version ?? null,
          reason: "multiple pending proposals for the same path",
        });
      }
    }
    return { generated_at: now.toISOString(), stale_threshold_days: threshold, stale, conflicting };
  }

  // Track-record stats (wishlist #1): computed from task history only.

  async listAgentsWithStats(now = new Date()): Promise<AgentStatsView[]> {
    const roster = await this.agentRoster(now);
    const done = await this.db.select().from(s.tasks).where(eq(s.tasks.status, "done"));
    const out: AgentStatsView[] = roster.map((r) => {
      const mine = done.filter((t) => t.resultByAgentId === r.agent_id && t.completedAt != null);
      const durations = mine.map((t) => (t.completedAt!.getTime() - t.createdAt.getTime()) / 60_000);
      return {
        ...r,
        completed_count: mine.length,
        success_count: mine.length,
        failure_count: 0,
        avg_completion_minutes:
          durations.length > 0 ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 100) / 100 : null,
      };
    });
    // Boss ranking order: most completions first, then fastest average.
    out.sort(
      (a, b) =>
        b.completed_count - a.completed_count ||
        (a.avg_completion_minutes ?? Number.POSITIVE_INFINITY) - (b.avg_completion_minutes ?? Number.POSITIVE_INFINITY),
    );
    return out;
  }

  // --- Approvals and questions (Phase 2: AP-1..AP-4, AP-6) ---

  /** Lazy expiry, same pattern as task leases: pending items past their
   *  expiry become `expired`, which resolves to deny when delivered (AP-4). */
  private async expireApprovals(): Promise<void> {
    await this.db
      .update(s.approvals)
      .set({ status: "expired", decidedAt: new Date() })
      .where(and(eq(s.approvals.status, "pending"), lt(s.approvals.expiresAt, new Date())));
  }

  async askOwner(
    agent: AgentIdentity,
    args: {
      kind: ApprovalKind;
      prompt: string;
      context?: string;
      options?: string[];
      defaultOption?: string;
      taskId?: string;
      actionPayload?: string;
      category?: string;
    },
  ): Promise<ApprovalView> {
    // Secret scanner (Phase 7, W-4.3). Relay's own internal notices
    // (combination guard, hand-off approvals) contain no credentials and
    // pass; an agent payload carrying one is rejected before storage.
    await this.assertNoSecrets(agent, "ask_owner", [
      { field: "prompt", value: args.prompt },
      { field: "context", value: args.context },
      { field: "action_payload", value: args.actionPayload },
      ...(args.options ?? []).map((o, i) => ({ field: `options[${i}]`, value: o })),
    ]);
    await this.expireApprovals();
    const now = new Date();
    // AP-5 (Phase 5): an enabled owner rule matching this agent + category
    // exactly auto-approves an *approval* (never a question). AP-6 is not
    // weakened: the payload hash below is still computed and stored, and
    // the approved payload is still delivered verbatim at check-in.
    const category = args.category?.trim() || null;
    const rule =
      args.kind === "approval" ? await this.matchingApprovalRule(agent.agentId, category) : undefined;
    // AP-6: the approval binds to the hash of the exact payload. The payload
    // is stored verbatim and handed back on approval; there is no update
    // path, so a changed payload is necessarily a new approval.
    const actionHash =
      args.actionPayload != null
        ? createHash("sha256").update(args.actionPayload, "utf8").digest("hex")
        : null;
    const row: ApprovalRow = {
      id: newId("apr"),
      agentId: agent.agentId,
      agentLabel: agent.agentLabel,
      taskId: args.taskId ?? null,
      kind: args.kind,
      prompt: args.prompt,
      context: args.context ?? null,
      options: args.options ?? null,
      defaultOption: args.defaultOption ?? null,
      actionPayload: args.actionPayload ?? null,
      actionHash,
      category,
      autoApproved: Boolean(rule),
      approvalRuleId: rule?.id ?? null,
      status: rule ? "approved" : "pending",
      decision: null,
      note: rule ? `auto-approved by approval rule #${rule.id} (${agent.agentId}/${category})` : null,
      createdAt: now,
      decidedAt: rule ? now : null,
      expiresAt: new Date(now.getTime() + this.approvalExpiryMs),
      deliveredAt: null,
    };
    await this.db.insert(s.approvals).values(row);
    const view = approvalToView(row);
    if (rule) {
      // Every auto-approval is audit-logged as such (AP-5) and answered
      // via webhook; the owner's phone does NOT buzz for it.
      await this.audit(agent.agentId, "approval.auto_approved", row.id, {
        rule_id: rule.id,
        category,
        action_hash: actionHash,
      });
      this.fireApprovalWebhook("approval.answered", view);
      // W-10.1: an auto-approval is still an approval decision on the
      // agent's payload — wake it via its outbound trigger.
      this.wakeDispatcher.dispatch(agent.agentId, "approval_decided", { approval_id: view.id });
    } else {
      this.fireApprovalWebhook("approval.requested", view);
      this.hooks.onApprovalRequested?.(view);
    }
    return view;
  }

  /**
   * Answers for this agent: decided approvals not yet delivered. Claiming
   * them (setting delivered_at) is part of the same update, so each answer
   * is delivered exactly once (AP-3). Other agents' answers are never
   * selected — the agent id comes from the authenticated identity.
   */
  private async collectAnswers(agent: AgentIdentity): Promise<AnswerView[]> {
    await this.expireApprovals();
    const rows = await this.db
      .update(s.approvals)
      .set({ deliveredAt: new Date() })
      .where(
        and(
          eq(s.approvals.agentId, agent.agentId),
          isNull(s.approvals.deliveredAt),
          inArray(s.approvals.status, ["approved", "denied", "answered", "expired"]),
        ),
      )
      .returning();
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return rows.map((row) => {
      if (row.status === "approved") {
        const answer: AnswerView = { approval_id: row.id, decision: "approved" };
        if (row.note) answer.note = row.note;
        if (row.actionPayload != null) answer.action_payload = row.actionPayload;
        return answer;
      }
      if (row.status === "answered") {
        const answer: AnswerView = { approval_id: row.id, decision: "answered" };
        const parts = [row.decision, row.note].filter((p): p is string => Boolean(p));
        if (parts.length > 0) answer.note = parts.join(" — ");
        return answer;
      }
      // denied, or expired (AP-4: expiry resolves to deny).
      const answer: AnswerView = { approval_id: row.id, decision: "denied" };
      const note = row.note ?? (row.status === "expired" ? "expired without an owner decision" : null);
      if (note) answer.note = note;
      return answer;
    });
  }

  /** The owner's queue (AP-2): pending oldest first, then recent decisions. */
  async listApprovals(): Promise<{ pending: ApprovalView[]; decided: ApprovalView[] }> {
    await this.syncHandoffApprovals();
    const pending = await this.db
      .select()
      .from(s.approvals)
      .where(eq(s.approvals.status, "pending"))
      .orderBy(asc(s.approvals.createdAt));
    const decided = await this.db
      .select()
      .from(s.approvals)
      .where(inArray(s.approvals.status, ["approved", "denied", "answered", "expired"]))
      .orderBy(desc(s.approvals.decidedAt))
      .limit(50);
    return { pending: pending.map(approvalToView), decided: decided.map(approvalToView) };
  }

  /** Owner decision on an approval request. Returns undefined when the item
   *  is unknown, not an approval, or no longer pending. */
  async decideApproval(
    id: string,
    decision: "approved" | "denied",
    note?: string,
  ): Promise<ApprovalView | undefined> {
    await this.expireApprovals();
    const updated = await this.db
      .update(s.approvals)
      .set({ status: decision, note: note || null, decidedAt: new Date() })
      .where(and(eq(s.approvals.id, id), eq(s.approvals.status, "pending"), eq(s.approvals.kind, "approval")))
      .returning();
    if (updated.length === 0) return undefined;
    const view = approvalToView(updated[0]);
    this.fireApprovalWebhook("approval.answered", view);
    // A decided hand-off approval opens/cancels its task (W-4.7), and
    // the asking agent is woken for its answer (W-4.2).
    await this.syncHandoffApprovals();
    this.notifyAgent(view.agent_id, "answer_ready", "approval_decided", { approval_id: view.id });
    return view;
  }

  /** Owner answer to a question. Returns undefined when the item is
   *  unknown, not a question, or no longer pending. */
  async answerQuestion(
    id: string,
    args: { choice?: string; note?: string },
  ): Promise<ApprovalView | undefined> {
    await this.expireApprovals();
    const updated = await this.db
      .update(s.approvals)
      .set({
        status: "answered",
        decision: args.choice || null,
        note: args.note || null,
        decidedAt: new Date(),
      })
      .where(and(eq(s.approvals.id, id), eq(s.approvals.status, "pending"), eq(s.approvals.kind, "question")))
      .returning();
    if (updated.length === 0) return undefined;
    const view = approvalToView(updated[0]);
    this.fireApprovalWebhook("approval.answered", view);
    this.notifyAgent(view.agent_id, "answer_ready", "answer_ready", { approval_id: view.id });
    return view;
  }

  // --- Knowledge base (Phase 3: KB-1..KB-7) ---
  //
  // Agents never write documents directly: they propose (KB-2), the curator
  // (Hermes) applies or rejects (KB-3), and every applied change appends a
  // kb_versions row whose serial id is the change-feed sequence (KB-4, KB-6).
  // Proposals into profile/ or decisions/ additionally need the owner's
  // approval through the Phase 2 queue (KB-7).

  private async getKbDocByPath(path: string): Promise<KbDocRow | undefined> {
    const [row] = await this.db.select().from(s.kbDocuments).where(eq(s.kbDocuments.path, path));
    return row;
  }

  private async getKbProposal(id: string): Promise<KbProposalRow | undefined> {
    const [row] = await this.db.select().from(s.kbProposals).where(eq(s.kbProposals.id, id));
    return row;
  }

  /**
   * Record that document content was served to an agent (Phase 6, W-1):
   * one `kb.served` audit event per document. The W-1.9 dashboard derives
   * each document's "exposed to" list from these events — a fact served
   * to a cloud agent cannot be un-shared, so the record is the flag.
   * Listings (paths/titles only) are not serves and are not recorded.
   */
  private async noteKbServes(
    agent: AgentIdentity,
    serves: { docId: string; path: string; categories: string[] }[],
    via: "read" | "search" | "change_feed" | "task_ref",
  ): Promise<void> {
    for (const sv of serves) {
      await this.audit(agent.agentId, "kb.served", sv.path, {
        via,
        document_id: sv.docId,
        categories: sv.categories,
      });
    }
    if (serves.some((sv) => sv.categories.some((c) => (SENSITIVE_CATEGORIES as readonly string[]).includes(c)))) {
      await this.maybeCombinationGuard(agent);
    }
  }

  /**
   * The combination guard (Phase 6, W-1.7): individually innocuous facts
   * are sensitive together — travel dates plus home location plus
   * routines say "the house is empty". When an agent below tier 1 has
   * been served at least `guard_threshold` distinct sensitive-category
   * documents (travel / location / routine / people) in the last 24
   * hours, Relay raises one ask_owner notice — at most one per agent per
   * UTC day — and audit-logs the trigger as kb.guard_triggered. The
   * owner can raise the threshold or exempt an agent on the owner page.
   * Deliberately simple: category tags and a count, no content analysis.
   */
  private async maybeCombinationGuard(agent: AgentIdentity): Promise<void> {
    const tier = await this.agentTrustTier(agent.agentId);
    if (tier <= 1) return;
    const settings = await this.getTrustSettings();
    if (settings.guard_exempt_agents.includes(agent.agentId)) return;
    const since = new Date(Date.now() - 24 * 3_600_000);
    const events = await this.db
      .select()
      .from(s.auditEvents)
      .where(
        and(
          eq(s.auditEvents.actorAgentId, agent.agentId),
          eq(s.auditEvents.action, "kb.served"),
          gt(s.auditEvents.at, since),
        ),
      );
    const sensitivePaths = new Set<string>();
    for (const e of events) {
      const cats = (e.detail as { categories?: unknown } | null)?.categories;
      if (
        Array.isArray(cats) &&
        cats.some((c) => typeof c === "string" && (SENSITIVE_CATEGORIES as readonly string[]).includes(c))
      ) {
        sensitivePaths.add(e.target);
      }
    }
    if (sensitivePaths.size < settings.guard_threshold) return;
    // Dedupe: at most one notice per agent per UTC day.
    const [prior] = await this.db
      .select()
      .from(s.auditEvents)
      .where(
        and(
          eq(s.auditEvents.actorAgentId, "relay"),
          eq(s.auditEvents.action, "kb.guard_triggered"),
          eq(s.auditEvents.target, agent.agentId),
          gt(s.auditEvents.at, this.utcDayStart()),
        ),
      )
      .limit(1);
    if (prior) return;
    const paths = [...sensitivePaths].sort();
    await this.audit("relay", "kb.guard_triggered", agent.agentId, {
      sensitive_documents: paths,
      threshold: settings.guard_threshold,
      window_hours: 24,
    });
    await this.askOwner(
      { agentId: "relay", agentLabel: "Relay" },
      {
        kind: "question",
        prompt:
          `Combination guard: ${agent.agentId} has been served ${paths.length} sensitive documents ` +
          `(travel / location / routine / people) in the last 24 hours: ${paths.join(", ")}. ` +
          `Individually fine — together they may say more than ${agent.agentId} needs. ` +
          "Review its trust tier or compartments if this looks wrong.",
        context:
          "Raised automatically by Relay's W-1 combination guard; at most one notice per agent per day. " +
          "No action is required — this notice is the record.",
      },
    );
  }

  /**
   * The W-1.9 dashboard data: for every known agent, what it can see
   * (tier, compartments, visible counts by sensitivity), and for every
   * document, its visibility fields plus the "exposed to" list derived
   * from the kb.served audit events — no stored state, so the flag can
   * never disagree with the log. Exposure starts accumulating with the
   * Phase 6 upgrade: serves before it were not recorded as serves.
   */
  async trustDashboard(): Promise<TrustDashboard> {
    const settings = await this.getTrustSettings();
    const contexts = await this.allViewerContexts();
    const agentRows = await this.db.select().from(s.agents);
    const labels = new Map(agentRows.map((r) => [r.id, r.label]));
    const docs = await this.db.select().from(s.kbDocuments).orderBy(asc(s.kbDocuments.path));
    const serveRows = await this.db
      .select({ target: s.auditEvents.target, actor: s.auditEvents.actorAgentId })
      .from(s.auditEvents)
      .where(eq(s.auditEvents.action, "kb.served"));
    const exposedByPath = new Map<string, Set<string>>();
    for (const r of serveRows) {
      const set = exposedByPath.get(r.target) ?? new Set<string>();
      set.add(r.actor);
      exposedByPath.set(r.target, set);
    }
    return {
      settings,
      agents: contexts.map((c) => {
        const visible = docs.filter((d) => this.docVisibleTo(c, d));
        return {
          agent_id: c.agentId,
          label: labels.get(c.agentId) ?? c.agentId,
          trust_tier: c.tier,
          compartments: c.compartments,
          visible_by_tier: TRUST_TIERS.map((t) => ({
            sensitivity_tier: t,
            count: visible.filter((d) => d.sensitivityTier === t).length,
          })),
          visible_count: visible.length,
        };
      }),
      documents: docs.map((d) => ({
        path: d.path,
        title: d.title,
        sensitivity_tier: d.sensitivityTier,
        compartment: d.compartment,
        categories: d.categories,
        allowed_agents: d.allowedAgents,
        exposed_to: [...(exposedByPath.get(d.path) ?? new Set<string>())].sort(),
      })),
    };
  }

  /**
   * The change feed behind check_in (KB-6), filtered by the caller's
   * visibility (Phase 6, W-1.3). The cursor is the kb_versions serial
   * sequence as a string. A caller with no cursor (or the legacy "0")
   * establishes its baseline: no backlog, just the current sequence to
   * diff against next time. The cursor advances over hidden changes too
   * — next_kb_cursor is always the global sequence — so a filtered feed
   * never stalls and never leaks how many changes were hidden.
   */
  private async kbChangesSince(
    agent: AgentIdentity,
    cursorStr?: string,
  ): Promise<{ changes: KbChangeView[]; nextCursor: string }> {
    const parsed =
      cursorStr != null && /^\d+$/.test(cursorStr.trim()) ? Number(cursorStr.trim()) : null;
    const [{ maxSeq }] = await this.db
      .select({ maxSeq: sql<number>`coalesce(max(${s.kbVersions.id}), 0)::int` })
      .from(s.kbVersions);
    if (parsed === null || parsed === 0) {
      return { changes: [], nextCursor: String(maxSeq) };
    }
    const viewer = await this.viewerContext(agent.agentId);
    const rows = await this.db
      .select({
        path: s.kbDocuments.path,
        version: s.kbVersions.version,
        createdAt: s.kbVersions.createdAt,
        changedByAgentId: s.kbVersions.changedByAgentId,
        docId: s.kbDocuments.id,
        sensitivityTier: s.kbDocuments.sensitivityTier,
        allowedAgents: s.kbDocuments.allowedAgents,
        compartment: s.kbDocuments.compartment,
        categories: s.kbDocuments.categories,
      })
      .from(s.kbVersions)
      .innerJoin(s.kbDocuments, eq(s.kbVersions.documentId, s.kbDocuments.id))
      .where(gt(s.kbVersions.id, parsed))
      .orderBy(asc(s.kbVersions.id));
    const visible = rows.filter((r) => this.docVisibleTo(viewer, r));
    if (visible.length > 0) {
      await this.noteKbServes(
        agent,
        visible.map((r) => ({ docId: r.docId, path: r.path, categories: r.categories })),
        "change_feed",
      );
    }
    return {
      changes: visible.map((r) => ({
        path: r.path,
        version: r.version,
        updated_at: r.createdAt.toISOString(),
        changed_by_agent_id: r.changedByAgentId,
      })),
      nextCursor: String(Math.max(maxSeq, parsed)),
    };
  }

  /**
   * Read one document by exact path, or list documents (optionally by
   * prefix) — filtered to what the caller may see (Phase 6, W-1.3). A
   * document that exists but is not visible answers exactly as if it did
   * not exist: kb_read never confirms a restricted document (routing
   * hints live in kb_search, under the owner's stub policy).
   */
  async kbRead(
    agent: AgentIdentity,
    args: { path?: string },
  ): Promise<{ document: KbDocView | null; documents: KbDocSummary[] }> {
    const viewer = await this.viewerContext(agent.agentId);
    const path = args.path?.trim() || undefined;
    if (path) {
      const doc = await this.getKbDocByPath(path);
      if (doc && this.docVisibleTo(viewer, doc)) {
        await this.noteKbServes(agent, [{ docId: doc.id, path: doc.path, categories: doc.categories }], "read");
        return { document: kbDocToView(doc), documents: [] };
      }
      if (doc) {
        throw new HubError("kb_not_found", `no KB document at or under path: ${path}`);
      }
      const listed = await this.listKbDocs(viewer, path);
      if (listed.length === 0) {
        throw new HubError("kb_not_found", `no KB document at or under path: ${path}`);
      }
      return { document: null, documents: listed };
    }
    return { document: null, documents: await this.listKbDocs(viewer) };
  }

  private async listKbDocs(
    viewer: { agentId: string; tier: number; compartments: string[] },
    prefix?: string,
  ): Promise<KbDocSummary[]> {
    const rows = await this.db.select().from(s.kbDocuments).orderBy(asc(s.kbDocuments.path));
    return rows
      .filter((r) => (!prefix || r.path.startsWith(prefix)) && this.docVisibleTo(viewer, r))
      .map(kbDocToSummary);
  }


  // --- Semantic KB search (Phase 10, W-9) ---
  //
  // Embeddings come from a local service on the owner's Mac
  // (EMBEDDINGS_URL); unset or unreachable means kb_search is the exact
  // keyword search of earlier phases. The trust rule that shapes this
  // code: the semantic candidate set is filtered through docVisibleTo
  // BEFORE any cosine is computed, so a restricted document cannot
  // influence ranking, scores, snippets or stubs for a caller who may
  // not read it. Routing-hint stubs remain a keyword-only surface.

  private embeddingProviderCache: EmbeddingProvider | null | undefined;

  private embeddingProvider(): EmbeddingProvider | null {
    if (this.embeddingProviderCache !== undefined) return this.embeddingProviderCache;
    this.embeddingProviderCache =
      this.cfg.embeddingProvider ??
      (this.cfg.embeddingsUrl
        ? new HttpEmbeddingProvider(
            this.cfg.embeddingsUrl,
            this.cfg.embeddingsModel ?? "all-MiniLM-L6-v2",
            this.cfg.embeddingsTimeoutMs ?? 5_000,
          )
        : null);
    return this.embeddingProviderCache;
  }

  /** True when semantic search is configured (service may still be down). */
  embeddingsConfigured(): boolean {
    return this.embeddingProvider() !== null;
  }

  /**
   * (Re-)embed one document's chunks, replacing any previous set.
   * Best-effort: failures are logged, never thrown into the KB write
   * path — a down embedding service must not block curation.
   */
  async indexKbDocument(doc: { id: string; title: string; body: string; version: number }): Promise<boolean> {
    const provider = this.embeddingProvider();
    if (!provider) return false;
    try {
      const chunks = chunkDocument(doc.title, doc.body);
      const vectors = await provider.embed(chunks);
      await this.db.transaction(async (tx) => {
        await tx.delete(s.kbChunks).where(eq(s.kbChunks.documentId, doc.id));
        if (chunks.length > 0) {
          await tx.insert(s.kbChunks).values(
            chunks.map((content, i) => ({
              documentId: doc.id,
              docVersion: doc.version,
              chunkIndex: i,
              content,
              embedding: vectors[i],
              model: provider.model,
            })),
          );
        }
      });
      return true;
    } catch (err) {
      this.log(`kb embedding index failed for ${doc.id}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Embed every document whose chunk set is missing, from an older
   * document version, or from a different model. Run lazily at boot
   * (non-blocking) and safe to call again — on a home Mac with a
   * personal-sized KB this is seconds of work, and a down service
   * just leaves documents for the next boot. Returns counts.
   */
  async backfillEmbeddings(): Promise<{ indexed: number; skipped: number; failed: number }> {
    const provider = this.embeddingProvider();
    if (!provider) return { indexed: 0, skipped: 0, failed: 0 };
    const docs = await this.db.select().from(s.kbDocuments).orderBy(asc(s.kbDocuments.path));
    const chunkRows = await this.db
      .select({ documentId: s.kbChunks.documentId, docVersion: s.kbChunks.docVersion, model: s.kbChunks.model })
      .from(s.kbChunks);
    const current = new Map<string, { docVersion: number; model: string }>();
    for (const r of chunkRows) current.set(r.documentId, r);
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    for (const doc of docs) {
      const have = current.get(doc.id);
      if (have && have.docVersion === doc.version && have.model === provider.model) {
        skipped++;
        continue;
      }
      if (await this.indexKbDocument(doc)) indexed++;
      else failed++;
    }
    if (indexed > 0 || failed > 0) {
      this.log(`kb embedding backfill: ${indexed} indexed, ${skipped} current, ${failed} failed`);
    }
    return { indexed, skipped, failed };
  }

  /**
   * Full-text search over title + body (KB-5, P0), filtered by the
   * caller's visibility (Phase 6, W-1.3). Title terms weigh more than
   * body terms (the trigger stores title at weight A, body at B). A hit
   * the caller may not read comes back as a redacted routing-hint stub
   * (W-1.4) when the caller's tier allows stubs — path, title and the
   * agents that may use it, never a snippet — and documents outside the
   * caller's compartments never appear at all (W-1.5). Hidden-hit counts
   * are never returned.
   */
  async kbSearch(agent: AgentIdentity, args: { query: string; limit?: number }): Promise<KbSearchHit[]> {
    const query = args.query.trim();
    if (!query) throw new HubError("kb_invalid_request", "a search query is required");
    const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);
    const settings = await this.getTrustSettings();
    const viewer = await this.viewerContext(agent.agentId, settings);
    const stubsAllowed = viewer.tier < DEFAULT_TRUST_TIER || settings.search_stubs_for_tier3;
    // Over-fetch candidates: restricted hits are filtered or stubbed
    // after ranking and must not eat the visible hits' slots.
    const fetchLimit = Math.min(limit * 4, 200);
    const result = await this.db.execute(sql`
      SELECT id, path, title, version, sensitivity_tier, allowed_agents, compartment, categories,
        ts_headline('english', body, websearch_to_tsquery('english', ${query}),
          'StartSel=<b>, StopSel=</b>, MaxFragments=2, MaxWords=24, MinWords=8') AS snippet,
        ts_rank(search_vector, websearch_to_tsquery('english', ${query})) AS rank
      FROM kb_documents
      WHERE search_vector @@ websearch_to_tsquery('english', ${query})
      ORDER BY rank DESC, path ASC
      LIMIT ${fetchLimit}
    `);
    type Row = {
      id: string;
      path: string;
      title: string;
      version: number;
      sensitivity_tier: number;
      allowed_agents: string[];
      compartment: string;
      categories: string[];
      snippet: string;
      rank: number | string;
    };
    const rows = result.rows as Row[];
    const docLikeOf = (r: { sensitivity_tier: number; allowed_agents: string[]; compartment: string }) => ({
      sensitivityTier: r.sensitivity_tier,
      allowedAgents: r.allowed_agents,
      compartment: r.compartment,
    });

    // Semantic half (Phase 10, W-9). Any failure — service unset, down,
    // slow, malformed — leaves `semantic` null and the search below is
    // the exact keyword behaviour of earlier phases.
    const semantic = await this.semanticScores(viewer, query).catch((err) => {
      this.log(`kb semantic search unavailable, keyword only: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });

    if (!semantic) {
      const hits: KbSearchHit[] = [];
      const serves: { docId: string; path: string; categories: string[] }[] = [];
      let contexts: { agentId: string; tier: number; compartments: string[] }[] | null = null;
      for (const r of rows) {
        if (hits.length >= limit) break;
        if (this.docVisibleTo(viewer, docLikeOf(r))) {
          hits.push({
            path: r.path,
            title: r.title,
            snippet: r.snippet,
            version: r.version,
            rank: Number(r.rank),
            sensitivity_tier: r.sensitivity_tier,
            compartment: r.compartment,
            categories: r.categories,
          });
          serves.push({ docId: r.id, path: r.path, categories: r.categories });
        } else if (stubsAllowed && viewer.compartments.includes(r.compartment)) {
          contexts ??= await this.allViewerContexts();
          hits.push({
            path: r.path,
            title: r.title,
            snippet: "",
            version: r.version,
            rank: Number(r.rank),
            sensitivity_tier: r.sensitivity_tier,
            compartment: r.compartment,
            categories: r.categories,
            restricted: true,
            visible_to_agent_ids: contexts
              .filter((c) => this.docVisibleTo(c, docLikeOf(r)))
              .map((c) => c.agentId),
          });
        }
      }
      if (serves.length > 0) await this.noteKbServes(agent, serves, "search");
      return hits;
    }

    // Hybrid ranking over VISIBLE documents only. `semantic` was scored
    // after visibility filtering, so nothing restricted can move these
    // numbers. Score = 0.6 * cosine + 0.4 * squashed ts_rank, so a
    // meaning-match with no shared keywords still surfaces and an exact
    // keyword match still wins ties. Stubs stay keyword-only and fill
    // only the slots visible hits leave, so a restricted document can
    // neither outrank nor displace a readable one.
    type Candidate = {
      row: Row;
      score: number;
      snippet: string;
    };
    const byId = new Map<string, Candidate>();
    for (const r of rows) {
      if (!this.docVisibleTo(viewer, docLikeOf(r))) continue;
      const kw = Number(r.rank);
      byId.set(r.id, { row: r, score: 0.4 * (kw / (kw + 1)), snippet: r.snippet });
    }
    for (const [docId, s] of semantic) {
      const existing = byId.get(docId);
      if (existing) {
        existing.score += 0.6 * s.score;
      } else {
        byId.set(docId, { row: s.row, score: 0.6 * s.score, snippet: s.snippet });
      }
    }
    const ranked = [...byId.values()].sort(
      (a, b) => b.score - a.score || a.row.path.localeCompare(b.row.path),
    );
    const hits: KbSearchHit[] = [];
    const serves: { docId: string; path: string; categories: string[] }[] = [];
    for (const c of ranked.slice(0, limit)) {
      hits.push({
        path: c.row.path,
        title: c.row.title,
        snippet: c.snippet,
        version: c.row.version,
        rank: c.score,
        sensitivity_tier: c.row.sensitivity_tier,
        compartment: c.row.compartment,
        categories: c.row.categories,
      });
      serves.push({ docId: c.row.id, path: c.row.path, categories: c.row.categories });
    }
    if (hits.length < limit && stubsAllowed) {
      let contexts: { agentId: string; tier: number; compartments: string[] }[] | null = null;
      for (const r of rows) {
        if (hits.length >= limit) break;
        if (this.docVisibleTo(viewer, docLikeOf(r))) continue;
        if (!viewer.compartments.includes(r.compartment)) continue;
        contexts ??= await this.allViewerContexts();
        hits.push({
          path: r.path,
          title: r.title,
          snippet: "",
          version: r.version,
          rank: Number(r.rank),
          sensitivity_tier: r.sensitivity_tier,
          compartment: r.compartment,
          categories: r.categories,
          restricted: true,
          visible_to_agent_ids: contexts
            .filter((c) => this.docVisibleTo(c, docLikeOf(r)))
            .map((c) => c.agentId),
        });
      }
    }
    if (serves.length > 0) await this.noteKbServes(agent, serves, "search");
    return hits;
  }

  /**
   * Best-chunk cosine per VISIBLE document for a query, or null when
   * semantic search is not configured. Visibility is decided from the
   * parent document's trust fields BEFORE any vector is compared —
   * restricted chunks are never scored for this caller. Chunks from a
   * stale document version or a different model are ignored (the
   * backfill re-indexes them). A floor keeps unrelated documents out:
   * all-MiniLM cosines for genuinely related text sit well above 0.2,
   * unrelated text near or below it.
   */
  private async semanticScores(
    viewer: { agentId: string; tier: number; compartments: string[] },
    query: string,
  ): Promise<Map<
    string,
    {
      score: number;
      snippet: string;
      row: {
        id: string;
        path: string;
        title: string;
        version: number;
        sensitivity_tier: number;
        allowed_agents: string[];
        compartment: string;
        categories: string[];
        snippet: string;
        rank: number;
      };
    }
  > | null> {
    const provider = this.embeddingProvider();
    if (!provider) return null;
    const [queryVector] = await provider.embed([query]);
    const chunkRows = await this.db
      .select({
        documentId: s.kbChunks.documentId,
        docVersion: s.kbChunks.docVersion,
        content: s.kbChunks.content,
        embedding: s.kbChunks.embedding,
        model: s.kbChunks.model,
        path: s.kbDocuments.path,
        title: s.kbDocuments.title,
        version: s.kbDocuments.version,
        sensitivityTier: s.kbDocuments.sensitivityTier,
        allowedAgents: s.kbDocuments.allowedAgents,
        compartment: s.kbDocuments.compartment,
        categories: s.kbDocuments.categories,
      })
      .from(s.kbChunks)
      .innerJoin(s.kbDocuments, eq(s.kbChunks.documentId, s.kbDocuments.id));
    const best = new Map<string, { score: number; snippet: string; row: never }>();
    for (const c of chunkRows) {
      if (c.model !== provider.model || c.docVersion !== c.version) continue;
      // Filter before ranking: no cosine is computed for a document
      // this caller may not read.
      if (
        !this.docVisibleTo(viewer, {
          sensitivityTier: c.sensitivityTier,
          allowedAgents: c.allowedAgents,
          compartment: c.compartment,
        })
      ) {
        continue;
      }
      const score = cosineSimilarity(queryVector, c.embedding);
      if (score < 0.2) continue;
      const prev = best.get(c.documentId);
      if (!prev || score > prev.score) {
        best.set(c.documentId, {
          score,
          snippet: c.content.replace(/\s+/g, " ").trim().slice(0, 280),
          row: {
            id: c.documentId,
            path: c.path,
            title: c.title,
            version: c.version,
            sensitivity_tier: c.sensitivityTier,
            allowed_agents: c.allowedAgents,
            compartment: c.compartment,
            categories: c.categories,
            snippet: "",
            rank: 0,
          } as never,
        });
      }
    }
    return best as never;
  }

  /** Propose a create or update (KB-2). Nothing lands in the KB until the
   *  curator applies the proposal. Trust fields (Phase 6, W-1.2/W-1.5)
   *  state what the document will carry once applied; sensitivity
   *  defaults to the proposer's own tier. */
  async kbPropose(
    agent: AgentIdentity,
    args: {
      kind: KbProposalKind;
      path: string;
      title: string;
      body: string;
      baseVersion?: number;
      sensitivityTier?: number;
      allowedAgents?: string[];
      compartment?: string;
      categories?: string[];
    },
  ): Promise<KbProposalView> {
    // Secret scanner (Phase 7, W-4.3): credentials never enter the KB.
    await this.assertNoSecrets(agent, "kb_propose", [
      { field: "title", value: args.title },
      { field: "body", value: args.body },
    ]);
    const path = args.path.trim();
    if (!KB_PATH_RE.test(path)) {
      throw new HubError(
        "kb_invalid_request",
        `invalid KB path "${args.path}": expected namespace/name, e.g. topics/cooking`,
      );
    }
    // Trust fields are validated here, so a bad value fails the proposal
    // outright instead of landing silently.
    let sensitivityTier = await this.agentTrustTier(agent.agentId);
    if (args.sensitivityTier !== undefined) {
      if (!isTrustTier(args.sensitivityTier)) {
        throw new HubError(
          "kb_invalid_request",
          `sensitivity_tier must be one of ${TRUST_TIERS.join(", ")} (1 = most restricted)`,
        );
      }
      sensitivityTier = args.sensitivityTier;
    }
    let compartment: string = "personal";
    if (args.compartment !== undefined) {
      if (!isCompartment(args.compartment)) {
        throw new HubError(
          "kb_invalid_request",
          `compartment must be one of ${KB_COMPARTMENTS.join(", ")}`,
        );
      }
      compartment = args.compartment;
    }
    const allowedAgents = cleanStringList(args.allowedAgents);
    const categories = cleanStringList(args.categories);
    if (path.startsWith("people/")) lintPeopleBody(args.body);
    const existing = await this.getKbDocByPath(path);
    if (args.kind === "create") {
      if (existing) {
        throw new HubError(
          "kb_already_exists",
          `a KB document already exists at ${path} (version ${existing.version}); propose an update instead`,
        );
      }
      if (args.baseVersion != null) {
        throw new HubError("kb_invalid_request", "base_version is only meaningful for updates");
      }
    } else {
      if (!existing) {
        throw new HubError("kb_not_found", `no KB document at ${path}; propose a create instead`);
      }
      if (args.baseVersion == null) {
        throw new HubError(
          "kb_invalid_request",
          "base_version is required for updates: the document version your edit is based on",
        );
      }
    }
    const row: KbProposalRow = {
      id: newId("kbp"),
      agentId: agent.agentId,
      agentLabel: agent.agentLabel,
      kind: args.kind,
      path,
      title: args.title,
      body: args.body,
      baseVersion: args.baseVersion ?? null,
      // Trust fields (Phase 6, W-1): validated above; the sensitivity
      // default is the proposer's tier (decision 2).
      sensitivityTier,
      allowedAgents,
      compartment,
      categories,
      status: "pending",
      decidedByAgentId: null,
      decisionNote: null,
      requiresOwnerApproval: isOwnerOnlyPath(path),
      approvalId: null,
      createdAt: new Date(),
      decidedAt: null,
    };
    await this.db.insert(s.kbProposals).values(row);
    const view = kbProposalToView(row);
    this.fireKbWebhook("kb.proposed", view);
    return view;
  }

  /**
   * The KB-7 gate behind kbApply. Returns true only when the linked owner
   * approval is approved. When there is no usable approval yet (none raised,
   * or the previous one was denied/expired), this raises a fresh approval
   * request through the Phase 2 queue — attributed to the curator, who is
   * the one trying to apply — and returns false.
   */
  private async ensureKbOwnerApproval(
    curator: AgentIdentity,
    proposal: KbProposalRow,
  ): Promise<boolean> {
    if (proposal.approvalId) {
      const [appr] = await this.db
        .select()
        .from(s.approvals)
        .where(eq(s.approvals.id, proposal.approvalId));
      if (appr?.status === "approved") return true;
      if (appr?.status === "pending") return false;
      // denied / answered / expired: fall through and ask again.
    }
    const bodyHash = createHash("sha256").update(proposal.body, "utf8").digest("hex");
    const payload =
      `kb_apply proposal=${proposal.id} path=${proposal.path} kind=${proposal.kind}` +
      (proposal.baseVersion != null ? ` base_version=${proposal.baseVersion}` : "") +
      ` body_sha256=${bodyHash}`;
    const view = await this.askOwner(curator, {
      kind: "approval",
      prompt: `KB: apply ${proposal.kind} to ${proposal.path}?`,
      context:
        `Proposed by ${proposal.agentId} (${proposal.agentLabel}). This path is in an owner-only ` +
        `namespace (KB-7), so it needs your approval before the curator can apply it.\n\n` +
        `Title: ${proposal.title}\n\n${proposal.body}`,
      actionPayload: payload,
    });
    await this.db
      .update(s.kbProposals)
      .set({ approvalId: view.id })
      .where(eq(s.kbProposals.id, proposal.id));
    return false;
  }

  /** Apply a pending proposal (KB-3, curator only). Writes the document,
   *  bumps its version, and appends the kb_versions history row atomically. */
  async kbApply(agent: AgentIdentity, proposalId: string): Promise<KbProposalView> {
    if (agent.agentId !== CURATOR_AGENT_ID) {
      throw new HubError("not_curator", `only the curator (${CURATOR_AGENT_ID}) may apply KB proposals`);
    }
    const proposal = await this.getKbProposal(proposalId);
    if (!proposal) throw new HubError("kb_proposal_not_found", `no such KB proposal: ${proposalId}`);
    if (proposal.status !== "pending") {
      throw new HubError("kb_proposal_not_pending", `KB proposal ${proposalId} is already ${proposal.status}`);
    }
    if (proposal.requiresOwnerApproval) {
      await this.expireApprovals();
      const approved = await this.ensureKbOwnerApproval(agent, proposal);
      if (!approved) {
        throw new HubError(
          "kb_owner_approval_required",
          `proposal ${proposalId} touches an owner-only namespace (${proposal.path}); ` +
            "an owner approval has been requested — apply again once the owner approves it",
        );
      }
    }
    const now = new Date();
    let resultingVersion = 0;
    const applied = await this.db.transaction(async (tx) => {
      const [doc] = await tx.select().from(s.kbDocuments).where(eq(s.kbDocuments.path, proposal.path));
      let docId: string;
      if (proposal.kind === "create") {
        if (doc) {
          throw new HubError(
            "kb_version_conflict",
            `${proposal.path} was created (version ${doc.version}) after this proposal was made; re-propose as an update`,
          );
        }
        docId = newId("kbd");
        resultingVersion = 1;
        await tx.insert(s.kbDocuments).values({
          id: docId,
          path: proposal.path,
          title: proposal.title,
          body: proposal.body,
          version: 1,
          trust: proposal.requiresOwnerApproval ? "owner" : "curated",
          // Trust fields (Phase 6, W-1): the document inherits exactly
          // what the proposal carried.
          sensitivityTier: kbProposalToView(proposal).sensitivity_tier,
          allowedAgents: proposal.allowedAgents,
          compartment: proposal.compartment,
          categories: proposal.categories,
          updatedByAgentId: proposal.agentId,
          createdAt: now,
          updatedAt: now,
        });
      } else {
        if (!doc) {
          throw new HubError("kb_version_conflict", `${proposal.path} no longer exists`);
        }
        if (doc.version !== proposal.baseVersion) {
          throw new HubError(
            "kb_version_conflict",
            `${proposal.path} is at version ${doc.version}, but this proposal is based on version ${proposal.baseVersion}; re-read the document and re-propose`,
          );
        }
        docId = doc.id;
        resultingVersion = doc.version + 1;
        await tx
          .update(s.kbDocuments)
          .set({
            title: proposal.title,
            body: proposal.body,
            version: resultingVersion,
            // Trust fields (Phase 6, W-1): an applied update re-states
            // the document's visibility from the proposal.
            sensitivityTier: kbProposalToView(proposal).sensitivity_tier,
            allowedAgents: proposal.allowedAgents,
            compartment: proposal.compartment,
            categories: proposal.categories,
            updatedByAgentId: proposal.agentId,
            updatedAt: now,
          })
          .where(eq(s.kbDocuments.id, docId));
      }
      await tx.insert(s.kbVersions).values({
        documentId: docId,
        version: resultingVersion,
        title: proposal.title,
        body: proposal.body,
        changedByAgentId: proposal.agentId,
        proposalId: proposal.id,
        createdAt: now,
      });
      const [updated] = await tx
        .update(s.kbProposals)
        .set({ status: "applied", decidedByAgentId: agent.agentId, decidedAt: now })
        .where(and(eq(s.kbProposals.id, proposal.id), eq(s.kbProposals.status, "pending")))
        .returning();
      if (!updated) {
        throw new HubError("kb_proposal_not_pending", `KB proposal ${proposalId} is no longer pending`);
      }
      return updated;
    });
    const view = kbProposalToView(applied, resultingVersion);
    this.fireKbWebhook("kb.applied", view);
    // Semantic index (Phase 10, W-9): re-embed the applied document in
    // the background. Never blocks or fails the apply — a down
    // embedding service leaves the doc keyword-searchable and the boot
    // backfill picks it up later.
    const [appliedDoc] = await this.db
      .select()
      .from(s.kbDocuments)
      .where(eq(s.kbDocuments.path, proposal.path));
    if (appliedDoc) void this.indexKbDocument(appliedDoc);
    return view;
  }

  /** Reject a pending proposal (KB-3, curator only). */
  async kbReject(agent: AgentIdentity, proposalId: string, note?: string): Promise<KbProposalView> {
    if (agent.agentId !== CURATOR_AGENT_ID) {
      throw new HubError("not_curator", `only the curator (${CURATOR_AGENT_ID}) may reject KB proposals`);
    }
    const proposal = await this.getKbProposal(proposalId);
    if (!proposal) throw new HubError("kb_proposal_not_found", `no such KB proposal: ${proposalId}`);
    if (proposal.status !== "pending") {
      throw new HubError("kb_proposal_not_pending", `KB proposal ${proposalId} is already ${proposal.status}`);
    }
    const [updated] = await this.db
      .update(s.kbProposals)
      .set({
        status: "rejected",
        decidedByAgentId: agent.agentId,
        decisionNote: note || null,
        decidedAt: new Date(),
      })
      .where(and(eq(s.kbProposals.id, proposalId), eq(s.kbProposals.status, "pending")))
      .returning();
    if (!updated) {
      throw new HubError("kb_proposal_not_pending", `KB proposal ${proposalId} is no longer pending`);
    }
    const view = kbProposalToView(updated);
    this.fireKbWebhook("kb.rejected", view);
    return view;
  }

  /** Pending KB proposals for the owner's status page. */
  async listPendingKbProposals(): Promise<KbProposalView[]> {
    const rows = await this.db
      .select()
      .from(s.kbProposals)
      .where(eq(s.kbProposals.status, "pending"))
      .orderBy(asc(s.kbProposals.createdAt));
    return rows.map((r) => kbProposalToView(r));
  }

  private fireKbWebhook(
    event: "kb.proposed" | "kb.applied" | "kb.rejected",
    proposal: KbProposalView,
  ): void {
    this.postWebhook({ event, proposal, at: new Date().toISOString() });
  }

  /** Fire-and-forget outbound webhook. Failures are logged, never fatal. */
  private fireWebhook(event: "task.created" | "task.completed", task: TaskView): void {
    this.postWebhook({ event, task, at: new Date().toISOString() });
  }

  private fireApprovalWebhook(event: "approval.requested" | "approval.answered", approval: ApprovalView): void {
    this.postWebhook({ event, approval, at: new Date().toISOString() });
  }

  private postWebhook(body: { event: string; [key: string]: unknown }): void {
    if (!this.cfg.webhookUrl) return;
    const url = this.cfg.webhookUrl;
    void (async () => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) this.log(`webhook ${body.event} to ${url} returned HTTP ${res.status}`);
      } catch (err) {
        this.log(`webhook ${body.event} to ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }
}
