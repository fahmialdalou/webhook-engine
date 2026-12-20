export type AttemptOutcome =
  | { kind: 'success'; statusCode: number }
  | { kind: 'http_error'; statusCode: number; retryAfterMs?: number }
  | { kind: 'network_error'; error: string }
  | { kind: 'blocked'; error: string };

const RETRYABLE_CLIENT_ERRORS = new Set([408, 409, 425, 429]);

export function isRetryable(outcome: AttemptOutcome): boolean {
  switch (outcome.kind) {
    case 'success':
      return false;
    case 'blocked':
      return false;
    case 'network_error':
      return true;
    case 'http_error':
      return outcome.statusCode >= 500 || RETRYABLE_CLIENT_ERRORS.has(outcome.statusCode);
  }
}

export type Decision = { action: 'succeed' } | { action: 'retry' } | { action: 'dead'; reason: string };

export function decide(outcome: AttemptOutcome, attemptsInRun: number, maxAttempts: number): Decision {
  if (outcome.kind === 'success') return { action: 'succeed' };
  if (!isRetryable(outcome)) return { action: 'dead', reason: describe(outcome) };
  if (attemptsInRun >= maxAttempts) {
    return { action: 'dead', reason: `max attempts (${maxAttempts}) exhausted: ${describe(outcome)}` };
  }
  return { action: 'retry' };
}

export function describe(outcome: AttemptOutcome): string {
  switch (outcome.kind) {
    case 'success':
      return `HTTP ${outcome.statusCode}`;
    case 'http_error':
      return `HTTP ${outcome.statusCode}`;
    case 'network_error':
      return outcome.error;
    case 'blocked':
      return `blocked: ${outcome.error}`;
  }
}
