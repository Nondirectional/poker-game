import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import type { ClientMsg, ServerMsg } from '@poker/protocol';
import { describe, expect, it, afterEach, vi } from 'vitest';

process.env.DB_PATH = ':memory:';
const { openSession, sessionStats } = await import('../src/sessions');

class Connection extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  messages: ServerMsg[] = [];
  close = vi.fn();
  constructor() {
    super();
    openSession(this as unknown as WebSocket);
  }
  send(data: string) { this.messages.push(JSON.parse(data)); }
  request(msg: ClientMsg) { this.emit('message', JSON.stringify(msg)); }
  last<T extends ServerMsg['type']>(type: T) {
    const msg = this.messages.findLast(m => m.type === type);
    if (!msg) throw Error('Missing ' + type);
    return msg as Extract<ServerMsg, { type: T }>;
  }
}

const profile = { name: '玩家', avatar: '🐶' };
const clients: Connection[] = [];
function connect() {
  const c = new Connection();
  clients.push(c);
  return c;
}
afterEach(() => {
  for (const client of clients.splice(0)) client.emit('close');
  expect(sessionStats().sessions).toBe(0);
});

describe('WebSocket 连接归属', () => {
  it('重连后能准备，轮到自己时再接管连接，旧连接关闭不影响出牌', () => {
    const a = connect();
    a.request({ type: 'create_room', ...profile });
    const { playerId, code, resumeKey } = a.last('joined');
    const resume = { type: 'reconnect', ...profile, code, playerId, resumeKey } as const;
    a.request({ type: 'sit', seat: 0 });
    const b = connect();
    b.request({ type: 'join_room', ...profile, code });
    b.request({ type: 'sit', seat: 1 });
    expect(JSON.stringify(b.messages)).not.toContain(resumeKey);
    b.request({ type: 'add_bot', seat: 2, style: 'tag', difficulty: 'easy' });
    expect(b.last('error').message).toContain('房主');
    a.emit('close');
    const next = connect();
    next.request(resume);
    next.request({ type: 'start_hand' });
    expect(b.last('room_state').room.players[0]).toMatchObject({ ready: true, connected: true });
    b.request({ type: 'start_hand' });
    expect(next.last('room_state').room.handInProgress).toBe(true);
    if (b.last('game_state').state.legal) b.request({ type: 'act', move: { type: 'call' } });
    const original = next.last('game_state').state;
    expect(original.legal).toBeTruthy();
    const newer = connect();
    newer.request(resume);
    expect(next.close).toHaveBeenCalledWith(4001, expect.any(String));
    next.emit('close');
    expect(sessionStats().sessions).toBe(2);
    expect(newer.last('game_state').state.seats[0]?.cards).toEqual(original.seats[0]?.cards);
    newer.request({ type: 'act', move: { type: original.legal!.canCheck ? 'check' : 'call' } });
    expect(b.last('action_log').seat).toBe(0);
    newer.emit('close');
    expect(b.last('room_state').room.players[0]?.connected).toBe(false);
  });

  it('登录座位必须同时验证重连凭证和账号，验证失败不改变原连接', () => {
    const owner = connect();
    owner.request({ type: 'login', username: 'session_owner', password: 'demo-pass' });
    const { token } = owner.last('auth_ok');
    owner.request({ type: 'create_room', ...profile });
    const { code, playerId, resumeKey } = owner.last('joined');
    const resume = { type: 'reconnect', ...profile, code, playerId, resumeKey } as const;
    const second = connect();
    second.request(resume);
    second.request({ ...resume, token, resumeKey: '' });
    expect(second.messages.filter(m => m.type === 'reconnect_failed')).toHaveLength(2);
    expect(second.messages.some(m => m.type === 'game_state')).toBe(false);
    expect(owner.close).not.toHaveBeenCalled();
    owner.request({ type: 'sit', seat: 0 });
    second.request({ ...resume, token });
    expect(second.last('game_state').state.seats[0]?.isYou).toBe(true);
  });
});
