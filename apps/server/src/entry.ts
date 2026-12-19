import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** 首次输入时领取一次性凭据。过期时间由服务端记录，不接受客户端上报的用时。 */
export function createEntry({ password, timeoutMs }: { password: string; timeoutMs: number }) {
  const expected = Buffer.from(password);
  const attempts = new Map<string, number>();
  const cookie = 'entry=' + randomBytes(32).toString('hex');

  function begin() {
    const now = Date.now();
    // 有人只输一半就离开时，也要限制尚未验证的凭据数。
    for (const [id, deadline] of attempts) {
      if (deadline > now && attempts.size < 1024) break;
      attempts.delete(id);
    }
    const id = randomBytes(16).toString('hex');
    attempts.set(id, now + timeoutMs);
    return { id, timeoutMs, length: password.length };
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(begin()));
      return;
    }

    const id = req.headers['x-entry-attempt'];
    const deadline = typeof id === 'string' ? attempts.get(id) : undefined;
    if (req.method !== 'POST' || typeof id !== 'string' || !deadline) {
      res.writeHead(403).end();
      return;
    }
    attempts.delete(id);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > expected.length) {
        res.writeHead(403).end();
        return;
      }
      chunks.push(chunk);
    }
    if (Date.now() >= deadline || size !== expected.length || !timingSafeEqual(Buffer.concat(chunks), expected)) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(204, { 'Set-Cookie': cookie + '; HttpOnly; SameSite=Strict; Path=/' }).end();
  }

  function allowed(req: IncomingMessage) {
    return req.headers.cookie?.split(';').some(part => part.trim() === cookie) ?? false;
  }

  return { handle, allowed };
}
