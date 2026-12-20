import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { verify } from '../domain/signature.js';

// Local demo receiver. Each route simulates a different downstream behaviour:
//   /ok            always 200
//   /flaky         503 for the first FLAKY_FAILURES deliveries of each event id, then 200
//   /slow          sleeps SLOW_MS before answering (exceeds short endpoint timeouts)
//   /rate-limited  429 with Retry-After: 2 on the first attempt per event id, then 200
//   /gone          410 (not retryable)
// Signatures are verified when RECEIVER_SECRET is set.

const port = Number(process.env['RECEIVER_PORT'] ?? 4000);
const secret = process.env['RECEIVER_SECRET'];
const flakyFailures = Number(process.env['FLAKY_FAILURES'] ?? 2);
const slowMs = Number(process.env['SLOW_MS'] ?? 15_000);

const seen = new Map<string, number>();
const received: Array<{ path: string; id: string; type: string; at: string }> = [];

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

const handle = async (request: IncomingMessage, response: ServerResponse) => {
  const path = request.url ?? '/';
  if (request.method === 'GET' && path === '/received') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(received));
    return;
  }

  const body = await readBody(request);
  const header = (name: string) => {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  if (secret) {
    const result = verify(
      secret,
      {
        'webhook-id': header('webhook-id'),
        'webhook-timestamp': header('webhook-timestamp'),
        'webhook-signature': header('webhook-signature'),
      },
      body,
      300,
    );
    if (!result.ok) {
      response.statusCode = 401;
      response.end(result.reason);
      return;
    }
  }

  const id = header('webhook-id') ?? 'unknown';
  const key = `${path}:${id}`;
  const count = (seen.get(key) ?? 0) + 1;
  seen.set(key, count);
  const type = (() => {
    try {
      return String((JSON.parse(body.toString()) as { type?: unknown }).type);
    } catch {
      return 'invalid';
    }
  })();

  const reply = (status: number, headers: Record<string, string> = {}) => {
    for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
    response.statusCode = status;
    if (status < 300) received.push({ path, id, type, at: new Date().toISOString() });
    response.end(JSON.stringify({ status, attempt: count }));
  };

  switch (path) {
    case '/ok':
      return reply(200);
    case '/flaky':
      return reply(count <= flakyFailures ? 503 : 200);
    case '/rate-limited':
      return count === 1 ? reply(429, { 'retry-after': '2' }) : reply(200);
    case '/slow':
      await new Promise((resolve) => setTimeout(resolve, slowMs));
      return reply(200);
    case '/gone':
      return reply(410);
    default:
      return reply(404);
  }
};

createServer((request, response) => void handle(request, response)).listen(port, () => {
  console.log(`demo receiver listening on http://localhost:${String(port)}`);
});
