import { AppError, ErrorCode, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

/** A 4xx answer from another service: its business reason travels with it. */
export class UpstreamRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown,
  ) {
    super(message);
    this.name = 'UpstreamRefusal';
  }

  get reason(): string | undefined {
    return (this.details as { reason?: string } | undefined)?.reason;
  }

  toAppError(): AppError {
    const code = (Object.values(ErrorCode) as string[]).includes(this.code)
      ? (this.code as ErrorCode)
      : ErrorCode.CONFLICT;
    return new AppError(code, this.message, this.status, { details: this.details });
  }
}

export interface InternalTarget {
  /** Shown in errors and logs ("payment-service"). */
  service: string;
  baseUrl: string;
  token: string | undefined;
  logger: Logger;
  timeoutMs?: number;
}

/**
 * One `/internal/*` call with the shared service token (never through the gateway). Every target
 * route is idempotent or a read, so a network failure or a 5xx is retried once; a 4xx becomes
 * `UpstreamRefusal`; anything still unknown is 503 (copied from wallet-service PaymentClient).
 */
export async function callInternal<T>(
  target: InternalTarget,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: object,
): Promise<T> {
  return (await callInternalEnvelope(target, method, path, body)).data as T;
}

/** The same call, keeping `meta` (paged routes: `{ nextCursor, limit }`). */
export async function callInternalEnvelope(
  target: InternalTarget,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: object,
): Promise<{ data: unknown; meta: Record<string, unknown> }> {
  if (target.token === undefined)
    throw new ServiceUnavailableError(
      `${target.service} is not configured (INTERNAL_SERVICE_TOKEN)`,
    );
  for (let attempt = 1; ; attempt += 1) {
    let res: Response;
    try {
      res = await fetch(`${target.baseUrl}${path}`, {
        method,
        headers: {
          [INTERNAL_TOKEN_HEADER]: target.token,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(target.timeoutMs ?? 5_000),
      });
    } catch (err) {
      if (attempt < 2) continue;
      target.logger.warn({ err, path }, `${target.service} call failed`);
      throw new ServiceUnavailableError(`${target.service} is unavailable; try again`, {
        cause: err,
      });
    }
    const json = (await res.json().catch(() => ({}))) as {
      data?: unknown;
      meta?: Record<string, unknown>;
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (res.ok) return { data: json.data, meta: json.meta ?? {} };
    if (res.status >= 500 || res.status === 429) {
      if (attempt < 2 && res.status !== 429) continue;
      throw new ServiceUnavailableError(`${target.service} is unavailable; try again`);
    }
    throw new UpstreamRefusal(
      res.status,
      json.error?.code ?? 'CONFLICT',
      json.error?.message ?? `${target.service} refused the request`,
      json.error?.details,
    );
  }
}
