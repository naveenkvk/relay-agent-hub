import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";

import type { RelayConfig } from "../src/config.js";
import { createDb, runMigrations } from "../src/db/index.js";
import * as s from "../src/db/schema.js";
import {
  chunkDocument,
  cosineSimilarity,
  FakeEmbeddingProvider,
  HttpEmbeddingProvider,
  CHUNK_MAX_WORDS,
} from "../src/embeddings.js";
import { Hub, PROTOCOL_VERSION } from "../src/hub.js";

/**
 * Phase 10 proof (W-9 semantic KB search): chunking under the model's
 * 256-token limit, cosine ranking, trust-filter-before-ranking (a
 * restricted document that would rank first must not appear, stub, or
 * move scores for a tier-3 caller), provider-down fallback to exact
 * keyword behaviour, and backfill/re-index. Hub-level against a real
 * Postgres with the deterministic fake provider — no model needed.
 */

const muse = { agentId: "muse", agentLabel: "Muse" };
const hermes = { agentId: "hermes", agentLabel: "Hermes" };

function cfg(extra: Partial<RelayConfig>): RelayConfig {
  return {
    publicUrl: "http://127.0.0.1:34667",
    port: 34667,
    ownerPort: 34867,
    ownerPassword: "test-owner-password",
    leaseMs: 30 * 60_000,
    ...extra,
  };
}

let pool: Pool;
let hub: Hub; // fake provider wired in
let keywordHub: Hub; // no provider: pre-Phase-10 behaviour
let downHub: Hub; // provider configured but unreachable

async function applyDoc(
  h: Hub,
  path: string,
  title: string,
  body: string,
  sensitivityTier = 3,
): Promise<void> {
  const proposal = await h.kbPropose(muse, {
    kind: "create",
    path,
    title,
    body,
    sensitivityTier,
  });
  await h.kbApply(hermes, proposal.id);
}

beforeAll(async () => {
  const testUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!testUrl) throw new Error("Set TEST_DATABASE_URL to a Postgres connection string.");
  const { Pool: PgPool } = await import("pg");
  const url = new URL(testUrl);
  const admin = new PgPool({ connectionString: testUrl });
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'relay_test_phase10'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE relay_test_phase10");
  await admin.end();
  url.pathname = "/relay_test_phase10";
  pool = new PgPool({ connectionString: url.toString() });
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await runMigrations(pool);
  const db = createDb(pool);
  hub = new Hub(db, cfg({ embeddingProvider: new FakeEmbeddingProvider() }), () => {});
  keywordHub = new Hub(db, cfg({}), () => {});
  downHub = new Hub(
    db,
    cfg({
      embeddingProvider: new HttpEmbeddingProvider("http://127.0.0.1:1/embed", "all-MiniLM-L6-v2", 500),
    }),
    () => {},
  );
}, 60_000);

afterAll(async () => {
  await pool.end();
});

