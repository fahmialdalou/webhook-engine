import { z } from 'zod';
import { parseKeyring } from '../lib/secret-box.js';

const booleanString = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const commaList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  WORKER_METRICS_PORT: z.coerce.number().int().positive().default(9464),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  ADMIN_API_KEY: z
    .string()
    .min(32, 'ADMIN_API_KEY must be at least 32 characters')
    .refine((value) => !value.startsWith('replace-with'), 'ADMIN_API_KEY is still the placeholder from .env.example'),
  SECRETS_ENCRYPTION_KEYS: z.string().transform((value, context) => {
    try {
      return parseKeyring(value);
    } catch (error) {
      context.addIssue({ code: 'custom', message: (error as Error).message });
      return z.NEVER;
    }
  }),
  QUEUE_NAME: z.string().default('webhook-deliveries'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(256).default(10),
  SIGNATURE_TOLERANCE_SECONDS: z.coerce.number().int().min(1).default(300),
  INGEST_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  INGEST_BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).default(262_144),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  RECONCILE_GRACE_MS: z.coerce.number().int().min(1000).default(60_000),
  // Must exceed the longest endpoint timeout (30 s) plus the lease margin so in-flight deliveries can finish.
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(36_000).default(40_000),
  OUTBOUND_ALLOW_HTTP: booleanString,
  OUTBOUND_ALLOWED_PRIVATE_HOSTS: commaList,
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return result.data;
}
