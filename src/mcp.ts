import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Hub, HubError, PROTOCOL_VERSION } from "./hub.js";
import type { AgentIdentity } from "./store.js";

export { PROTOCOL_VERSION };

function agentFrom(extra: unknown): AgentIdentity {
  const info = (extra as { authInfo?: { extra?: Partial<AgentIdentity> } } | undefined)?.authInfo;
  return {
    agentId: info?.extra?.agentId ?? "unknown",
    agentLabel: info?.extra?.agentLabel ?? "unknown",
  };
}

function toolError(err: unknown) {
  const code = err instanceof HubError ? err.code : "internal_error";
  const message = err instanceof Error ? err.message : String(err);
  const detail = err instanceof HubError ? err.detail : undefined;
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: code, message, ...(detail ?? {}) }) }],
    isError: true,
  };
}

const taskViewSchema = {
  id: z.string(),
  title: z.string(),
  instructions: z.string(),
  status: z.string(),
  created_by_agent_id: z.string(),
  assignee_agent_id: z.string().nullable(),
  lease_owner_agent_id: z.string().nullable(),
  lease_expires_at: z.string().nullable(),
  result_summary: z.string().nullable(),
  result_by_agent_id: z.string().nullable(),
  parent_task_id: z.string().nullable(),
  goal_id: z.string().nullable(),
  hop_count: z.number(),
  replay_of: z.string().nullable(),
  replayed_as: z.string().nullable(),
  kb_refs: z.array(z.string()).nullable(),
  review_of: z.string().nullable(),
  handoff_approval_id: z.string().nullable(),
  created_at: z.string(),
  claimed_at: z.string().nullable(),
  completed_at: z.string().nullable(),
};

const taskStatusViewSchema = {
  ...taskViewSchema,
  kb_refs_withheld: z.array(z.string()),
};

const capabilitySchema = z.object({
  name: z.string(),
  detail: z.string().optional(),
});

const bossStatusSchema = {
  holder_agent_id: z.string().nullable(),
  lease_expires_at: z.string().nullable(),
  goal_brief: z.string().nullable(),
  you_are_boss: z.boolean(),
};

const bossClaimSchema = {
  holder_agent_id: z.string(),
  lease_expires_at: z.string(),
  goal_brief: z.string().nullable(),
  failover: z.boolean(),
  previous_holder_agent_id: z.string().nullable(),
  previous_goal_brief: z.string().nullable(),
};

const approvalViewSchema = {
  id: z.string(),
  agent_id: z.string(),
  agent_label: z.string(),
  task_id: z.string().nullable(),
  kind: z.string(),
  prompt: z.string(),
  context: z.string().nullable(),
  options: z.array(z.string()).nullable(),
  default_option: z.string().nullable(),
  action_payload: z.string().nullable(),
  action_hash: z.string().nullable(),
  category: z.string().nullable(),
  auto_approved: z.boolean(),
  approval_rule_id: z.number().nullable(),
  status: z.string(),
  decision: z.string().nullable(),
  note: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  expires_at: z.string(),
};

const kbDocViewSchema = {
  id: z.string(),
  path: z.string(),
  title: z.string(),
  body: z.string(),
  version: z.number(),
  trust: z.string(),
  sensitivity_tier: z.number(),
  allowed_agents: z.array(z.string()),
  compartment: z.string(),
  categories: z.array(z.string()),
  updated_by_agent_id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
};

const kbDocSummarySchema = {
  path: z.string(),
  title: z.string(),
  version: z.number(),
  trust: z.string(),
  sensitivity_tier: z.number(),
  allowed_agents: z.array(z.string()),
  compartment: z.string(),
  categories: z.array(z.string()),
  updated_by_agent_id: z.string(),
  updated_at: z.string(),
};

