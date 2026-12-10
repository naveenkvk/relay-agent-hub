import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RelayConfig } from "./config.js";
import { Hub, HubError } from "./hub.js";
import type { AgentIdentity } from "./store.js";

/**
 * REST API for Hermes (PRD Phase 1; Phase 2 adds /api/ask; Phase 3 adds the
 * /api/kb* knowledge-base routes; Phase 4 adds read-only /api/boss). Bearer
 * auth with the single HERMES_TOKEN; every request acts as the fixed agent
 * identity "hermes". Semantics mirror the MCP tools exactly because both
 * call the same Hub.
 *
 * Deployment note: these routes are tailnet-only. deploy/funnel.sh does NOT
 * mount /api, so the public Funnel surface stays MCP + OAuth + discovery.
 */

const HERMES: AgentIdentity = { agentId: "hermes", agentLabel: "Hermes" };

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const HTTP_STATUS: Record<HubError["code"], number> = {
  task_not_found: 404,
  task_done: 409,
  task_not_claimed: 409,
  task_not_held: 403,
  task_assigned_to_other: 403,
  task_claimed_by_other: 409,
  task_parent_not_found: 400,
  hop_limit_exceeded: 409,
  plan_gate_required: 403,
  boss_held: 409,
  kb_not_found: 404,
  kb_already_exists: 409,
  kb_invalid_request: 400,
  kb_proposal_not_found: 404,
  kb_proposal_not_pending: 409,
  kb_version_conflict: 409,
  kb_owner_approval_required: 403,
  not_curator: 403,
  task_not_done: 409,
  agent_capped: 429,
  approval_rule_invalid: 400,
  trust_invalid: 400,
  agent_paused: 423,
  secret_detected: 400,
  task_pending_approval: 409,
  review_invalid: 400,
  wake_invalid: 400,
  w4_invalid: 400,
  duplicate_task: 409,
  task_invalid_request: 400,
  capability_invalid: 400,
  no_capable_agent: 409,
  capability_mismatch: 409,
};

function sendHubError(reply: FastifyReply, err: unknown) {
  if (err instanceof HubError) {
    return reply.status(HTTP_STATUS[err.code]).send({ error: err.code, message: err.message, ...(err.detail ?? {}) });
  }
  return reply.status(500).send({ error: "internal_error", message: err instanceof Error ? err.message : String(err) });
}

