import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { unauthorized } from '../lib/errors.js';

const digest = (value: string) => createHash('sha256').update(value).digest();

export function adminAuth(apiKey: string) {
  const expected = digest(apiKey);
  return async (request: FastifyRequest) => {
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    // Comparing fixed-length digests keeps the comparison constant-time regardless of input length.
    if (!token || !timingSafeEqual(digest(token), expected)) throw unauthorized();
  };
}
