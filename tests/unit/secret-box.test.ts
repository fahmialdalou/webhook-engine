import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { createSecretBox, parseKeyring, SecretDecryptionError } from '../../src/lib/secret-box.js';

const key = (fill: number) => Buffer.alloc(32, fill).toString('base64');
const owner = { table: 'endpoint', id: '7a0c4c8e-2f55-4c55-9b7e-0d2f8c1f3a11' } as const;
const SECRET = 'whsec_c2VjcmV0LXNpZ25pbmcta2V5';

describe('secret box', () => {
  const box = createSecretBox(parseKeyring(`k1:${key(1)}`));

  it('round-trips and never stores the plaintext', () => {
    const stored = box.encrypt(SECRET, owner);
    expect(stored).toMatch(/^enc:v1:k1:[\w-]+:[\w-]+$/);
    expect(stored).not.toContain(SECRET);
    expect(box.decrypt(stored, owner)).toBe(SECRET);
  });

  it('uses a fresh IV for every value', () => {
    expect(box.encrypt(SECRET, owner)).not.toBe(box.encrypt(SECRET, owner));
  });

  it('rejects a value moved to another row or table', () => {
    const stored = box.encrypt(SECRET, owner);
    expect(() => box.decrypt(stored, { ...owner, id: 'another-id' })).toThrow(SecretDecryptionError);
    expect(() => box.decrypt(stored, { ...owner, table: 'source' })).toThrow('failed authentication');
  });

  it('rejects tampered ciphertext and unknown keys', () => {
    const stored = box.encrypt(SECRET, owner);
    const [prefix, sealed] = [stored.slice(0, stored.lastIndexOf(':') + 1), stored.slice(stored.lastIndexOf(':') + 1)];
    const bytes = Buffer.from(sealed, 'base64url');
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    const flipped = prefix + bytes.toString('base64url');
    expect(() => box.decrypt(flipped, owner)).toThrow(SecretDecryptionError);
    expect(() => box.decrypt(stored.replace('enc:v1:k1:', 'enc:v1:k9:'), owner)).toThrow('unknown key "k9"');
    expect(() => box.decrypt('enc:v1:k1:short:x', owner)).toThrow('malformed secret');
  });

  it('reads legacy plaintext and flags it, and old keys, for re-encryption', () => {
    const rotated = createSecretBox(parseKeyring(`k2:${key(2)},k1:${key(1)}`));
    const old = box.encrypt(SECRET, owner);
    expect(rotated.decrypt(old, owner)).toBe(SECRET);
    expect(rotated.needsReencryption(old)).toBe(true);
    expect(rotated.needsReencryption(rotated.encrypt(SECRET, owner))).toBe(false);
    expect(rotated.decrypt(SECRET, owner)).toBe(SECRET);
    expect(rotated.needsReencryption(SECRET)).toBe(true);
  });
});

describe('keyring configuration', () => {
  it('lists every problem with the configured keys', () => {
    expect(() =>
      parseKeyring(`Bad:${key(1)},k1:${Buffer.alloc(16).toString('base64')},k2:${key(2)},k2:${key(3)}`),
    ).toThrow(/key id "Bad"[\s\S]*key "k1" must be 32 bytes[\s\S]*"k2" is listed twice/);
    expect(() => parseKeyring(' , ')).toThrow('at least one key is required');
  });

  it('refuses to start without encryption keys', () => {
    const base = {
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
      ADMIN_API_KEY: 'x'.repeat(32),
    };
    expect(() => loadEnv(base)).toThrow('SECRETS_ENCRYPTION_KEYS');
    expect(() =>
      loadEnv({
        ...base,
        ADMIN_API_KEY: 'replace-with-at-least-32-random-characters',
        SECRETS_ENCRYPTION_KEYS: `k1:${key(1)}`,
      }),
    ).toThrow('placeholder');
    expect(loadEnv({ ...base, SECRETS_ENCRYPTION_KEYS: `k1:${key(1)}` }).SECRETS_ENCRYPTION_KEYS.current).toBe('k1');
  });
});
