import { randomBytes } from "node:crypto";

/**
 * Shared record shapes. Slice 0 kept these in an in-memory store; Phase 1
 * persists them in Postgres (see src/db/store.ts). The shapes are unchanged
 * so the OAuth layer's behavior and wire formats did not move.
 */

export interface OAuthClient {
  client_id: string;
  client_secret?: string;
  client_name?: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  scope?: string;
  created_at: number;
}

export interface AuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  agentId: string;
  agentLabel: string;
  scope: string;
  resource?: string;
  expiresAt: number;
}

export interface TokenRecord {
  token: string;
  kind: "access" | "refresh";
  clientId: string;
  agentId: string;
  agentLabel: string;
  scope: string;
  resource?: string;
  expiresAt: number;
  /** For refresh rotation: the paired/family id; revoking one revokes the chain. */
  familyId: string;
  revoked?: boolean;
}

export interface CheckInRecord {
  agentId: string;
  agentLabel: string;
  status: string;
  usage?: unknown;
  at: string;
}

export interface ResultRecord {
  agentId: string;
  agentLabel: string;
  taskId: string;
  summary: string;
  at: string;
}

export interface AgentIdentity {
  agentId: string;
  agentLabel: string;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

export function newSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
