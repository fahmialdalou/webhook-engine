import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Implements the Standard Webhooks signing scheme (https://www.standardwebhooks.com):
// HMAC-SHA256 over `${id}.${timestamp}.${body}`, sent as `v1,<base64>`.

const SECRET_PREFIX = 'whsec_';

export type SignatureHeaders = {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
};

export type VerificationFailure =
  'missing_headers' | 'invalid_timestamp' | 'timestamp_out_of_tolerance' | 'invalid_signature';

export type VerificationResult = { ok: true } | { ok: false; reason: VerificationFailure };

export function generateSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString('base64');
}

function secretKey(secret: string): Buffer {
  const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  return Buffer.from(encoded, 'base64');
}

function computeSignature(secret: string, id: string, timestamp: string, body: Buffer | string): Buffer {
  return createHmac('sha256', secretKey(secret)).update(`${id}.${timestamp}.`).update(body).digest();
}

export function sign(secret: string, id: string, body: Buffer | string, now: Date = new Date()): SignatureHeaders {
  const timestamp = Math.floor(now.getTime() / 1000).toString();
  const signature = computeSignature(secret, id, timestamp, body).toString('base64');
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` };
}

export function verify(
  secret: string,
  headers: Partial<Record<keyof SignatureHeaders, string | undefined>>,
  body: Buffer | string,
  toleranceSeconds: number,
  now: Date = new Date(),
): VerificationResult {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatureHeader = headers['webhook-signature'];
  if (!id || !timestamp || !signatureHeader) return { ok: false, reason: 'missing_headers' };

  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'invalid_timestamp' };
  const ageSeconds = Math.abs(now.getTime() / 1000 - Number(timestamp));
  if (ageSeconds > toleranceSeconds) return { ok: false, reason: 'timestamp_out_of_tolerance' };

  const expected = computeSignature(secret, id, timestamp, body);
  // Several signatures may be present during secret rotation; any valid v1 match is accepted.
  for (const candidate of signatureHeader.split(' ')) {
    const [version, value] = candidate.split(',', 2);
    if (version !== 'v1' || !value) continue;
    const provided = Buffer.from(value, 'base64');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'invalid_signature' };
}
