/**
 * Provider-neutral LLM tool loop of the farmer assistant (D-70). One `runTurn` = one user message:
 * model call → tools → model call … until a reply, a stop condition or 5 calls. The adapters
 * (Anthropic SDK, OpenAI fetch) only translate messages; the loop rules live here once.
 */

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  /** JSON text the model reads. */
  content: string;
  isError: boolean;
}

/** Stored per turn and replayed as history (never provider-native, never thinking blocks). */
export type Item =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; calls: ToolCall[] }
  | { kind: 'results'; results: ToolResult[] };

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema (strict-mode subset: no min/max/length keywords; Joi enforces those). */
  parameters: Record<string, unknown>;
}

export type TurnStop = 'end' | 'refusal' | 'max_tokens' | 'too_many_calls' | 'empty';

export interface TurnUsage {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
}

export interface TurnOutput {
  stop: TurnStop;
  text: string;
  /** This turn's items after the user message (assistant / results), always well-paired. */
  items: Item[];
  usage: TurnUsage;
  /** The model that answered last (`response.model`; a fallback model when one served). */
  model: string | null;
}

export interface TurnInput {
  /** Static, cacheable system prompt. */
  system: string;
  /** Volatile system block after the cache breakpoint (today's date). */
  today: string;
  /** Earlier turns + this turn's user item last. */
  history: readonly Item[];
  tools: readonly ToolDef[];
  /** Runs one tool call. Never throws: failures come back as `isError` results. */
  exec: (call: ToolCall) => Promise<ToolResult>;
  /** UI-only tools: a response with text and only these calls ends the turn (one call fewer). */
  displayOnly: ReadonlySet<string>;
  signal: AbortSignal;
  /** Epoch ms when the whole turn must be done. */
  deadline: number;
}

export interface LlmClient {
  readonly provider: 'anthropic' | 'openai';
  /** false when the provider's key / model is not configured (503 ASSISTANT_DISABLED). */
  readonly enabled: boolean;
  runTurn(input: TurnInput): Promise<TurnOutput>;
}

/** One model response, translated. */
export interface Step {
  kind: 'ok' | 'refusal' | 'max_tokens';
  text: string;
  calls: ToolCall[];
  /** Provider-native assistant content, echoed back inside this turn (thinking blocks included). */
  raw: unknown;
  usage: { input: number; output: number; cacheRead: number };
  model: string;
}

/** What an adapter implements; `S` is its in-flight message list for one turn. */
export interface Provider<S> {
  begin(input: TurnInput): S;
  step(state: S, options: { signal: AbortSignal; timeout: number }): Promise<Step>;
  pushAssistant(state: S, step: Step): void;
  pushResults(state: S, results: readonly ToolResult[]): void;
}

export const MAX_MODEL_CALLS = 5;
const CALL_TIMEOUT_MS = 20_000;
/** Below this there is no point starting another model call. */
const MIN_CALL_MS = 1_000;

/** The turn ran out of time (the caller answers 503, retryable). */
export class TurnDeadlineError extends Error {
  constructor() {
    super('assistant turn deadline reached');
  }
}

/** A model call failed (network, 5xx, rate limit, bad key). `code` is safe to store. */
export class LlmCallError extends Error {
  constructor(
    readonly code: string,
    options?: { cause?: unknown },
  ) {
    super(`LLM call failed: ${code}`, options);
  }
}

/** Time for one model call: min(20 s, what is left of the turn). */
export const callTimeout = (deadline: number, now = Date.now()): number => {
  const left = deadline - now;
  if (left < MIN_CALL_MS) throw new TurnDeadlineError();
  return Math.min(CALL_TIMEOUT_MS, left);
};

/** The shared loop: identical rules for every provider. */
export async function runLoop<S>(provider: Provider<S>, input: TurnInput): Promise<TurnOutput> {
  const state = provider.begin(input);
  const items: Item[] = [];
  const usage: TurnUsage = { calls: 0, input: 0, output: 0, cacheRead: 0 };
  let model: string | null = null;
  const out = (stop: TurnStop, text = ''): TurnOutput => ({ stop, text, items, usage, model });

  for (let i = 0; i < MAX_MODEL_CALLS; i++) {
    const timeout = callTimeout(input.deadline);
    let step: Step;
    try {
      step = await provider.step(state, { signal: input.signal, timeout });
    } catch (err) {
      if (input.signal.aborted) throw new TurnDeadlineError();
      throw err;
    }
    usage.calls += 1;
    usage.input += step.usage.input;
    usage.output += step.usage.output;
    usage.cacheRead += step.usage.cacheRead;
    model = step.model;

    if (step.kind !== 'ok') return out(step.kind);
    if (step.calls.length === 0) {
      if (step.text === '') return out('empty');
      items.push({ kind: 'assistant', text: step.text, calls: [] });
      return out('end', step.text);
    }

    items.push({ kind: 'assistant', text: step.text, calls: step.calls });
    provider.pushAssistant(state, step);
    // Sequential on purpose: each cart add writes its intent and fences the lease first.
    const results: ToolResult[] = [];
    for (const call of step.calls) results.push(await input.exec(call));
    items.push({ kind: 'results', results });

    const displayOnly =
      step.text !== '' &&
      step.calls.every((c) => input.displayOnly.has(c.name)) &&
      results.every((r) => !r.isError);
    if (displayOnly) return out('end', step.text);
    provider.pushResults(state, results);
  }
  return out('too_many_calls');
}
