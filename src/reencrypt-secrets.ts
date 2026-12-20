import { loadEnv } from './config/env.js';
import { createDb } from './lib/db.js';
import { createSecretBox } from './lib/secret-box.js';
import { reencryptSecrets } from './services/reencrypt.js';

const env = loadEnv();
const db = createDb(env.DATABASE_URL);
try {
  const result = await reencryptSecrets(db, createSecretBox(env.SECRETS_ENCRYPTION_KEYS));
  console.log(
    `Re-encrypted ${String(result.sources)} source and ${String(result.endpoints)} endpoint secrets with key "${env.SECRETS_ENCRYPTION_KEYS.current}".`,
  );
} finally {
  await db.$disconnect();
}