const kbProposalViewSchema = {
  id: z.string(),
  agent_id: z.string(),
  kind: z.string(),
  path: z.string(),
  title: z.string(),
  body: z.string(),
  base_version: z.number().nullable(),
  sensitivity_tier: z.number(),
  allowed_agents: z.array(z.string()),
  compartment: z.string(),
  categories: z.array(z.string()),
  status: z.string(),
  decided_by_agent_id: z.string().nullable(),
  decision_note: z.string().nullable(),
  requires_owner_approval: z.boolean(),
  approval_id: z.string().nullable(),
  resulting_version: z.number().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
};

export function buildMcpServer(hub: Hub): McpServer {
  const server = new McpServer({ name: "relay", version: PROTOCOL_VERSION });

  /**
   * Phase 9 tool-permission gate (W-6.3): wrap registerTool so every
   * call first checks the caller's registry allow-list (and retired
   * status) before the handler runs. check_in always passes the gate
   * so a restricted agent can learn its restrictions.
   */
  const registerToolRaw = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: never, handler: never) =>
    registerToolRaw(name, config, (async (args: unknown, extra: unknown) => {
      try {
        await hub.assertToolAllowed(agentFrom(extra).agentId, name);
      } catch (err) {
        return toolError(err);
      }
      return (handler as (a: unknown, e: unknown) => unknown)(args, extra);
    }) as never)) as typeof server.registerTool;

  server.registerTool(
    "check_in",
    {
      title: "Check in with Relay",
      description:
        "Report your status to Relay and receive your assigned tasks, answered questions, delegated_results (results of tasks you created for others, delivered once, W-5.2), knowledge changes since your cursor, and Relay's protocol version. Include setup {protocol_version, permissions_accepted, permissions_declined} on every check-in (W-4.5), capabilities [{name, detail?}] declaring your real external capabilities (W-5.6; full snapshot when present), usage {remaining_pct, resets_at, units} when you know it, and wake {webhook_url, secret} once to register for signed wake events (W-4.2). If the reply has paused: true with a pause object, the owner has paused you: stop and take no new work.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        status: z.string().optional().describe("working | idle | blocked"),
        usage: z
          .object({
            remaining_pct: z.number().optional(),
            resets_at: z.string().optional(),
            units: z.number().optional().describe("Usage units consumed since your last check-in, counted against a daily usage cap when the owner set one."),
          })
          .optional(),
        kb_cursor: z.string().optional(),
        setup: z
          .object({
            protocol_version: z.string().describe("The setup-message protocol version you have adopted, e.g. 0.10.0."),
            permissions_accepted: z.array(z.string()).optional(),
            permissions_declined: z.array(z.string()).optional(),
          })
          .optional()
          .describe("Setup acknowledgement (W-4.5): report on every check-in."),
        wake: z
          .object({
            webhook_url: z.string().describe("Your https webhook URL for wake events (http only for localhost/tailnet)."),
            secret: z.string().describe("A long random secret you generate and keep; Relay signs wake events with it. Never share it elsewhere."),
          })
          .optional()
          .describe("Wake subscription (W-4.2): register once; Relay POSTs a signed wake event when work arrives."),
        capabilities: z
          .array(
            z.object({
              name: z.string().describe("Snake_case capability tag, e.g. gmail, local_exec, browser, phone_calls."),
              detail: z.string().optional().describe("Optional one-line description (max 200 chars)."),
            }),
          )
          .max(32)
          .optional()
          .describe("Capability declaration (W-5.6): your real external capabilities. Present = replaces the stored list; absent = unchanged."),
      },
      outputSchema: {
        protocol_version: z.string(),
        paused: z.boolean(),
        tasks: z.array(
          z.object({ id: z.string(), title: z.string(), instructions: z.string() }),
        ),
        answers: z.array(
          z.object({
            approval_id: z.string(),
            decision: z.string(),
            note: z.string().optional(),
            action_payload: z.string().optional(),
          }),
        ),
        delegated_results: z.array(
          z.object({
            task_id: z.string(),
            title: z.string(),
            status: z.string(),
            assignee_agent_id: z.string().nullable(),
            result_summary: z.string().nullable(),
            result_by_agent_id: z.string().nullable(),
            goal_id: z.string().nullable(),
            parent_task_id: z.string().nullable(),
            review_of: z.string().nullable(),
            created_at: z.string(),
            completed_at: z.string().nullable(),
          }),
        ),
        kb_changes: z.array(
          z.object({
            path: z.string(),
            version: z.number(),
            updated_at: z.string(),
            changed_by_agent_id: z.string(),
          }),
        ),
        next_kb_cursor: z.string(),
        next_check_in_by: z.string(),
        boss: z.object({
          holder_agent_id: z.string().nullable(),
          expires_at: z.string().nullable(),
          you_are_boss: z.boolean(),
        }),
        agents: z
          .array(
            z.object({
              agent_id: z.string(),
              label: z.string(),
              last_check_in_at: z.string().nullable(),
              wake_mode: z.string(),
              expected_cadence_minutes: z.number().nullable(),
              stale: z.boolean(),
              paused: z.boolean(),
              pause_violation_at: z.string().nullable(),
              wake_registered: z.boolean(),
              setup_protocol_version: z.string().nullable(),
              setup_stale: z.boolean(),
              setup_permissions: z
                .object({ accepted: z.array(z.string()), declined: z.array(z.string()) })
                .nullable(),
              usage_remaining_pct: z.number().nullable(),
              usage_resets_at: z.string().nullable(),
              capabilities: z.array(capabilitySchema),
              capabilities_updated_at: z.string().nullable(),
            }),
          )
          .optional(),
        pause: z
          .object({
            owner_paused: z.boolean(),
            pause_all: z.boolean(),
            paused_at: z.string().nullable(),
          })
          .optional()
          .describe("Present when the owner has paused you (W-4.1): stop, take no new work."),
        budget: z
          .object({
            agent_id: z.string(),
            daily_task_cap: z.number().nullable(),
            daily_usage_cap: z.number().nullable(),
            tasks_completed_today: z.number(),
            usage_units_today: z.number(),
            capped: z.boolean(),
            resets_at: z.string(),
          })
          .optional(),
      },
    },
    async (args, extra) => {
      try {
        const out = await hub.checkIn(agentFrom(extra), args);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "boss_status",
    {
      title: "Read the boss lease",
      description:
        "Who currently holds the boss lease, when it expires, and the stored goal brief (the failover context the last boss left). Read-only; check_in also carries the holder and whether it's you.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
      outputSchema: bossStatusSchema,
    },
    async (_args, extra) => {
      try {
        const out = await hub.bossStatus(agentFrom(extra));
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "boss_claim",
    {
      title: "Claim or renew the boss lease",
      description:
        "Take or renew the boss lease (default 10 minutes). Succeeds when the lease is free, expired, or already yours; fails with boss_held while another agent's lease is live. Pass goal_brief to store what you are working toward — on a takeover, the response returns the previous holder's brief so you can pick up their goal.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        goal_brief: z
          .string()
          .optional()
          .describe("Short statement of the current goal, stored for a failover boss. Omit to keep the stored brief."),
      },
      outputSchema: bossClaimSchema,
    },
    async (args, extra) => {
      try {
        const out = await hub.bossClaim(agentFrom(extra), { goalBrief: args.goal_brief });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_task",
    {
      title: "Create a task in Relay",
      description:
        "Create a task for yourself or another agent. Optionally name the assignee; unassigned tasks are visible to every agent until one claims them. Delegation: pass parent_task_id to make this a subtask (Relay computes its hop_count; creation fails past the hop limit) and goal_id to group it under a goal — once a goal has several open tasks, further creation needs an owner-approved plan (plan_approval_id). Need-to-know context (W-1.6): pass kb_refs with KB document paths and Relay embeds the ones the claimer may see into their claim, naming the rest as withheld. Duplicate guard (W-5.4): creation is refused with duplicate_task when an open/claimed/pending task for the same assignee has the same title (case/whitespace-insensitive) or identical instructions — pass force: true to create anyway. Capability routing (W-5.6): pass required_capability (a snake_case tag) without an assignee and Relay assigns the best-track-record non-paused agent declaring it (never you); with an assignee, Relay verifies it declares the capability (capability_mismatch; force does not bypass that).",
      annotations: { readOnlyHint: false },
      inputSchema: {
        title: z.string(),
        instructions: z.string().describe("What to do, in enough detail for another agent to act on it."),
        assignee_agent_id: z.string().optional().describe("Agent id the task is reserved for, e.g. hermes."),
        parent_task_id: z.string().optional().describe("The task this one is delegated from, if any."),
        goal_id: z.string().optional().describe("The goal this task belongs to, if any."),
        plan_approval_id: z
          .string()
          .optional()
          .describe("An owner-approved plan approval (from ask_owner) naming this task's goal_id; required once the goal hits the plan gate."),
        kb_refs: z
          .array(z.string())
          .optional()
          .describe("KB document paths to attach as need-to-know context (W-1.6). At claim time Relay embeds the bodies of the refs the claimer may see and names the rest in kb_refs_withheld."),
        force: z
          .boolean()
          .optional()
          .describe("Override the duplicate guard (W-5.4) and create even if a matching open task exists. Does not bypass capability checks."),
        required_capability: z
          .string()
          .optional()
          .describe("Capability tag the assignee must declare (W-5.6), e.g. gmail. Without assignee_agent_id, Relay routes to the best eligible agent declaring it."),
      },
      outputSchema: taskViewSchema,
    },
    async (args, extra) => {
      try {
        const task = await hub.createTask(agentFrom(extra), {
          title: args.title,
          instructions: args.instructions,
          assigneeAgentId: args.assignee_agent_id,
          parentTaskId: args.parent_task_id,
          goalId: args.goal_id,
          planApprovalId: args.plan_approval_id,
          kbRefs: args.kb_refs,
          force: args.force,
          requiredCapability: args.required_capability,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(task) }],
          structuredContent: task,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_task",
    {
      title: "Read a task's status",
      description:
        "Read one task you created or that is assigned to you: status, assignee, creator, goal/parent/review linkage, created/claimed/completed timestamps, and the result summary when done (W-5.1). kb_refs lists the attached paths you may see; kb_refs_withheld names the rest (paths only, never bodies). A task you neither created nor are assigned to reads as task_not_found.",
      annotations: { readOnlyHint: true },
      inputSchema: { task_id: z.string() },
      outputSchema: taskStatusViewSchema,
    },
    async (args, extra) => {
      try {
        const task = await hub.getTaskFor(agentFrom(extra), args.task_id);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(task) }],
          structuredContent: task,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_delegated_tasks",
    {
      title: "List tasks you delegated",
      description:
        "Tasks you created for other agents (assigned to someone else, or unassigned), newest first (W-5.1). Optionally filter by status (open, claimed, done, pending_approval, cancelled). Default limit 20, max 100.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        status: z.string().optional().describe("open | claimed | done | pending_approval | cancelled"),
        limit: z.number().int().min(1).max(100).optional().describe("Max tasks (default 20)."),
      },
      outputSchema: {
        tasks: z.array(z.object(taskStatusViewSchema)),
      },
    },
    async (args, extra) => {
      try {
        const tasks = await hub.listDelegatedTasks(agentFrom(extra), { status: args.status, limit: args.limit });
        const out = { tasks };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "claim_task",
    {
      title: "Claim a Relay task",
      description:
        "Claim an open task and take its lease (default 30 minutes). Only the lease holder can post the result; an expired lease returns the task to open. If the task carries kb_refs (W-1.6), the claim also returns kb_context — the attached documents you may see, bodies embedded — and kb_refs_withheld, the attached paths you may not see (named only, never embedded).",
      annotations: { readOnlyHint: false },
      inputSchema: { task_id: z.string() },
      outputSchema: {
        ...taskViewSchema,
        kb_context: z.array(
          z.object({ path: z.string(), title: z.string(), body: z.string(), version: z.number() }),
        ),
        kb_refs_withheld: z.array(z.string()),
      },
    },
    async (args, extra) => {
      try {
        const task = await hub.claimTask(agentFrom(extra), args.task_id);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(task) }],
          structuredContent: task,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "post_result",
    {
      title: "Post a task result to Relay",
      description:
        "Complete a task you currently hold the lease on by posting its result summary back to Relay. Claim the task first if you have not.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        task_id: z.string(),
        summary: z.string().describe("One or two sentences: what was done and the outcome."),
      },
      outputSchema: { ok: z.boolean(), recorded_at: z.string() },
    },
    async (args, extra) => {
      try {
        const out = await hub.postResult(agentFrom(extra), args.task_id, args.summary);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "ask_owner",
    {
      title: "Ask the owner a question or request approval",
      description:
        "Raise a question or an approval request in the owner's queue. The answer arrives in your next check_in's answers. For kind=approval, pass action_payload with the exact action you want to run: the approval binds to its hash, the approved payload is returned to you verbatim, and any change to the payload needs a new approval.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        kind: z.enum(["question", "approval"]).describe("question: you need information or a choice. approval: you need permission to execute an action."),
        prompt: z.string().describe("The question, or what you want approval to do."),
        context: z.string().optional().describe("Background the owner needs to decide."),
        options: z.array(z.string()).optional().describe("For questions: the choices to offer the owner."),
        default_option: z.string().optional().describe("The option to use if the owner does not answer before expiry."),
        task_id: z.string().optional().describe("The task this belongs to, if any."),
        action_payload: z
          .string()
          .optional()
          .describe("For approvals: the exact payload to execute if approved (the message to send, the command to run)."),
        category: z
          .string()
          .optional()
          .describe("For approvals: a low-risk category label. If the owner set an approval rule for your agent + this exact category, the approval is auto-approved (still hash-bound) and returned in your next check_in."),
      },
      outputSchema: approvalViewSchema,
    },
    async (args, extra) => {
      try {
        const approval = await hub.askOwner(agentFrom(extra), {
          kind: args.kind,
          prompt: args.prompt,
          context: args.context,
          options: args.options,
          defaultOption: args.default_option,
          taskId: args.task_id,
          actionPayload: args.action_payload,
          category: args.category,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(approval) }],
          structuredContent: approval,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "kb_read",
    {
      title: "Read a knowledge-base document or list documents",
      description:
        "Read the shared knowledge base. With a path that matches a document exactly, returns the full document (title, body, version). With a path prefix (e.g. 'topics/'), or no path, lists documents with their paths, titles and versions. Pass the kb_cursor you get here into check_in to follow changes. Trust tiers (W-1): you are served only the documents your tier and compartments allow — a document you may not see reads as not found, and listings show only visible documents.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe("Exact document path (e.g. 'topics/cooking'), a namespace prefix (e.g. 'topics/'), or omitted to list everything."),
      },
      outputSchema: {
        document: z.object(kbDocViewSchema).nullable(),
        documents: z.array(z.object(kbDocSummarySchema)),
      },
    },
    async (args, extra) => {
      try {
        const out = await hub.kbRead(agentFrom(extra), { path: args.path });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "kb_search",
    {
      title: "Search the knowledge base",
      description:
        "Full-text search across KB document titles and bodies, ranked (title matches weigh more). Returns each hit's path, title, a highlighted snippet, and version. Use kb_read to fetch the full document. Trust tiers (W-1): a hit you may not read comes back as a redacted stub (restricted: true, empty snippet, visible_to_agent_ids naming the agents that may use it) when your tier allows routing hints; documents outside your compartments never appear.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        query: z.string().describe("Words to search for, e.g. 'denali tour pickup'."),
        limit: z.number().int().min(1).max(50).optional().describe("Max hits (default 10)."),
      },
      outputSchema: {
        results: z.array(
          z.object({
            path: z.string(),
            title: z.string(),
            snippet: z.string(),
            version: z.number(),
            rank: z.number(),
            sensitivity_tier: z.number(),
            compartment: z.string(),
            categories: z.array(z.string()),
            restricted: z.boolean().optional(),
            visible_to_agent_ids: z.array(z.string()).optional(),
          }),
        ),
      },
    },
    async (args, extra) => {
      try {
        const results = await hub.kbSearch(agentFrom(extra), { query: args.query, limit: args.limit });
        const out = { results };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "kb_propose",
    {
      title: "Propose a knowledge-base change",
      description:
        "Propose a new KB document (kind=create) or an edit to an existing one (kind=update, with base_version set to the version you read). Nothing changes until the curator (Hermes) applies your proposal — never assume a proposal was applied. Paths under profile/ and decisions/ are owner-only: those proposals also need the owner's approval before they can be applied. Trust fields (W-1): sensitivity_tier (1 = most restricted) defaults to your own tier; allowed_agents names agents who may read it regardless of tier; compartment is personal or work; categories tag the document (the owner's combination guard watches travel, location, routine, people). people/ proposals are linted: name, relationship and context only — no emails, phone numbers or street addresses.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        kind: z.enum(["create", "update"]),
        path: z.string().describe("Namespace-prefixed path, e.g. 'topics/cooking' or 'profile/preferences'."),
        title: z.string(),
        body: z.string().describe("The full document body (for updates: the complete replacement body, not a diff)."),
        base_version: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Updates only: the current version of the document your edit is based on."),
        sensitivity_tier: z
          .number()
          .int()
          .min(1)
          .max(3)
          .optional()
          .describe("How restricted the document will be (W-1.2): 1 = most restricted. Defaults to your own trust tier."),
        allowed_agents: z
          .array(z.string())
          .optional()
          .describe("Agent ids that may read the document regardless of tier (W-1.2). Compartments still apply."),
        compartment: z
          .enum(["personal", "work"])
          .optional()
          .describe("The compartment the document will live in (W-1.5). Defaults to personal; reads never cross compartments."),
        categories: z
          .array(z.string())
          .optional()
          .describe("Category tags for the document, e.g. travel, location, routine, people."),
      },
      outputSchema: kbProposalViewSchema,
    },
    async (args, extra) => {
      try {
        const proposal = await hub.kbPropose(agentFrom(extra), {
          kind: args.kind,
          path: args.path,
          title: args.title,
          body: args.body,
          baseVersion: args.base_version,
          sensitivityTier: args.sensitivity_tier,
          allowedAgents: args.allowed_agents,
          compartment: args.compartment,
          categories: args.categories,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(proposal) }],
          structuredContent: proposal,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "kb_apply",
    {
      title: "Apply a knowledge-base proposal (curator only)",
      description:
        "Curator only (Hermes): apply a pending KB proposal, writing the document and bumping its version. Fails with a conflict if the document moved past the proposal's base_version, and with kb_owner_approval_required while an owner-only (profile/ or decisions/) proposal still awaits the owner's approval — the first such call raises the approval request in the owner's queue.",
      annotations: { readOnlyHint: false },
      inputSchema: { proposal_id: z.string() },
      outputSchema: kbProposalViewSchema,
    },
    async (args, extra) => {
      try {
        const proposal = await hub.kbApply(agentFrom(extra), args.proposal_id);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(proposal) }],
          structuredContent: proposal,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "kb_reject",
    {
      title: "Reject a knowledge-base proposal (curator only)",
      description:
        "Curator only (Hermes): reject a pending KB proposal, with an optional note explaining why.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        proposal_id: z.string(),
        note: z.string().optional(),
      },
      outputSchema: kbProposalViewSchema,
    },
    async (args, extra) => {
      try {
        const proposal = await hub.kbReject(agentFrom(extra), args.proposal_id, args.note);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(proposal) }],
          structuredContent: proposal,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_agents",
    {
      title: "List agents with track records (boss view)",
      description:
        "Every agent with its wake-registry entry plus track-record stats computed from task history: completed/success/failure counts and average completion time in minutes, ranked most completions first, then fastest. Use it to route by track record and speed. Relay records no cost data, so there is no price ranking.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
      outputSchema: {
        agents: z.array(
          z.object({
            agent_id: z.string(),
            label: z.string(),
            last_check_in_at: z.string().nullable(),
            wake_mode: z.string(),
            expected_cadence_minutes: z.number().nullable(),
            stale: z.boolean(),
            paused: z.boolean(),
            pause_violation_at: z.string().nullable(),
            wake_registered: z.boolean(),
            setup_protocol_version: z.string().nullable(),
            setup_stale: z.boolean(),
            setup_permissions: z
              .object({ accepted: z.array(z.string()), declined: z.array(z.string()) })
              .nullable(),
            usage_remaining_pct: z.number().nullable(),
            usage_resets_at: z.string().nullable(),
            capabilities: z.array(capabilitySchema),
            capabilities_updated_at: z.string().nullable(),
            completed_count: z.number(),
            success_count: z.number(),
            failure_count: z.number(),
            avg_completion_minutes: z.number().nullable(),
          }),
        ),
      },
    },
    async (_args, extra) => {
      try {
        void agentFrom(extra);
        const agents = await hub.listAgentsWithStats();
        const out = { agents };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "replay_task",
    {
      title: "Replay a finished task",
      description:
        "Clone a done task with its original title and instructions as a new open task, optionally assigned to a different agent. The clone's replay_of points at the original; the original's replayed_as points at the latest clone. Parent/goal linkage resets (no parent, no goal, hop 0). Fails with task_not_done for a task that is not finished.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        task_id: z.string(),
        assignee_agent_id: z.string().optional().describe("Agent to assign the replay to; defaults to the original assignee (or whoever completed it)."),
      },
      outputSchema: taskViewSchema,
    },
    async (args, extra) => {
      try {
        const task = await hub.replayTask(agentFrom(extra), args.task_id, { assigneeAgentId: args.assignee_agent_id });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(task) }],
          structuredContent: task,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "kb_hygiene",
    {
      title: "Knowledge-base hygiene report",
      description:
        "Read-only report for the curator and boss: KB documents not updated within the stale threshold (default 90 days, or stale_days) and pending proposals that conflict with the current document (stale base_version, create-over-existing, or multiple pending proposals for one path). Never edits or deletes anything.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        stale_days: z.number().int().positive().optional().describe("Staleness threshold in days (default: server KB_STALE_DAYS, 90)."),
      },
      outputSchema: {
        generated_at: z.string(),
        stale_threshold_days: z.number(),
        stale: z.array(
          z.object({
            path: z.string(),
            title: z.string(),
            version: z.number(),
            updated_at: z.string(),
            age_days: z.number(),
          }),
        ),
        conflicting: z.array(
          z.object({
            path: z.string(),
            proposal_id: z.string(),
            proposer_agent_id: z.string(),
            kind: z.string(),
            base_version: z.number().nullable(),
            current_version: z.number().nullable(),
            reason: z.string(),
          }),
        ),
      },
    },
    async (args) => {
      try {
        const out = await hub.kbHygiene({ staleDays: args.stale_days });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
          structuredContent: out,
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  return server;
}
