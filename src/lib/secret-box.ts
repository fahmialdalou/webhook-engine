import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export type Keyring = { current: string; keys: ReadonlyMap<string, Buffer> };

export type SecretOwner = { table: 'source' | 'endpoint'; id: string };

export type SecretBox = {
  encrypt(plaintext: string, owner: SecretOwner): string;
  decrypt(stored: string, owner: SecretOwner): string;
  /** True for legacy plaintext and for values encrypted under a key that is no longer current. */
  needsReencryption(stored: string): boolean;
};

export class SecretDecryptionError extends Error {}

/**
 * Parses `id:base64key[,id:base64key...]`. The first key encrypts new values; every listed key can
 * decrypt, which allows rotation: prepend a new key, run `pnpm secrets:reencrypt`, then drop the old one.
 */
export function parseKeyring(value: string): Keyring {
  const keys = new Map<string, Buffer>();
  const problems: string[] = [];
  for (const entry of value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const separator = entry.indexOf(':');
    const id = separator > 0 ? entry.slice(0, separator) : '';
    const key = Buffer.from(entry.slice(separator + 1), 'base64');
    if (!KEY_ID.test(id)) problems.push(`key id "${id}" must match ${KEY_ID.source}`);
    else if (keys.has(id)) problems.push(`key id "${id}" is listed twice`);
    else if (key.length !== KEY_BYTES) problems.push(`key "${id}" must be ${String(KEY_BYTES)} bytes, base64-encoded`);
    else keys.set(id, key);
  }
  const [current] = keys.keys();
  if (problems.length > 0 || current === undefined) {
    throw new Error(problems.length > 0 ? problems.join('; ') : 'at least one key is required');
  }
  return { current, keys };
}

const aad = (owner: SecretOwner) => Buffer.from(`webhook-engine:${owner.table}:${owner.id}`);

/** AES-256-GCM with a random IV per value, authenticated against the row that owns the secret. */
export function createSecretBox(keyring: Keyring): SecretBox {
  return {
    encrypt(plaintext, owner) {
      const key = keyring.keys.get(keyring.current) as Buffer;
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(aad(owner));
      const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
      return `${PREFIX}${keyring.current}:${iv.toString('base64url')}:${sealed.toString('base64url')}`;
    },
    decrypt(stored, owner) {
      if (!stored.startsWith(PREFIX)) return stored;
      const [keyId = '', iv = '', sealed = ''] = stored.slice(PREFIX.length).split(':');
      const key = keyring.keys.get(keyId);
      if (!key) throw new SecretDecryptionError(`secret is encrypted with unknown key "${keyId}"`);
      const data = Buffer.from(sealed, 'base64url');
      const ivBytes = Buffer.from(iv, 'base64url');
      if (ivBytes.length !== IV_BYTES || data.length < TAG_BYTES) throw new SecretDecryptionError('malformed secret');
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, ivBytes).setAAD(aad(owner));
        decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
        return Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]).toString(
          'utf8',
        );
      } catch {
        throw new SecretDecryptionError('secret failed authentication');
      }
    },
    needsReencryption(stored) {
      return !stored.startsWith(`${PREFIX}${keyring.current}:`);
    },
  };
}
