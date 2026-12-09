import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "./schema.js";

export type RelayDb = NodePgDatabase<typeof schema>;
export type { Pool };

export function createPool(databaseUrl: string): Pool {
  return new Pool({ connectionString: databaseUrl });
}

export function createDb(pool: Pool): RelayDb {
  return drizzle(pool, { schema });
}

const migrationsDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

interface Journal {
  entries: { idx: number; tag: string }[];
}

/**
 * Applies the checked-in drizzle-kit migrations in journal order.
 * A tiny runner (instead of drizzle-kit's migrator) so the exact same code
 * path runs against real Postgres in production and in tests.
 */
export async function runMigrations(pool: Pool): Promise<void> {
  const journal = JSON.parse(readFileSync(join(migrationsDir, "meta", "_journal.json"), "utf8")) as Journal;
  const client = await pool.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS "__relay_migrations" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now())`,
    );
    const applied = new Set(
      (await client.query(`SELECT "name" FROM "__relay_migrations"`)).rows.map((r) => r.name as string),
    );
    for (const entry of [...journal.entries].sort((a, b) => a.idx - b.idx)) {
      if (applied.has(entry.tag)) continue;
      const sql = readFileSync(join(migrationsDir, `${entry.tag}.sql`), "utf8");
      const statements = sql
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean);
      await client.query("BEGIN");
      try {
        for (const statement of statements) await client.query(statement);
        await client.query(`INSERT INTO "__relay_migrations" ("name") VALUES ($1)`, [entry.tag]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    client.release();
  }
}
