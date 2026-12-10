import Anthropic from '@anthropic-ai/sdk';

import type { SearchConfig } from '../config/index.js';
import {
  type Item,
  LlmCallError,
  type LlmClient,
  type Provider,
  type Step,
  type ToolResult,
  type TurnInput,
  type TurnOutput,
  runLoop,
} from './llm.js';

type Message = Anthropic.Beta.Messages.BetaMessageParam;
type Block = Anthropic.Beta.Messages.BetaContentBlock;
type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** Models that take the server-side refusal fallback. Haiku 5.5 has none (a refusal → fixed reply). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Neutral items → Anthropic messages (consecutive same-role turns merged: results + next user text). */
export const toAnthropicMessages = (items: readonly Item[]): Message[] => {
  const out: Message[] = [];
  const push = (
    role: 'user' | 'assistant',
    content: Anthropic.Beta.Messages.BetaContentBlockParam[],
  ) => {
    const last = out.at(-1);
    if (last?.role === role && Array.isArray(last.content)) last.content.push(...content);
    else out.push({ role, content });
  };
  for (const item of items) {
    if (item.kind === 'user') push('user', [{ type: 'text', text: item.text }]);
    else if (item.kind === 'assistant')
      push('assistant', [
        ...(item.text === '' ? [] : [{ type: 'text' as const, text: item.text }]),
        ...item.calls.map((c) => ({
          type: 'tool_use' as const,
          id: c.id,
          name: c.name,
          input: c.args,
        })),
      ]);
    else
      push(
        'user',
        item.results.map((r) => ({
          type: 'tool_result' as const,
          tool_use_id: r.id,
          content: r.content,
          is_error: r.isError,
        })),
      );
  }
  return out;
};

/**
 * Assistant content to echo back inside the turn. After a server-side fallback, thinking /
 * tool_use / unknown blocks before the LAST `fallback` block are dropped and the `fallback` block
 * stays where it was (API rule); everything after it echoes unchanged.
 */
export const echoContent = (content: readonly Block[]): Block[] => {
  const boundary = content.findLastIndex((b) => (b.type as string) === 'fallback');
  if (boundary < 0) return [...content];
  return content.filter(
    (b, i) => i >= boundary || b.type === 'text' || (b.type as string) === 'fallback',
  );
};

interface State {
  base: Omit<Params, 'messages'>;
  messages: Message[];
}

/** Claude via the official SDK, Messages API (manual tool loop, D-70). */
export class AnthropicLlm implements LlmClient, Provider<State> {
  readonly provider = 'anthropic' as const;
  readonly enabled: boolean;
  private readonly client: Anthropic | null;

  constructor(private readonly deps: { config: Readonly<SearchConfig> }) {
    const key = deps.config.ANTHROPIC_API_KEY;
    this.enabled = key !== undefined;
    const workspace = deps.config.ANTHROPIC_WORKSPACE_ID;
    this.client =
      key === undefined
        ? null
        : new Anthropic({
            apiKey: key,
            maxRetries: 1, // the loop owns the time budget: one retry stays inside each call's timeout
            ...(workspace === undefined
              ? {}
              : { defaultHeaders: { 'anthropic-workspace-id': workspace } }),
          });
  }

  runTurn(input: TurnInput): Promise<TurnOutput> {
    return runLoop(this, input);
  }

  begin(input: TurnInput): State {
    const { ASSISTANT_MODEL: model, ASSISTANT_EFFORT: effort } = this.deps.config;
    return {
      base: {
        model,
        // Thinking is always on (Opus 5.5 / Haiku 5.5): no `thinking` field; effort sets depth.
        max_tokens: 8_000,
        output_config: { effort },
        system: [
          // Tools + this block are the cached prefix; today's date comes after the breakpoint.
          { type: 'text', text: input.system, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: input.today },
        ],
        tools: input.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters as Anthropic.Beta.Messages.BetaTool.InputSchema,
          strict: true,
        })),
        ...(FALLBACK_MODELS.has(model)
          ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const }
          : {}),
      },
      messages: toAnthropicMessages(input.history),
    };
  }

  async step(state: State, options: { signal: AbortSignal; timeout: number }): Promise<Step> {
    if (this.client === null) throw new LlmCallError('ASSISTANT_DISABLED');
    let res: Anthropic.Beta.Messages.BetaMessage;
    try {
      res = await this.client.beta.messages.create(
        { ...state.base, messages: state.messages },
        { signal: options.signal, timeout: options.timeout },
      );
    } catch (err) {
      throw new LlmCallError(errorCode(err), { cause: err });
    }
    const usage = {
      input: res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0),
      output: res.usage.output_tokens,
      cacheRead: res.usage.cache_read_input_tokens ?? 0,
    };
    const base = { raw: res.content, usage, model: res.model };
    if (res.stop_reason === 'refusal') return { kind: 'refusal', text: '', calls: [], ...base };
    if (res.stop_reason === 'max_tokens' || res.stop_reason === 'model_context_window_exceeded')
      return { kind: 'max_tokens', text: '', calls: [], ...base };
    const text = res.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n')
      .trim();
    const calls = res.content.flatMap((b) =>
      b.type === 'tool_use'
        ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }]
        : [],
    );
    return { kind: 'ok', text, calls, ...base };
  }

  pushAssistant(state: State, step: Step): void {
    // Full content (thinking blocks included) within the turn; history across turns stays neutral.
    state.messages.push({ role: 'assistant', content: echoContent(step.raw as Block[]) });
  }

  pushResults(state: State, results: readonly ToolResult[]): void {
    state.messages.push(...toAnthropicMessages([{ kind: 'results', results: [...results] }]));
  }
}

/** Typed SDK errors → a short stored code (never the message: it can echo the request). */
const errorCode = (err: unknown): string => {
  if (err instanceof Anthropic.RateLimitError) return 'LLM_RATE_LIMITED';
  if (err instanceof Anthropic.AuthenticationError) return 'LLM_AUTH';
  if (err instanceof Anthropic.BadRequestError) return 'LLM_BAD_REQUEST';
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'LLM_TIMEOUT';
  if (err instanceof Anthropic.APIUserAbortError) return 'LLM_ABORTED';
  if (err instanceof Anthropic.APIConnectionError) return 'LLM_CONNECTION';
  if (err instanceof Anthropic.APIError) return `LLM_HTTP_${String(err.status ?? 'ERR')}`;
  return 'LLM_ERROR';
};
