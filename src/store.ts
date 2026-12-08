import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Spike-grade state store: in-memory maps with an optional JSON snapshot.
 * Slice 1 replaces this with Postgres (see PRD data model); the shapes here
 * deliberately mirror the PRD tables so the swap is mechanical.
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

interface Snapshot {
  clients: OAuthClient[];
  results: ResultRecord[];
  checkins: CheckInRecord[];
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

export function newSecret(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export class Store {
  clients = new Map<string, OAuthClient>();
  codes = new Map<string, AuthCode>();
  tokens = new Map<string, TokenRecord>();
  checkins: CheckInRecord[] = [];
  results: ResultRecord[] = [];

  constructor(private dataFile?: string) {
    this.load();
  }

  private load() {
    if (!this.dataFile) return;
    try {
      const snap = JSON.parse(readFileSync(this.dataFile, "utf8")) as Snapshot;
      for (const c of snap.clients ?? []) this.clients.set(c.client_id, c);
      this.results = snap.results ?? [];
      this.checkins = snap.checkins ?? [];
    } catch {
      // No snapshot yet — start empty.
    }
  }

  /** Persist the durable parts (clients + spike evidence). Codes/tokens stay in memory. */
  save() {
    if (!this.dataFile) return;
    const snap: Snapshot = {
      clients: [...this.clients.values()],
      results: this.results,
      checkins: this.checkins.slice(-200),
    };
    mkdirSync(dirname(this.dataFile), { recursive: true });
    writeFileSync(this.dataFile, JSON.stringify(snap, null, 2));
  }

  hasResult(agentId: string, taskId: string): boolean {
    return this.results.some((r) => r.agentId === agentId && r.taskId === taskId);
  }
}
