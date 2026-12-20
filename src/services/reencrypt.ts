import type { Db } from '../lib/db.js';
import type { SecretBox } from '../lib/secret-box.js';

export type ReencryptResult = { sources: number; endpoints: number };

/**
 * Encrypts legacy plaintext secrets and moves secrets encrypted under an older key to the current
 * key. Each row is updated only if its value is unchanged since it was read, so it is safe to run
 * while the API and workers are serving traffic, and safe to run again.
 */
export async function reencryptSecrets(db: Db, secrets: SecretBox): Promise<ReencryptResult> {
  const result: ReencryptResult = { sources: 0, endpoints: 0 };

  for (const row of await db.source.findMany({ select: { id: true, signingSecret: true } })) {
    if (!secrets.needsReencryption(row.signingSecret)) continue;
    const owner = { table: 'source', id: row.id } as const;
    const value = secrets.encrypt(secrets.decrypt(row.signingSecret, owner), owner);
    const { count } = await db.source.updateMany({
      where: { id: row.id, signingSecret: row.signingSecret },
      data: { signingSecret: value },
    });
    result.sources += count;
  }

  for (const row of await db.endpoint.findMany({ select: { id: true, signingSecret: true } })) {
    if (!secrets.needsReencryption(row.signingSecret)) continue;
    const owner = { table: 'endpoint', id: row.id } as const;
    const value = secrets.encrypt(secrets.decrypt(row.signingSecret, owner), owner);
    const { count } = await db.endpoint.updateMany({
      where: { id: row.id, signingSecret: row.signingSecret },
      data: { signingSecret: value },
    });
    result.endpoints += count;
  }

  return result;
}
