import { and, asc, eq, lt } from "drizzle-orm";
import type { RelayConfig } from "./config.js";
import type { RelayDb } from "./db/index.js";
import * as s from "./db/schema.js";
import { newId, type AgentIdentity } from "./store.js";

export const PROTOCOL_VERSION = "0.2.0";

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

export type CheckInResult = {
  protocol_version: string;
  paused: false;
  tasks: { id: string; title: string; instructions: string }[];
  answers: [];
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
  ) {}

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
    return {
      protocol_version: PROTOCOL_VERSION,
      paused: false,
      tasks: visible.map((t) => ({ id: t.id, title: t.title, instructions: t.instructions })),
      answers: [],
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

  /** Fire-and-forget outbound webhook. Failures are logged, never fatal. */
  private fireWebhook(event: "task.created" | "task.completed", task: TaskView): void {
    if (!this.cfg.webhookUrl) return;
    const url = this.cfg.webhookUrl;
    void (async () => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event, task, at: new Date().toISOString() }),
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) this.log(`webhook ${event} to ${url} returned HTTP ${res.status}`);
      } catch (err) {
        this.log(`webhook ${event} to ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }
}
