import { pino, type Logger, type LoggerOptions } from 'pino';
import type { Env } from '../config/env.js';

export const redactPaths = [
  'req.headers.authorization',
  'req.headers["webhook-signature"]',
  'headers.authorization',
  'signingSecret',
  '*.signingSecret',
];

export function loggerOptions(env: Pick<Env, 'LOG_LEVEL'>): LoggerOptions {
  return {
    level: env.LOG_LEVEL,
    redact: { paths: redactPaths, censor: '[redacted]' },
    base: { service: 'webhook-engine' },
  };
}

export function createLogger(env: Pick<Env, 'LOG_LEVEL'>, name: string): Logger {
  return pino({ ...loggerOptions(env), name });
}
