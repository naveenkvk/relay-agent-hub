import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { RelayConfig } from "./config.js";
import type { RelayDb } from "./db/index.js";
import * as s from "./db/schema.js";
import { newId, type AgentIdentity } from "./store.js";

export const PROTOCOL_VERSION = "0.4.0";

/** KB paths are namespace/name: lowercase segments, at least one slash. */
const KB_PATH_RE = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-_.]*)+$/;

export type TaskStatus = "open" | "claimed" | "done";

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
  updated_by_agent_id: string;
  created_at: string;
  updated_at: string;
}

export type KbDocSummary = {
  path: string;
  title: string;
  version: number;
  trust: string;
  updated_by_agent_id: string;
  updated_at: string;
}

export type KbSearchHit = {
  path: string;
  title: string;
  snippet: string;
  version: number;
  rank: number;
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

export type CheckInResult = {
  protocol_version: string;
  paused: false;
  tasks: { id: string; title: string; instructions: string }[];
  answers: AnswerView[];
  kb_changes: KbChangeView[];
  next_kb_cursor: string;
  next_check_in_by: string;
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
      | "kb_not_found"
      | "kb_already_exists"
      | "kb_invalid_request"
      | "kb_proposal_not_found"
      | "kb_proposal_not_pending"
      | "kb_version_conflict"
      | "kb_owner_approval_required"
      | "not_curator",
    message: string,
  ) {
    super(message);
  }
}

