import { bigint, boolean, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Relay Phase 1 schema (Postgres). Mirrors the PRD data model, trimmed to
 * what the core hub needs: agents, check-ins, tasks with leases, results,
 * and the OAuth 2.1 server state (clients, codes, tokens).
 */

export const agents = pgTable("agents", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  lastStatus: text("last_status"),
  lastCheckinAt: timestamp("last_checkin_at", { withTimezone: true }),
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
  /** open | claimed | done */
  status: text("status").notNull().default("open"),
  createdByAgentId: text("created_by_agent_id").notNull(),
  assigneeAgentId: text("assignee_agent_id"),
  leaseOwnerAgentId: text("lease_owner_agent_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  resultSummary: text("result_summary"),
  resultByAgentId: text("result_by_agent_id"),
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
