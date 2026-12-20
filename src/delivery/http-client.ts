import { Agent, request } from 'undici';
import { parseRetryAfter } from '../domain/backoff.js';
import type { AttemptOutcome } from '../domain/retry.js';
import { BlockedTargetError, createGuardedLookup, validateTargetUrl, type OutboundPolicy } from '../domain/ssrf.js';

const RESPONSE_SNIPPET_BYTES = 1024;

export type SendRequest = {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
};

export type SendResult = {
  outcome: AttemptOutcome;
  durationMs: number;
  responseBody?: string;
};

export interface DeliveryHttpClient {
  send(request: SendRequest): Promise<SendResult>;
  close(): Promise<void>;
}

async function readSnippet(body: AsyncIterable<Buffer> & { destroy(): void }): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= RESPONSE_SNIPPET_BYTES) {
      body.destroy();
      break;
    }
  }
  return Buffer.concat(chunks).subarray(0, RESPONSE_SNIPPET_BYTES).toString('utf8');
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `${error.code}: ` : '';
    return `${code}${error.message}`;
  }
  return String(error);
}

function isBlocked(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof BlockedTargetError) return true;
    if ('code' in current && current.code === 'EBLOCKED') return true;
    current = current.cause;
  }
  return false;
}

export function createHttpClient(policy: OutboundPolicy): DeliveryHttpClient {
  const agent = new Agent({
    connect: { lookup: createGuardedLookup(policy) },
    keepAliveTimeout: 10_000,
    connections: 64,
  });

  return {
    async send({ url, headers, body, timeoutMs }) {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      try {
        const target = validateTargetUrl(url, policy);
        const response = await request(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'webhook-engine/0.1', ...headers },
          body,
          dispatcher: agent,
          signal: AbortSignal.timeout(timeoutMs),
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
        });
        const responseBody = await readSnippet(response.body);
        const durationMs = elapsed();
        const { statusCode } = response;
        if (statusCode >= 200 && statusCode < 300) {
          return { outcome: { kind: 'success', statusCode }, durationMs, responseBody };
        }
        const retryAfterHeader = response.headers['retry-after'];
        const retryAfterMs = parseRetryAfter(Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader);
        return {
          outcome:
            retryAfterMs === undefined
              ? { kind: 'http_error', statusCode }
              : { kind: 'http_error', statusCode, retryAfterMs },
          durationMs,
          responseBody,
        };
      } catch (error) {
        const durationMs = elapsed();
        if (isBlocked(error)) return { outcome: { kind: 'blocked', error: errorMessage(error) }, durationMs };
        if (error instanceof Error && error.name === 'TimeoutError') {
          return { outcome: { kind: 'network_error', error: `timeout after ${timeoutMs}ms` }, durationMs };
        }
        return { outcome: { kind: 'network_error', error: errorMessage(error) }, durationMs };
      }
    },
    close: () => agent.close(),
  };
}
