import type { SearchConfig } from '../config/index.js';

/** Turns text into vectors for semantic / hybrid search. Vectors always come from OpenAI (D-66). */
export interface Embedder {
  /** false when no API key is configured (keyword-only search). */
  readonly enabled: boolean;
  readonly model: string;
  readonly dims: number;
  /** One vector per text, same order. Throws on failure (the caller retries or degrades). */
  embed(
    texts: readonly string[],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<number[][]>;
}

/** Longest text sent per input (~1,500 tokens; the model takes 8,191). */
export const MAX_EMBED_CHARS = 6_000;

/** OpenAI `POST /v1/embeddings` (one HTTP call; no SDK for it). */
export class OpenAiEmbedder implements Embedder {
  readonly enabled: boolean;
  readonly model: string;
  readonly dims: number;

  constructor(private readonly deps: { config: Readonly<SearchConfig> }) {
    this.enabled = deps.config.OPENAI_API_KEY !== undefined;
    this.model = deps.config.OPENAI_EMBEDDING_MODEL;
    this.dims = deps.config.EMBEDDING_DIMENSIONS;
  }

  async embed(
    texts: readonly string[],
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    if (!this.enabled) throw new Error('OPENAI_API_KEY is not set');
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.deps.config.OPENAI_API_KEY ?? ''}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        dimensions: this.dims,
        input: texts.map((t) => t.slice(0, MAX_EMBED_CHARS)),
      }),
      signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
    });
    if (!res.ok) {
      // The body may echo the input; log the status only.
      await res.body?.cancel();
      throw new Error(`OpenAI embeddings → ${res.status}`);
    }
    const body = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
}
