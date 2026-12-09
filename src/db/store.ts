import { desc, eq } from "drizzle-orm";
import type { RelayDb } from "./index.js";
import * as s from "./schema.js";
import type { AuthCode, CheckInRecord, OAuthClient, ResultRecord, TokenRecord } from "../store.js";

/**
 * Postgres-backed replacement for the Slice 0 in-memory store.
 * Same record shapes; every method is async now. OAuth clients, codes and
 * tokens live here too, so grants survive a server restart in Phase 1.
 */
export class RelayStore {
  constructor(private db: RelayDb) {}

  // --- OAuth clients ---
  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    const [row] = await this.db.select().from(s.oauthClients).where(eq(s.oauthClients.clientId, clientId));
    if (!row) return undefined;
    return {
      client_id: row.clientId,
      client_secret: row.clientSecret ?? undefined,
      client_name: row.clientName ?? undefined,
      redirect_uris: row.redirectUris,
      grant_types: row.grantTypes,
      response_types: row.responseTypes,
      token_endpoint_auth_method: row.tokenEndpointAuthMethod,
      scope: row.scope ?? undefined,
      created_at: row.createdAt,
    };
  }

  async putClient(client: OAuthClient): Promise<void> {
    await this.db
      .insert(s.oauthClients)
      .values({
        clientId: client.client_id,
        clientSecret: client.client_secret ?? null,
        clientName: client.client_name ?? null,
        redirectUris: client.redirect_uris,
        grantTypes: client.grant_types,
        responseTypes: client.response_types,
        tokenEndpointAuthMethod: client.token_endpoint_auth_method,
        scope: client.scope ?? null,
        createdAt: client.created_at,
      })
      .onConflictDoUpdate({
        target: s.oauthClients.clientId,
        set: {
          clientSecret: client.client_secret ?? null,
          clientName: client.client_name ?? null,
          redirectUris: client.redirect_uris,
          grantTypes: client.grant_types,
          responseTypes: client.response_types,
          tokenEndpointAuthMethod: client.token_endpoint_auth_method,
          scope: client.scope ?? null,
        },
      });
  }

  async listClients(): Promise<OAuthClient[]> {
    const rows = await this.db.select().from(s.oauthClients);
    return Promise.all(rows.map((r) => this.getClient(r.clientId))).then((all) => all.filter((c) => c !== undefined));
  }

  // --- Authorization codes (single-use: take = read + delete) ---
  async putCode(rec: AuthCode): Promise<void> {
    await this.db.insert(s.oauthCodes).values({
      code: rec.code,
      clientId: rec.clientId,
      redirectUri: rec.redirectUri,
      codeChallenge: rec.codeChallenge,
      agentId: rec.agentId,
      agentLabel: rec.agentLabel,
      scope: rec.scope,
      resource: rec.resource ?? null,
      expiresAt: rec.expiresAt,
    });
  }

  async takeCode(code: string): Promise<AuthCode | undefined> {
    const [row] = await this.db.select().from(s.oauthCodes).where(eq(s.oauthCodes.code, code));
    if (!row) return undefined;
    await this.db.delete(s.oauthCodes).where(eq(s.oauthCodes.code, code));
    return {
      code: row.code,
      clientId: row.clientId,
      redirectUri: row.redirectUri,
      codeChallenge: row.codeChallenge,
      agentId: row.agentId,
      agentLabel: row.agentLabel,
      scope: row.scope,
      resource: row.resource ?? undefined,
      expiresAt: row.expiresAt,
    };
  }

  // --- Tokens ---
  async putToken(rec: TokenRecord): Promise<void> {
    await this.db.insert(s.oauthTokens).values({
      token: rec.token,
      kind: rec.kind,
      clientId: rec.clientId,
      agentId: rec.agentId,
      agentLabel: rec.agentLabel,
      scope: rec.scope,
      resource: rec.resource ?? null,
      expiresAt: rec.expiresAt,
      familyId: rec.familyId,
      revoked: rec.revoked ?? false,
    });
  }

  async getToken(token: string): Promise<TokenRecord | undefined> {
    const [row] = await this.db.select().from(s.oauthTokens).where(eq(s.oauthTokens.token, token));
    if (!row) return undefined;
    return {
      token: row.token,
      kind: row.kind as TokenRecord["kind"],
      clientId: row.clientId,
      agentId: row.agentId,
      agentLabel: row.agentLabel,
      scope: row.scope,
      resource: row.resource ?? undefined,
      expiresAt: row.expiresAt,
      familyId: row.familyId,
      revoked: row.revoked,
    };
  }

  async revokeToken(token: string): Promise<void> {
    await this.db.update(s.oauthTokens).set({ revoked: true }).where(eq(s.oauthTokens.token, token));
  }

  /** Refresh rotation: every token in the family dies when a refresh is used. */
  async revokeFamily(familyId: string): Promise<void> {
    await this.db.update(s.oauthTokens).set({ revoked: true }).where(eq(s.oauthTokens.familyId, familyId));
  }

  // --- Agents + check-ins ---
  async upsertAgent(agentId: string, label: string): Promise<void> {
    await this.db
      .insert(s.agents)
      .values({ id: agentId, label })
      .onConflictDoUpdate({ target: s.agents.id, set: { label } });
  }

  async recordCheckIn(rec: CheckInRecord): Promise<void> {
    await this.upsertAgent(rec.agentId, rec.agentLabel);
    await this.db.insert(s.checkIns).values({
      agentId: rec.agentId,
      agentLabel: rec.agentLabel,
      status: rec.status,
      usage: rec.usage ?? null,
      at: new Date(rec.at),
    });
    await this.db
      .update(s.agents)
      .set({ lastStatus: rec.status, lastCheckinAt: new Date(rec.at) })
      .where(eq(s.agents.id, rec.agentId));
  }

  // --- Status page data ---
  async statusData(): Promise<{
    clients: OAuthClient[];
    latestCheckins: CheckInRecord[];
    results: (ResultRecord & { taskTitle?: string })[];
    tasks: (typeof s.tasks.$inferSelect)[];
  }> {
    const clients = await this.listClients();
    const checkinRows = await this.db.select().from(s.checkIns).orderBy(desc(s.checkIns.at)).limit(200);
    const latestByAgent = new Map<string, CheckInRecord>();
    for (const r of checkinRows) {
      if (!latestByAgent.has(r.agentId)) {
        latestByAgent.set(r.agentId, {
          agentId: r.agentId,
          agentLabel: r.agentLabel,
          status: r.status,
          usage: r.usage ?? undefined,
          at: r.at.toISOString(),
        });
      }
    }
    const resultRows = await this.db
      .select({ res: s.taskResults, taskTitle: s.tasks.title })
      .from(s.taskResults)
      .leftJoin(s.tasks, eq(s.taskResults.taskId, s.tasks.id))
      .orderBy(desc(s.taskResults.at))
      .limit(50);
    const results = resultRows.map(({ res, taskTitle }) => ({
      agentId: res.agentId,
      agentLabel: res.agentLabel,
      taskId: res.taskId,
      summary: res.summary,
      at: res.at.toISOString(),
      taskTitle: taskTitle ?? undefined,
    }));
    const tasks = await this.db.select().from(s.tasks).orderBy(desc(s.tasks.createdAt)).limit(100);
    return { clients, latestCheckins: [...latestByAgent.values()], results, tasks };
  }
}