type TaskRow = typeof s.tasks.$inferSelect;
type ApprovalRow = typeof s.approvals.$inferSelect;
type KbDocRow = typeof s.kbDocuments.$inferSelect;
type KbProposalRow = typeof s.kbProposals.$inferSelect;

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
    created_at: row.createdAt.toISOString(),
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
    private hooks: { onApprovalRequested?: (approval: ApprovalView) => void } = {},
  ) {}

  private get approvalExpiryMs(): number {
    return this.cfg.approvalExpiryMs ?? 24 * 3_600_000;
  }

  private async releaseExpiredLeases(): Promise<void> {
    await this.db
      .update(s.tasks)
      .set({ status: "open", leaseOwnerAgentId: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(eq(s.tasks.status, "claimed"), lt(s.tasks.leaseExpiresAt, new Date())));
  }

  private async getTask(taskId: string): Promise<TaskRow | undefined> {
    const [row] = await this.db.select().from(s.tasks).where(eq(s.tasks.id, taskId));
    return row;
  }

  async checkIn(
    agent: AgentIdentity,
    args: { status?: string; usage?: unknown; kb_cursor?: string },
  ): Promise<CheckInResult> {
    await this.releaseExpiredLeases();
    const at = new Date();
    await this.db
      .insert(s.agents)
      .values({ id: agent.agentId, label: agent.agentLabel })
      .onConflictDoUpdate({ target: s.agents.id, set: { label: agent.agentLabel } });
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
    const visible = [
      ...mine,
      ...open.filter((t) => t.assigneeAgentId === null || t.assigneeAgentId === agent.agentId),
    ];
    const answers = await this.collectAnswers(agent);
    const kb = await this.kbChangesSince(args.kb_cursor);
    return {
      protocol_version: PROTOCOL_VERSION,
      paused: false,
      tasks: visible.map((t) => ({ id: t.id, title: t.title, instructions: t.instructions })),
      answers,
      kb_changes: kb.changes,
      next_kb_cursor: kb.nextCursor,
      next_check_in_by: new Date(Date.now() + this.cfg.leaseMs).toISOString(),
    };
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

  async createTask(
    agent: AgentIdentity,
    args: { title: string; instructions: string; assigneeAgentId?: string },
  ): Promise<TaskView> {
    const now = new Date();
    const row: TaskRow = {
      id: newId("tsk"),
      title: args.title,
      instructions: args.instructions,
      status: "open",
      createdByAgentId: agent.agentId,
      assigneeAgentId: args.assigneeAgentId ?? null,
      leaseOwnerAgentId: null,
      leaseExpiresAt: null,
      resultSummary: null,
      resultByAgentId: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await this.db.insert(s.tasks).values(row);
    const view = toView(row);
    this.fireWebhook("task.created", view);
    return view;
  }

  async claimTask(agent: AgentIdentity, taskId: string): Promise<TaskView> {
    await this.releaseExpiredLeases();
    const task = await this.getTask(taskId);
    if (!task) throw new HubError("task_not_found", `no such task: ${taskId}`);
    if (task.status === "done") throw new HubError("task_done", `task ${taskId} is already done`);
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
      return toView({ ...task, leaseExpiresAt });
    }
    if (task.assigneeAgentId !== null && task.assigneeAgentId !== agent.agentId) {
      throw new HubError("task_assigned_to_other", `task ${taskId} is assigned to ${task.assigneeAgentId}`);
    }
    const updated = await this.db
      .update(s.tasks)
      .set({ status: "claimed", leaseOwnerAgentId: agent.agentId, leaseExpiresAt, updatedAt: new Date() })
      .where(and(eq(s.tasks.id, taskId), eq(s.tasks.status, "open")))
      .returning();
    if (updated.length === 0) {
      throw new HubError("task_claimed_by_other", `task ${taskId} was just claimed by another agent`);
    }
    return toView(updated[0]);
  }

  async postResult(
    agent: AgentIdentity,
    taskId: string,
    summary: string,
  ): Promise<{ ok: true; recorded_at: string }> {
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
    return { ok: true, recorded_at: now.toISOString() };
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
    },
  ): Promise<ApprovalView> {
    await this.expireApprovals();
    const now = new Date();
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
      status: "pending",
      decision: null,
      note: null,
      createdAt: now,
      decidedAt: null,
      expiresAt: new Date(now.getTime() + this.approvalExpiryMs),
      deliveredAt: null,
    };
    await this.db.insert(s.approvals).values(row);
    const view = approvalToView(row);
    this.fireApprovalWebhook("approval.requested", view);
    this.hooks.onApprovalRequested?.(view);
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
    await this.expireApprovals();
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
   * The change feed behind check_in (KB-6). The cursor is the kb_versions
   * serial sequence as a string. A caller with no cursor (or the legacy "0")
   * establishes its baseline: no backlog, just the current sequence to diff
   * against next time.
   */
  private async kbChangesSince(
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
    const rows = await this.db
      .select({
        path: s.kbDocuments.path,
        version: s.kbVersions.version,
        createdAt: s.kbVersions.createdAt,
        changedByAgentId: s.kbVersions.changedByAgentId,
      })
      .from(s.kbVersions)
      .innerJoin(s.kbDocuments, eq(s.kbVersions.documentId, s.kbDocuments.id))
      .where(gt(s.kbVersions.id, parsed))
      .orderBy(asc(s.kbVersions.id));
    return {
      changes: rows.map((r) => ({
        path: r.path,
        version: r.version,
        updated_at: r.createdAt.toISOString(),
        changed_by_agent_id: r.changedByAgentId,
      })),
      nextCursor: String(Math.max(maxSeq, parsed)),
    };
  }

  /** Read one document by exact path, or list documents (optionally by prefix). */
  async kbRead(args: { path?: string }): Promise<{ document: KbDocView | null; documents: KbDocSummary[] }> {
    const path = args.path?.trim() || undefined;
    if (path) {
      const doc = await this.getKbDocByPath(path);
      if (doc) return { document: kbDocToView(doc), documents: [] };
      const listed = await this.listKbDocs(path);
      if (listed.length === 0) {
        throw new HubError("kb_not_found", `no KB document at or under path: ${path}`);
      }
      return { document: null, documents: listed };
    }
    return { document: null, documents: await this.listKbDocs() };
  }

  private async listKbDocs(prefix?: string): Promise<KbDocSummary[]> {
    const rows = await this.db.select().from(s.kbDocuments).orderBy(asc(s.kbDocuments.path));
    return rows.filter((r) => !prefix || r.path.startsWith(prefix)).map(kbDocToSummary);
  }

  /** Full-text search over title + body (KB-5, P0). Title terms weigh more
   *  than body terms (the trigger stores title at weight A, body at B). */
  async kbSearch(args: { query: string; limit?: number }): Promise<KbSearchHit[]> {
    const query = args.query.trim();
    if (!query) throw new HubError("kb_invalid_request", "a search query is required");
    const limit = Math.min(Math.max(args.limit ?? 10, 1), 50);
    const result = await this.db.execute(sql`
      SELECT path, title, version,
        ts_headline('english', body, websearch_to_tsquery('english', ${query}),
          'StartSel=<b>, StopSel=</b>, MaxFragments=2, MaxWords=24, MinWords=8') AS snippet,
        ts_rank(search_vector, websearch_to_tsquery('english', ${query})) AS rank
      FROM kb_documents
      WHERE search_vector @@ websearch_to_tsquery('english', ${query})
      ORDER BY rank DESC, path ASC
      LIMIT ${limit}
    `);
    const rows = result.rows as {
      path: string;
      title: string;
      version: number;
      snippet: string;
      rank: number | string;
    }[];
    return rows.map((r) => ({
      path: r.path,
      title: r.title,
      snippet: r.snippet,
      version: r.version,
      rank: Number(r.rank),
    }));
  }

  /** Propose a create or update (KB-2). Nothing lands in the KB until the
   *  curator applies the proposal. */
  async kbPropose(
    agent: AgentIdentity,
    args: { kind: KbProposalKind; path: string; title: string; body: string; baseVersion?: number },
  ): Promise<KbProposalView> {
    const path = args.path.trim();
    if (!KB_PATH_RE.test(path)) {
      throw new HubError(
        "kb_invalid_request",
        `invalid KB path "${args.path}": expected namespace/name, e.g. topics/cooking`,
      );
    }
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
