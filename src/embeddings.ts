/**
 * Semantic KB search support (Phase 10, W-9).
 *
 * Embeddings come from a small local HTTP service on the owner's Mac
 * (scripts/embeddings-service.py runs an all-MiniLM model; see
 * docs/PHASE10.md). Relay never calls a paid embedding API — the $0
 * incremental-cost constraint rules that out — and it never *depends*
 * on the service: when EMBEDDINGS_URL is unset or the service is down,
 * kb_search falls back to the exact keyword behaviour of earlier
 * phases. This module is the provider abstraction plus the pure
 * helpers (chunking, cosine) so both are unit-testable without a model.
 */

export interface EmbeddingProvider {
  /** Model identity stored with every chunk; a change forces re-index. */
  readonly model: string;
  /** Embed a batch of texts; resolves to one vector per input, in order. */
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * HTTP provider. Contract (scripts/embeddings-service.py implements it):
 *   POST {texts: string[]}  ->  {model: string, embeddings: number[][]}
 * An OpenAI-shaped reply ({data: [{embedding}]}) is also accepted so a
 * different local server can be dropped in without code changes.
 */
export class HttpEmbeddingProvider implements EmbeddingProvider {
  constructor(
    private url: string,
    readonly model: string,
    private timeoutMs: number = 5_000,
    private fetchFn: typeof fetch = fetch,
  ) {}

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await this.fetchFn(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.model, texts }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`embeddings service answered ${res.status}`);
    const body = (await res.json()) as {
      embeddings?: unknown;
      data?: { embedding?: unknown }[];
    };
    const raw = Array.isArray(body.embeddings)
      ? body.embeddings
      : Array.isArray(body.data)
        ? body.data.map((d) => d?.embedding)
        : null;
    if (!raw || raw.length !== texts.length) {
      throw new Error("embeddings service returned a malformed batch");
    }
    return raw.map((v) => {
      if (!Array.isArray(v) || v.length === 0 || v.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
        throw new Error("embeddings service returned a malformed vector");
      }
      return v as number[];
    });
  }
}

/**
 * Deterministic fake provider for tests: a hashed bag-of-words vector.
 * Texts sharing vocabulary land near each other, which is enough to
 * prove ranking, filtering and fallback without a real model. Never
 * wired up from the environment — tests inject it via config.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly model = "fake-bag-of-words";
  constructor(private dims = 64) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vec = new Array<number>(this.dims).fill(0);
      for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let h = 2166136261;
        for (let i = 0; i < token.length; i++) {
          h ^= token.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        vec[Math.abs(h) % this.dims] += 1;
      }
      const norm = Math.hypot(...vec);
      return norm === 0 ? vec : vec.map((n) => n / norm);
    });
  }
}

/** Cosine similarity; 0 for mismatched/zero vectors (never NaN). */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Chunk a KB document for embedding. The trialled all-MiniLM model
 * truncates at 256 tokens, so chunks target ~160 words (≈210 tokens,
 * title prefix included) with a 32-word overlap so a fact straddling a
 * boundary is still whole in one chunk. Paragraphs are kept together
 * where they fit; an over-long paragraph is windowed by words.
 * Each chunk is prefixed with the title so a chunk carries its topic
 * even when the body never repeats it.
 */
export const CHUNK_MAX_WORDS = 160;
export const CHUNK_OVERLAP_WORDS = 32;

export function chunkDocument(title: string, body: string): string[] {
  const prefix = title.trim() ? `${title.trim()}\n\n` : "";
  const paragraphs = body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const units: string[] = [];
  for (const para of paragraphs.length > 0 ? paragraphs : [body.trim()].filter(Boolean)) {
    const words = para.split(/\s+/);
    if (words.length <= CHUNK_MAX_WORDS) {
      units.push(para);
    } else {
      const step = CHUNK_MAX_WORDS - CHUNK_OVERLAP_WORDS;
      for (let i = 0; i < words.length; i += step) {
        units.push(words.slice(i, i + CHUNK_MAX_WORDS).join(" "));
        if (i + CHUNK_MAX_WORDS >= words.length) break;
      }
    }
  }
  // Pack small units together up to the word budget.
  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;
  const flush = () => {
    if (current.length > 0) chunks.push(prefix + current.join("\n\n"));
    current = [];
    currentWords = 0;
  };
  for (const unit of units) {
    const words = unit.split(/\s+/).length;
    if (currentWords > 0 && currentWords + words > CHUNK_MAX_WORDS) flush();
    current.push(unit);
    currentWords += words;
  }
  flush();
  return chunks.length > 0 ? chunks : [prefix.trim() || title.trim()].filter(Boolean);
}
