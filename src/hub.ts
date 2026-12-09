import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import type { RelayConfig } from "./config.js";
import type { RelayDb } from "./db/index.js";
import * as s from "./db/schema.js";
import { newId, type AgentIdentity } from "./store.js";

export const PROTOCOL_VERSION = "0.3.0";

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

export type CheckInResult = {
  protocol_version: string;
  paused: false;
  tasks: { id: string; title: string; instructions: string }[];
  answers: AnswerView[];
  kb_changes: [];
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
      | "task_claimed_by_other",
    message: string,
  ) {
    super(message);
  }
}

type TaskRow = typeof s.tasks.$inferSelect;
type ApprovalRow = typeof s.approvals.$inferSelect;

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
    return {
      protocol_version: PROTOCOL_VERSION,
      paused: false,
      tasks: visible.map((t) => ({ id: t.id, title: t.title, instructions: t.instructions })),
      answers,
      kb_changes: [],
      next_kb_cursor: args.kb_cursor ?? "0",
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
