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
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }],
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
  created_at: z.string(),
  completed_at: z.string().nullable(),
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
  status: z.string(),
  decision: z.string().nullable(),
  note: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
  expires_at: z.string(),
};

export function buildMcpServer(hub: Hub): McpServer {
  const server = new McpServer({ name: "relay", version: PROTOCOL_VERSION });

  server.registerTool(
    "check_in",
    {
      title: "Check in with Relay",
      description:
        "Report your status to Relay and receive your assigned tasks, answered questions, knowledge changes since your cursor, and Relay's protocol version.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        status: z.string().optional().describe("working | idle | blocked"),
        usage: z
          .object({
            remaining_pct: z.number().optional(),
            resets_at: z.string().optional(),
          })
          .optional(),
        kb_cursor: z.string().optional(),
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
        kb_changes: z.array(z.object({ doc: z.string(), version: z.number(), summary: z.string() })),
        next_kb_cursor: z.string(),
        next_check_in_by: z.string(),
      },
    },
    async (args, extra) => {
      const out = await hub.checkIn(agentFrom(extra), args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
        structuredContent: out,
      };
    },
  );

  server.registerTool(
    "create_task",
    {
      title: "Create a task in Relay",
      description:
        "Create a task for yourself or another agent. Optionally name the assignee; unassigned tasks are visible to every agent until one claims them.",
      annotations: { readOnlyHint: false },
      inputSchema: {
        title: z.string(),
        instructions: z.string().describe("What to do, in enough detail for another agent to act on it."),
        assignee_agent_id: z.string().optional().describe("Agent id the task is reserved for, e.g. hermes."),
      },
      outputSchema: taskViewSchema,
    },
    async (args, extra) => {
      try {
        const task = await hub.createTask(agentFrom(extra), {
          title: args.title,
          instructions: args.instructions,
          assigneeAgentId: args.assignee_agent_id,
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
    "claim_task",
    {
      title: "Claim a Relay task",
      description:
        "Claim an open task and take its lease (default 30 minutes). Only the lease holder can post the result; an expired lease returns the task to open.",
      annotations: { readOnlyHint: false },
      inputSchema: { task_id: z.string() },
      outputSchema: taskViewSchema,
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

  return server;
}
