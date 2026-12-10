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

type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: {
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ChatResponse {
  model: string;
  choices: {
    finish_reason: string;
    message: {
      content: string | null;
      refusal?: string | null;
      tool_calls?: { id: string; function: { name: string; arguments: string } }[];
    };
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/** Neutral items → Chat Completions messages (one `tool` message per result). */
export const toOpenAiMessages = (items: readonly Item[]): ChatMessage[] =>
  items.flatMap((item): ChatMessage[] => {
    if (item.kind === 'user') return [{ role: 'user', content: item.text }];
    if (item.kind === 'assistant')
      return [
        {
          role: 'assistant',
          content: item.text === '' ? null : item.text,
          ...(item.calls.length === 0
            ? {}
            : {
                tool_calls: item.calls.map((c) => ({
                  id: c.id,
                  type: 'function' as const,
                  function: { name: c.name, arguments: JSON.stringify(c.args) },
                })),
              }),
        },
      ];
    return item.results.map((r) => ({ role: 'tool', tool_call_id: r.id, content: r.content }));
  });

const parseArgs = (json: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {}; // the tool's Joi check answers an error result
  }
};

interface State {
  body: { model: string; tools: unknown[]; max_completion_tokens: number };
  messages: ChatMessage[];
}

/** OpenAI Chat Completions with function tools (`AI_PROVIDER=openai`; one HTTP call, no SDK). */
export class OpenAiLlm implements LlmClient, Provider<State> {
  readonly provider = 'openai' as const;
  readonly enabled: boolean;

  constructor(private readonly deps: { config: Readonly<SearchConfig> }) {
    this.enabled =
      deps.config.OPENAI_API_KEY !== undefined && deps.config.OPENAI_CHAT_MODEL !== undefined;
  }

  runTurn(input: TurnInput): Promise<TurnOutput> {
    return runLoop(this, input);
  }

  begin(input: TurnInput): State {
    return {
      body: {
        model: this.deps.config.OPENAI_CHAT_MODEL ?? '',
        max_completion_tokens: 4_000,
        tools: input.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
            strict: true,
          },
        })),
      },
      messages: [
        { role: 'system', content: `${input.system}\n\n${input.today}` },
        ...toOpenAiMessages(input.history),
      ],
    };
  }

  async step(state: State, options: { signal: AbortSignal; timeout: number }): Promise<Step> {
    let res: Response;
    try {
      res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.deps.config.OPENAI_API_KEY ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...state.body, messages: state.messages }),
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeout)]),
      });
    } catch (err) {
      throw new LlmCallError('LLM_CONNECTION', { cause: err });
    }
    if (!res.ok) {
      // The body may echo the input; keep the status only.
      await res.body?.cancel();
      throw new LlmCallError(res.status === 429 ? 'LLM_RATE_LIMITED' : `LLM_HTTP_${res.status}`);
    }
    const body = (await res.json()) as ChatResponse;
    const choice = body.choices[0];
    const cached = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const base = {
      raw: choice?.message,
      usage: {
        input: (body.usage?.prompt_tokens ?? 0) - cached,
        output: body.usage?.completion_tokens ?? 0,
        cacheRead: cached,
      },
      model: body.model,
    };
    if (choice === undefined) throw new LlmCallError('LLM_EMPTY');
    const refused =
      (choice.message.refusal ?? null) !== null || choice.finish_reason === 'content_filter';
    if (refused) return { kind: 'refusal', text: '', calls: [], ...base };
    if (choice.finish_reason === 'length')
      return { kind: 'max_tokens', text: '', calls: [], ...base };
    const calls = (choice.message.tool_calls ?? []).map((c) => ({
      id: c.id,
      name: c.function.name,
      args: parseArgs(c.function.arguments),
    }));
    return { kind: 'ok', text: (choice.message.content ?? '').trim(), calls, ...base };
  }

  pushAssistant(state: State, step: Step): void {
    state.messages.push(
      ...toOpenAiMessages([{ kind: 'assistant', text: step.text, calls: step.calls }]),
    );
  }

  pushResults(state: State, results: readonly ToolResult[]): void {
    state.messages.push(...toOpenAiMessages([{ kind: 'results', results: [...results] }]));
  }
}