describe("chunking and cosine (pure helpers)", () => {
  it("keeps chunks within the word budget, title-prefixed, with overlap on long paragraphs", () => {
    const longPara = Array.from({ length: 500 }, (_, i) => `word${i}`).join(" ");
    const chunks = chunkDocument("My Title", `${longPara}\n\nShort closing note.`);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.startsWith("My Title\n\n")).toBe(true);
      // Budget plus the two title words.
      expect(c.split(/\s+/).length).toBeLessThanOrEqual(CHUNK_MAX_WORDS + 2);
    }
    // Overlap: the second window repeats words from the first.
    expect(chunks[1]).toContain("word150");
    expect(chunks.at(-1)).toContain("Short closing note.");
  });

  it("packs small paragraphs and handles an empty body", () => {
    expect(chunkDocument("T", "one\n\ntwo\n\nthree")).toEqual(["T\n\none\n\ntwo\n\nthree"]);
    expect(chunkDocument("Only Title", "")).toEqual(["Only Title"]);
  });

  it("cosine ranks identical > related > unrelated, never NaN", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([1, 2], [1])).toBe(0);
  });

  it("http provider speaks the documented contract and rejects malformed replies", async () => {
    const ok = new HttpEmbeddingProvider("http://x/embed", "m", 1000, async () =>
      new Response(JSON.stringify({ model: "m", embeddings: [[0.1, 0.2]] }), { status: 200 }),
    );
    await expect(ok.embed(["hi"])).resolves.toEqual([[0.1, 0.2]]);
    const bad = new HttpEmbeddingProvider("http://x/embed", "m", 1000, async () =>
      new Response(JSON.stringify({ embeddings: "nope" }), { status: 200 }),
    );
    await expect(bad.embed(["hi"])).rejects.toThrow(/malformed/);
    const down = new HttpEmbeddingProvider("http://x/embed", "m", 1000, async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(down.embed(["hi"])).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("hybrid kb_search (W-9)", () => {
  it("speaks protocol 0.11.0", () => {
    expect(PROTOCOL_VERSION).toBe("0.11.0");
  });

  it("finds a document by meaning when keyword search cannot", async () => {
    await applyDoc(
      hub,
      "topics/eagle-photography",
      "Eagle photography spots",
      "Bald eagle photography at the dam in December, harlequin ducks at the lighthouse in January, and a snowy owl hope for winter.",
    );
    await applyDoc(
      hub,
      "topics/volleyball",
      "Volleyball crew",
      "Weekly volleyball games with community buddies, pooling a farewell gift for a relocating player.",
    );
    await hub.backfillEmbeddings();
    // websearch FTS ANDs the terms; "camera" appears in no document, so
    // keyword search finds nothing. Semantic search still surfaces the
    // photography document from the shared vocabulary.
    const query = "eagle photography camera winter";
    expect(await keywordHub.kbSearch(muse, { query })).toEqual([]);
    const hits = await hub.kbSearch(muse, { query });
    expect(hits[0]?.path).toBe("topics/eagle-photography");
    expect(hits[0]?.snippet).toContain("eagle");
    expect(hits.map((h) => h.path)).not.toContain("topics/volleyball");
  });

  it("filters by trust BEFORE ranking: a restricted best match is invisible to tier 3", async () => {
    const query = "eagle photography camera winter";
    const before = await hub.kbSearch(muse, { query });
    // A tier-1 document stuffed with the query vocabulary would rank
    // first semantically — for anyone allowed to see it.
    await applyDoc(
      hub,
      "topics/secret-eagles",
      "Secret eagle photography camera winter",
      "eagle photography camera winter eagle photography camera winter eagle photography camera winter",
      1,
    );
    await hub.backfillEmbeddings();

    const museHits = await hub.kbSearch(muse, { query });
    expect(museHits.map((h) => h.path)).not.toContain("topics/secret-eagles");
    expect(museHits.some((h) => h.restricted)).toBe(false);
    // Scores and order of the visible hits are exactly as before the
    // restricted document existed: it did not influence ranking.
    expect(museHits).toEqual(before);

    // Hermes (tier 1) does see it, ranked first.
    const hermesHits = await hub.kbSearch(hermes, { query });
    expect(hermesHits[0]?.path).toBe("topics/secret-eagles");
  });

  it("falls back to exact keyword behaviour when the provider is down", async () => {
    const query = "eagle photography";
    const keyword = await keywordHub.kbSearch(muse, { query });
    const down = await downHub.kbSearch(muse, { query });
    expect(keyword.length).toBeGreaterThan(0);
    expect(down).toEqual(keyword);
  });

  it("backfill indexes missing docs, skips current ones, re-indexes on model change", async () => {
    const db = createDb(pool);
    await db.insert(s.kbDocuments).values({
      id: "kbd_backfill_test",
      path: "topics/backfill-me",
      title: "Backfill target",
      body: "A document inserted directly, never embedded at apply time.",
      version: 1,
      sensitivityTier: 3,
      updatedByAgentId: "hermes",
    });
    const first = await hub.backfillEmbeddings();
    expect(first.indexed).toBeGreaterThanOrEqual(1);
    expect(first.failed).toBe(0);
    const second = await hub.backfillEmbeddings();
    expect(second.indexed).toBe(0);
    expect(second.skipped).toBeGreaterThanOrEqual(1);

    // A different model name invalidates every stored chunk set.
    class OtherModel extends FakeEmbeddingProvider {
      override readonly model = "fake-other-model";
    }
    const otherHub = new Hub(db, cfg({ embeddingProvider: new OtherModel() }), () => {});
    const third = await otherHub.backfillEmbeddings();
    expect(third.indexed).toBeGreaterThanOrEqual(1);
    expect(third.skipped).toBe(0);
    // Restore the fake-model chunks for any later assertions.
    await hub.backfillEmbeddings();
  });

  it("re-embeds on apply: an updated document ranks by its new text", async () => {
    const proposal = await hub.kbPropose(muse, {
      kind: "update",
      path: "topics/volleyball",
      title: "Volleyball crew",
      body: "Now entirely about sourdough bread baking, starter feeding schedules and Dutch oven technique.",
      baseVersion: 1,
      sensitivityTier: 3,
    });
    await hub.kbApply(hermes, proposal.id);
    // Apply indexes in the background; backfill is the deterministic
    // way to wait for the same end state in a test.
    await hub.backfillEmbeddings();
    const hits = await hub.kbSearch(muse, { query: "sourdough baking bread starter" });
    expect(hits[0]?.path).toBe("topics/volleyball");
    expect(hits[0]?.version).toBe(2);
  });
});
