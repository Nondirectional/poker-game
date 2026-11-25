import { describe, it, expect } from 'vitest';

process.env.DB_PATH = ':memory:';
// 测试里不连真实大模型：机器人走规则路径，牌局几百毫秒就能跑完
process.env.LLM_NO_AUTH = '0';
process.env.LLM_API_KEY = '';
process.env.BOT_THINK_MIN_MS = '0';
process.env.BOT_THINK_MAX_MS = '1';
await import('../src/config');

const { Room } = await import('../src/room');

type HandLike = { isComplete: boolean; actionSeat: number | null } | null;

describe('聊天框只允许真人发言', () => {
  it('整手牌里机器人不会发出任何 chat 消息', () => {
    const room = new Room('r-chat', 'CH0001', () => {});
    room.join('owner', '房主', '🃏');
    room.sit('owner', 0);
    room.setBlinds('owner', 10, 20);
    room.addBot(1, 'lag', 'normal');
    room.addBot(2, 'maniac', 'normal');
    room.addBot(3, 'calling-station', 'easy');

    const chats: string[] = [];
    room.attach('owner', (m) => {
      if (m.type === 'chat') chats.push(`${m.fromName}: ${m.text}`);
    });

    room.startHand('owner');

    return new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (Date.now() - started > 8000) {
          reject(new Error('牌局未在 8 秒内结束'));
          return;
        }
        const h = (room as unknown as { hand: HandLike }).hand;
        if (!h || h.isComplete) {
          expect(chats).toEqual([]);
          resolve();
          return;
        }
        if (h.actionSeat === 0) {
          try {
            room.act('owner', { type: 'check' });
          } catch {
            try {
              room.act('owner', { type: 'call' });
            } catch {
              /* 还没轮到 */
            }
          }
        }
        setTimeout(tick, 20);
      };
      tick();
    });
  }, 15000);

  it('真人发言仍然照常广播', () => {
    const room = new Room('r-chat2', 'CH0002', () => {});
    room.join('a', '小明', '🃏');
    const got: string[] = [];
    room.attach('a', (m) => {
      if (m.type === 'chat') got.push(m.text);
    });
    room.chat('a', '  这手牌有意思  ');
    expect(got).toEqual(['这手牌有意思']);
  });

  it('系统提示（补码等）不进聊天框', () => {
    const room = new Room('r-chat3', 'CH0003', () => {});
    room.join('a', '小明', '🃏');
    room.sit('a', 0);
    room.rebuy('a', 500);
    const chats: string[] = [];
    const notes: string[] = [];
    room.attach('a', (m) => {
      if (m.type === 'chat') chats.push(m.text);
      if (m.type === 'action_log') notes.push(m.text);
    });
    room.rebuy('a', 500);
    expect(chats).toEqual([]);
    expect(notes.some((t) => t.includes('重新买入'))).toBe(true);
  });
});
