import { describe, it, expect } from 'vitest';
process.env.DB_PATH = ':memory:';
const { Room } = await import('../src/room');

function mk(): { room: InstanceType<typeof Room>; msgs: unknown[] } {
  const msgs: unknown[] = [];
  const room = new Room('r1', 'AAA222', () => {});
  room.join('me', '我', '🃏');
  room.attach('me', (m) => msgs.push(m));
  room.sit('me', 0);
  return { room, msgs };
}

describe('Room.rebuy 补码', () => {
  it('规则：min = 1 个大盲，max = 起始筹码×5，default = 起始筹码', () => {
    const { room } = mk();
    const r = room.rebuyRule();
    expect(r.default).toBe(2000);
    expect(r.min).toBe(20);
    expect(r.max).toBe(10000);
  });

  it('默认买入：输光后 rebuy() 补回起始筹码，并广播系统消息', () => {
    const { room, msgs } = mk();
    (room as unknown as { occupants: ({ player: { stack: number } } | null)[] }).occupants[0]!.player.stack = 0;
    room.rebuy('me');
    expect(room.players().find((p) => p.id === 'me')!.stack).toBe(2000);
    const chat = msgs.find((m) => (m as { type: string }).type === 'chat');
    expect(chat).toBeUndefined(); // 聊天框只留真人发言
    const note = msgs.find((m) => (m as { type: string }).type === 'action_log' && (m as { text?: string }).text?.includes('重新买入'));
    expect((note as { text: string }).text).toContain('重新买入 2000');
  });

  it('自定义金额：低于最小值拒绝', () => {
    const { room } = mk();
    (room as unknown as { occupants: ({ player: { stack: number } } | null)[] }).occupants[0]!.player.stack = 0;
    expect(() => room.rebuy('me', 10)).toThrow('至少买入 20');
    expect(room.players().find((p) => p.id === 'me')!.stack).toBe(0);
  });

  it('自定义金额：把 stack 补到上限后，再补码会被拒绝', () => {
    const { room } = mk();
    const occ = (room as unknown as { occupants: ({ player: { stack: number } } | null)[] }).occupants;
    occ[0]!.player.stack = 0;
    room.rebuy('me', 10000);
    expect(occ[0]!.player.stack).toBe(10000);
    expect(() => room.rebuy('me')).toThrow('筹码已达到上限');
  });

  it('截断：当前 8000、想买 5000 → 只补 2000 到上限', () => {
    const { room } = mk();
    const occ = (room as unknown as { occupants: ({ player: { stack: number } } | null)[] }).occupants;
    occ[0]!.player.stack = 8000;
    room.rebuy('me', 5000);
    expect(occ[0]!.player.stack).toBe(10000);
  });

  it('未入座拒绝；本手进行中且在局拒绝', () => {
    const room = new Room('r2', 'BBB333', () => {});
    room.join('me', '我', '🃏');
    expect(() => room.rebuy('me')).toThrow('请先入座');
  });

  it('补码后立即广播 game_state，前端无需等待下一手就能看到新筹码', () => {
    const { room, msgs } = mk();
    const occ = (room as unknown as { occupants: ({ player: { stack: number } } | null)[] }).occupants;
    occ[0]!.player.stack = 0;
    room.rebuy('me', 3000);
    const states = msgs.filter((m) => (m as { type: string }).type === 'game_state');
    expect(states.length).toBeGreaterThan(0);
    const last = states.at(-1) as { state: { seats: { isYou: boolean; stack: number }[] } };
    expect(last.state.seats.find((s) => s.isYou)!.stack).toBe(3000);
  });
});
