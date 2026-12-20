import { describe, expect, it } from 'vitest';
import { createGuardedLookup, isPrivateAddress, validateTargetUrl } from '../../src/domain/ssrf.js';

const strict = { allowHttp: false, allowedPrivateHosts: [] };

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ])('treats %s as private', (address) => expect(isPrivateAddress(address)).toBe(true));

  it.each(['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'treats %s as public',
    (address) => expect(isPrivateAddress(address)).toBe(false),
  );

  it('treats non-IP input as private (fail closed)', () => expect(isPrivateAddress('example.com')).toBe(true));
});

describe('validateTargetUrl', () => {
  it('accepts public https URLs', () => {
    expect(validateTargetUrl('https://hooks.example.com/in', strict).hostname).toBe('hooks.example.com');
  });

  it.each([
    ['http://example.com', /scheme/],
    ['ftp://example.com', /scheme/],
    ['https://user:pass@example.com', /credentials/],
    ['https://169.254.169.254/latest', /not publicly routable/],
    ['https://[::1]/', /not publicly routable/],
    ['https://[::ffff:127.0.0.1]/', /not publicly routable/],
    ['https://2130706433/', /not publicly routable/],
    ['https://0x7f.1/', /not publicly routable/],
    ['https://0177.0.0.1/', /not publicly routable/],
    ['not a url', /not valid/],
  ])('rejects %s', (url, message) => {
    expect(() => validateTargetUrl(url, strict)).toThrow(message);
  });

  it('allows http and allowlisted private hosts when configured', () => {
    const local = { allowHttp: true, allowedPrivateHosts: ['127.0.0.1'] };
    expect(validateTargetUrl('http://127.0.0.1:4000/ok', local).port).toBe('4000');
  });
});

describe('createGuardedLookup', () => {
  const resolve = (lookup: ReturnType<typeof createGuardedLookup>, host: string) =>
    new Promise<{ error: NodeJS.ErrnoException | null; address: unknown }>((done) => {
      lookup(host, { family: 0 }, (error, address) => done({ error, address }));
    });

  it('blocks hostnames that resolve to private addresses', async () => {
    const { error } = await resolve(createGuardedLookup(strict), 'localhost');
    expect(error?.code).toBe('EBLOCKED');
  });

  it('lets allowlisted hostnames through', async () => {
    const lookup = createGuardedLookup({ allowHttp: true, allowedPrivateHosts: ['localhost'] });
    const { error, address } = await resolve(lookup, 'localhost');
    expect(error).toBeNull();
    expect(typeof address).toBe('string');
  });
});
