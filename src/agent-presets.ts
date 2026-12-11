/**
 * Agent onboarding presets (Phase 9, W-6.2/W-6.3).
 *
 * One tile per popular agent platform plus Custom. A preset pre-fills how
 * that app connects (OAuth connector with dynamic client registration, or
 * a bearer token over the tailnet for local agents), a default role,
 * trust tier, compartments and tool set. Every field stays editable on
 * the onboarding form before saving.
 *
 * Least privilege by default: platforms Relay has never seen in
 * production (Grok, Wajo/Fo, OpenClaw, Custom) default to the
 * least-trusted tier (3) and the read-only tool set until their first
 * check-in proves what works and the owner widens them. The four
 * incumbent agents keep exactly the tiers and tool sets they run with
 * today (migration 0008 seeds the same values).
 */

/** Every tool name Relay exposes, MCP and REST alike. */
export const ALL_TOOLS = [
  "check_in",
  "boss_status",
  "boss_claim",
  "create_task",
  "get_task",
  "list_delegated_tasks",
  "claim_task",
  "post_result",
  "ask_owner",
  "kb_read",
  "kb_search",
  "kb_propose",
  "kb_apply",
  "kb_reject",
  "list_agents",
  "replay_task",
  "kb_hygiene",
] as const;

export type ToolName = (typeof ALL_TOOLS)[number];

/** Read-only starter set for untested platforms (W-6.3). */
export const READ_ONLY_TOOLS: string[] = [
  "check_in",
  "boss_status",
  "get_task",
  "list_delegated_tasks",
  "kb_read",
  "kb_search",
];

/** Standard worker set: the Duet shape — work tasks, ask, propose. */
export const WORKER_TOOLS: string[] = [
  "check_in",
  "boss_status",
  "create_task",
  "claim_task",
  "post_result",
  "ask_owner",
  "kb_read",
  "kb_search",
  "kb_propose",
  "replay_task",
  "get_task",
  "list_delegated_tasks",
];

export const AGENT_ROLES = ["boss", "backup_boss", "async", "curator", "executor", "observer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export type AgentPreset = {
  /** Preset key, stored as agents.agent_type. */
  type: string;
  /** Tile heading. */
  tileLabel: string;
  /** One-line tile description for the owner. */
  blurb: string;
  /** Suggested agent id (the identity tasks are addressed to). */
  defaultAgentId: string;
  /** Suggested display label. */
  defaultLabel: string;
  role: AgentRole;
  trustTier: number;
  compartments: string[];
  toolPermissions: string[];
  transport: "mcp" | "rest";
  authMethod: "oauth" | "bearer";
  wakeMode: "scheduled" | "background" | "local" | "none";
  expectedCadenceMinutes: number | null;
  /** Short per-app connect steps shown after saving (W-6.4). */
  connectSteps: string[];
};

const OAUTH_STEPS = (app: string): string[] => [
  `In ${app}, add a custom connector / MCP server and paste the Relay connector URL below.`,
  "When the Relay consent screen opens, pick this agent by name and enter the owner password to approve the connection.",
  `Paste the setup message below into ${app} so the agent knows the standing rules.`,
  "Ask it to check in — this page turns green when Relay sees the first check-in.",
];

const BEARER_STEPS = (app: string): string[] => [
  `Copy the bearer token below now — it is shown once. Put it in ${app}'s config as the Authorization: Bearer value for Relay's REST API (tailnet only; /api is never on the public Funnel surface).`,
  `Paste the setup message below into ${app} so the agent knows the standing rules.`,
  "Have it POST /api/check-in — this page turns green when Relay sees the first check-in.",
];