export function registerApi(app: FastifyInstance, cfg: RelayConfig, hub: Hub) {
  async function requireHermes(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!cfg.hermesToken) {
      await reply.status(503).send({ error: "rest_api_disabled", message: "HERMES_TOKEN is not configured" });
      return false;
    }
    const header = req.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token || !safeEqual(token, cfg.hermesToken)) {
      await reply.status(401).send({ error: "unauthorized" });
      return false;
    }
    return true;
  }

  app.post("/api/check-in", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const b = (req.body ?? {}) as {
      status?: string;
      usage?: unknown;
      kb_cursor?: string;
      setup?: { protocol_version?: unknown; permissions_accepted?: unknown; permissions_declined?: unknown };
      wake?: { webhook_url?: unknown; secret?: unknown };
      capabilities?: unknown;
    };
    try {
      return reply.send(await hub.checkIn(HERMES, b));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.get("/api/tasks", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    return reply.send({ tasks: await hub.listTasksFor(HERMES) });
  });

  // Delegation feedback (Phase 8, W-5.1): status reads for tasks Hermes
  // created or is assigned to; same visibility rule as the MCP tools.
  app.get("/api/tasks/delegated", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const q = req.query as { status?: string; limit?: string };
    try {
      const tasks = await hub.listDelegatedTasks(HERMES, {
        status: q.status,
        limit: q.limit ? Number(q.limit) : undefined,
      });
      return reply.send({ tasks });
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.get("/api/tasks/:id", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const { id } = req.params as { id: string };
    try {
      return reply.send(await hub.getTaskFor(HERMES, id));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.post("/api/tasks", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const b = (req.body ?? {}) as {
      title?: string;
      instructions?: string;
      assignee_agent_id?: string;
      parent_task_id?: string;
      goal_id?: string;
      plan_approval_id?: string;
      kb_refs?: string[];
      force?: boolean;
      required_capability?: string;
    };
    if (!b.title || !b.instructions) {
      return reply.status(400).send({ error: "invalid_request", message: "title and instructions are required" });
    }
    try {
      const task = await hub.createTask(HERMES, {
        title: b.title,
        instructions: b.instructions,
        assigneeAgentId: b.assignee_agent_id,
        parentTaskId: b.parent_task_id,
        goalId: b.goal_id,
        planApprovalId: b.plan_approval_id,
        kbRefs: b.kb_refs,
        force: b.force,
        requiredCapability: b.required_capability,
      });
      return reply.status(201).send(task);
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  // Boss lease status (Phase 4): read-only over REST — no REST claim; the
  // lease is claimed over MCP, where every boss-capable agent lives.
  app.get("/api/boss", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    return reply.send(await hub.bossStatus(HERMES));
  });

  app.post("/api/ask", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const b = (req.body ?? {}) as {
      kind?: string;
      prompt?: string;
      context?: string;
      options?: string[];
      default_option?: string;
      task_id?: string;
      action_payload?: string;
      category?: string;
    };
    if ((b.kind !== "question" && b.kind !== "approval") || !b.prompt) {
      return reply
        .status(400)
        .send({ error: "invalid_request", message: "kind ('question' | 'approval') and prompt are required" });
    }
    try {
      const approval = await hub.askOwner(HERMES, {
        kind: b.kind,
        prompt: b.prompt,
        context: b.context,
        options: b.options,
        defaultOption: b.default_option,
        taskId: b.task_id,
        actionPayload: b.action_payload,
        category: b.category,
      });
      return reply.status(201).send(approval);
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.post("/api/tasks/:id/claim", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const { id } = req.params as { id: string };
    try {
      return reply.send(await hub.claimTask(HERMES, id));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  // Replay (Phase 5): clone a finished task as a new open task.
  app.post("/api/tasks/:id/replay", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { assignee_agent_id?: string };
    try {
      return reply.status(201).send(await hub.replayTask(HERMES, id, { assigneeAgentId: b.assignee_agent_id }));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  // Track-record stats for routing (Phase 5, wishlist #1).
  app.get("/api/agents", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    return reply.send({ agents: await hub.listAgentsWithStats() });
  });

  // Budget caps (Phase 5): read-only over REST; the owner sets caps on /owner/.
  app.get("/api/budget", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const state = await hub.budgetState(HERMES.agentId);
    return reply.send({ agent_id: HERMES.agentId, budget: state, caps: await hub.listAgentCaps() });
  });

  app.post("/api/tasks/:id/result", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { summary?: string };
    if (!b.summary) {
      return reply.status(400).send({ error: "invalid_request", message: "summary is required" });
    }
    try {
      return reply.send(await hub.postResult(HERMES, id, b.summary));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  // --- Knowledge base (Phase 3) ---
  // Hermes is the curator, so the REST surface includes apply/reject; the
  // MCP tools enforce the same curator rule by grant identity.

  app.get("/api/kb", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const q = req.query as { path?: string };
    try {
      return reply.send(await hub.kbRead(HERMES, { path: q.path }));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.get("/api/kb/search", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const q = req.query as { q?: string; limit?: string };
    if (!q.q) {
      return reply.status(400).send({ error: "invalid_request", message: "q is required" });
    }
    const limit = q.limit ? Number(q.limit) : undefined;
    try {
      return reply.send({ results: await hub.kbSearch(HERMES, { query: q.q, limit }) });
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  // KB hygiene report (Phase 5): stale + conflicting, read-only.
  app.get("/api/kb/hygiene", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const q = req.query as { stale_days?: string };
    const staleDays = q.stale_days ? Number(q.stale_days) : undefined;
    return reply.send(await hub.kbHygiene({ staleDays }));
  });

  app.post("/api/kb/propose", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const b = (req.body ?? {}) as {
      kind?: string;
      path?: string;
      title?: string;
      body?: string;
      base_version?: number;
      sensitivity_tier?: number;
      allowed_agents?: string[];
      compartment?: string;
      categories?: string[];
    };
    if ((b.kind !== "create" && b.kind !== "update") || !b.path || !b.title || !b.body) {
      return reply.status(400).send({
        error: "invalid_request",
        message: "kind ('create' | 'update'), path, title and body are required",
      });
    }
    try {
      const proposal = await hub.kbPropose(HERMES, {
        kind: b.kind,
        path: b.path,
        title: b.title,
        body: b.body,
        baseVersion: b.base_version,
        sensitivityTier: b.sensitivity_tier,
        allowedAgents: b.allowed_agents,
        compartment: b.compartment,
        categories: b.categories,
      });
      return reply.status(201).send(proposal);
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.post("/api/kb/proposals/:id/apply", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const { id } = req.params as { id: string };
    try {
      return reply.send(await hub.kbApply(HERMES, id));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });

  app.post("/api/kb/proposals/:id/reject", async (req, reply) => {
    if (!(await requireHermes(req, reply))) return reply;
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { note?: string };
    try {
      return reply.send(await hub.kbReject(HERMES, id, b.note));
    } catch (err) {
      return sendHubError(reply, err);
    }
  });
}
