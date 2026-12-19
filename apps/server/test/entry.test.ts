import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntry } from '../src/entry';

const options = { password: 'Tide123', timeoutMs: 2400 };

function setup() {
  const entry = createEntry(options);

  async function request(id?: string, text = options.password) {
    const req = Object.assign(Readable.from([Buffer.from(text)]), {
      method: id ? 'POST' : 'GET',
      headers: { 'x-entry-attempt': id },
    });
    const res = {
      setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), end: vi.fn(),
    };
    await entry.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    const [status, headers] = res.writeHead.mock.calls[0]!;
    return { status, headers, body: res.end.mock.calls[0]![0] };
  }

  const begin = async () => JSON.parse((await request()).body);
  const allowed = (cookie: string) => entry.allowed({ headers: { cookie } } as IncomingMessage);
  return { begin, request, allowed };
}

describe('首页彩蛋', () => {
  afterEach(() => vi.restoreAllMocks());

  it('仅返回长度、时限和本次凭据，口令正确才允许访问游戏', async () => {
    const { begin, request, allowed } = setup();
    const attempt = await begin();
    expect(attempt).toEqual({ id: expect.any(String), length: 7, timeoutMs: 2400 });
    expect(allowed('entry=1')).toBe(false);
    const { status, headers } = await request(attempt.id);
    expect(status).toBe(204);
    const cookie = headers['Set-Cookie'].split(';')[0];
    expect(allowed('other=1; ' + cookie)).toBe(true);
    expect(setup().allowed(cookie)).toBe(false);
    expect((await request(attempt.id)).status).toBe(403);
  });

  it.each(['tide123', 'Tide', 'Tide1234', ''])('输错 %s 后必须重新开始', async wrong => {
    const { begin, request } = setup();
    const { id } = await begin();
    expect((await request(id, wrong)).status).toBe(403);
    expect((await request(id)).status).toBe(403);
    expect((await request((await begin()).id)).status).toBe(204);
  });

  it('独立计算每次输入时限，到期后即使口令正确也不能通过', async () => {
    const { begin, request } = setup();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const a = await begin();
    clock.mockReturnValue(1001);
    const b = await begin();
    clock.mockReturnValue(3400);
    expect((await request(a.id)).status).toBe(403);
    expect((await request(b.id)).status).toBe(204);
  });
});