export const AGENT_PRESETS: AgentPreset[] = [
  {
    type: "muse",
    tileLabel: "Muse",
    blurb: "Meta's personal agent. Boss role, scheduled check-ins.",
    defaultAgentId: "muse",
    defaultLabel: "Muse",
    role: "boss",
    trustTier: 3,
    compartments: ["personal"],
    toolPermissions: [...WORKER_TOOLS, "boss_claim", "list_agents", "kb_hygiene"],
    transport: "mcp",
    authMethod: "oauth",
    wakeMode: "scheduled",
    expectedCadenceMinutes: 30,
    connectSteps: OAUTH_STEPS("Muse"),
  },
  {
    type: "dots",
    tileLabel: "Dots (ChatGPT)",
    blurb: "OpenAI's agent in ChatGPT. Backup boss.",
    defaultAgentId: "chatgpt",
    defaultLabel: "Dots",
    role: "backup_boss",
    trustTier: 2,
    compartments: ["personal"],
    toolPermissions: [...WORKER_TOOLS, "boss_claim", "list_agents"],
    transport: "mcp",
    authMethod: "oauth",
    wakeMode: "scheduled",
    expectedCadenceMinutes: null,
    connectSteps: OAUTH_STEPS("ChatGPT"),
  },
  {
    type: "duet",
    tileLabel: "Duet (Claude)",
    blurb: "Claude-account async agent. Works its own tasks on its own cadence.",
    defaultAgentId: "claude",
    defaultLabel: "Duet",
    role: "async",
    trustTier: 2,
    compartments: ["personal"],
    toolPermissions: [...WORKER_TOOLS],
    transport: "mcp",
    authMethod: "oauth",
    wakeMode: "background",
    expectedCadenceMinutes: null,
    connectSteps: OAUTH_STEPS("Claude"),
  },
  {
    type: "grok",
    tileLabel: "Grok",
    blurb: "xAI's Grok. Untested with Relay — starts read-only at tier 3.",
    defaultAgentId: "grok",
    defaultLabel: "Grok",
    role: "observer",
    trustTier: 3,
    compartments: ["personal"],
    toolPermissions: [...READ_ONLY_TOOLS],
    transport: "mcp",
    authMethod: "oauth",
    wakeMode: "none",
    expectedCadenceMinutes: null,
    connectSteps: OAUTH_STEPS("Grok"),
  },
  {
    type: "wajo",
    tileLabel: "Wajo (Fo)",
    blurb: "Wajo AI's Fo. Untested with Relay — starts read-only at tier 3.",
    defaultAgentId: "wajo",
    defaultLabel: "Fo",
    role: "observer",
    trustTier: 3,
    compartments: ["personal"],
    toolPermissions: [...READ_ONLY_TOOLS],
    transport: "mcp",
    authMethod: "oauth",
    wakeMode: "none",
    expectedCadenceMinutes: null,
    connectSteps: OAUTH_STEPS("Wajo"),
  },
  {
    type: "hermes",
    tileLabel: "Hermes",
    blurb: "Local executor + KB curator over the tailnet REST API. Most trusted.",
    defaultAgentId: "hermes",
    defaultLabel: "Hermes",
    role: "curator",
    trustTier: 1,
    compartments: ["personal", "work"],
    toolPermissions: [...WORKER_TOOLS, "kb_apply", "kb_reject", "kb_hygiene", "list_agents"],
    transport: "rest",
    authMethod: "bearer",
    wakeMode: "local",
    expectedCadenceMinutes: null,
    connectSteps: BEARER_STEPS("Hermes"),
  },
  {
    type: "openclaw",
    tileLabel: "OpenClaw",
    blurb: "Local agent over the tailnet REST API. Untested — starts read-only at tier 3.",
    defaultAgentId: "openclaw",
    defaultLabel: "OpenClaw",
    role: "observer",
    trustTier: 3,
    compartments: ["personal"],
    toolPermissions: [...READ_ONLY_TOOLS],
    transport: "rest",
    authMethod: "bearer",
    wakeMode: "local",
    expectedCadenceMinutes: null,
    connectSteps: BEARER_STEPS("OpenClaw"),
  },
  {
    type: "custom",
    tileLabel: "Custom",
    blurb: "Anything else. Starts read-only at tier 3; widen after first check-in.",
    defaultAgentId: "",
    defaultLabel: "",
    role: "observer",
    trustTier: 3,
    compartments: ["personal"],
    toolPermissions: [...READ_ONLY_TOOLS],
    transport: "mcp",
    authMethod: "oauth",
    wakeMode: "none",
    expectedCadenceMinutes: null,
    connectSteps: [
      "OAuth: add Relay as a custom connector / MCP server in the app using the connector URL below, then approve this agent by name on the consent screen.",
      "Bearer (local agents): use the token shown once as Authorization: Bearer against Relay's tailnet REST API.",
      "Paste the setup message below into the agent, then ask it to check in — this page turns green on the first check-in.",
    ],
  },
];

export function presetFor(type: string): AgentPreset | undefined {
  return AGENT_PRESETS.find((p) => p.type === type);
}
