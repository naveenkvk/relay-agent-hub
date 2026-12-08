import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Store } from "./store.js";

export const PROTOCOL_VERSION = "0.1.0";
export const SPIKE_TASK_ID = "tsk_spike_1";

/**
 * The one task every agent gets in Slice 0. It exists to prove the loop:
 * check_in delivers it, the agent acts on it, post_result closes it.
 * Slice 1 replaces this with the real task store.
 */
export const SPIKE_TASK = {
  id: SPIKE_TASK_ID,
  title: "Spike check: confirm the loop works",
  instructions:
    "Call post_result for this task with a one-line summary that names you and one capability you have. That is the whole task.",
};

interface AgentIdentity {
  agentId: string;
  agentLabel: string;
}

function agentFrom(extra: unknown): AgentIdentity {
  const info = (extra as { authInfo?: { extra?: Partial<AgentIdentity> } } | undefined)?.authInfo;
  return {
    agentId: info?.extra?.agentId ?? "unknown",
    agentLabel: info?.extra?.agentLabel ?? "unknown",
  };
}

export function buildMcpServer(store: Store): McpServer {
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
        answers: z.array(z.object({ approval_id: z.string(), decision: z.string(), note: z.string().optional() })),
        kb_changes: z.array(z.object({ doc: z.string(), version: z.number(), summary: z.string() })),
        next_kb_cursor: z.string(),
        next_check_in_by: z.string(),
      },
    },
    async (args, extra) => {
      const agent = agentFrom(extra);
      store.checkins.push({
        agentId: agent.agentId,
        agentLabel: agent.agentLabel,
        status: args.status ?? "idle",
        usage: args.usage,
        at: new Date().toISOString(),
      });
      store.save();
      const tasks = store.hasResult(agent.agentId, SPIKE_TASK_ID) ? [] : [SPIKE_TASK];
      const out = {
        protocol_version: PROTOCOL_VERSION,
        paused: false,
        tasks,
        answers: [],
        kb_changes: [],
        next_kb_cursor: args.kb_cursor ?? "spike-0",
        next_check_in_by: new Date(Date.now() + 30 * 60_000).toISOString(),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }],
        structuredContent: out,
      };
    },
  );

  server.registerTool(
    "post_result",
    {
      title: "Post a task result to Relay",
      description: "Complete a task by posting its result summary back to Relay.",
      inputSchema: {
        task_id: z.string(),
        summary: z.string().describe("One or two sentences: what was done and the outcome."),
      },
      outputSchema: { ok: z.boolean(), recorded_at: z.string() },
    },
    async (args, extra) => {
      const agent = agentFrom(extra);
      const at = new Date().toISOString();
      store.results.push({
        agentId: agent.agentId,
        agentLabel: agent.agentLabel,
        taskId: args.task_id,
        summary: args.summary,
        at,
      });
      store.save();
      const out = { ok: true, recorded_at: at };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(out) }],
        structuredContent: out,
      };
    },
  );

  return server;
}
