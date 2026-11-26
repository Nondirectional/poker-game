import { describe, it, expect } from 'vitest';

process.env.DB_PATH = ':memory:';
await import('../src/config');

const { Room } = await import('../src/room');
const { config } = await import('../src/config');

type Occupant = { player: { id: string; name: string; stack: number; isBot: boolean }; handStart: number | null; userId: string | null };

describe('机器人自动补码', () => {
  function roomWithBots() {
    const room = new Room('r-bot', 'BT0001', () => {});
    room.join('me', '我', '🃏');
    room.sit('me', 0);
    room.addBot(1, 'tag', 'easy');
    room.addBot(2, 'maniac', 'easy');
    const occupants = (room as unknown as { occupants: (Occupant | null)[] }).occupants;
    return { room, occupants };
  }

  it('筹码不足大盲的机器人被补回起始筹码；筹码充足的不动；真人永远不自动补', () => {
    const { room, occupants } = roomWithBots();
    occupants[1]!.player.stack = 0; // bot A 输光
    occupants[2]!.player.stack = 15; // bot B 只剩 15 < 大盲 20
    const me = occupants[0]!;
    // 真人也输光
    me.player.stack = 0;
    (room as unknown as { botsRebuy: () => void }).botsRebuy();
    expect(occupants[1]!.player.stack).toBe(config.startingStack);
    expect(occupants[2]!.player.stack).toBe(config.startingStack);
    expect(me.player.stack).toBe(0);
  });

  it('筹码 ≥ 大盲的机器人不会被补码', () => {
    const { room, occupants } = roomWithBots();
    occupants[1]!.player.stack = 20; // 恰好等于大盲
    (room as unknown as { botsRebuy: () => void }).botsRebuy();
    expect(occupants[1]!.player.stack).toBe(20);
  });

  it('补码通过牌局记录告知（不进聊天框）', () => {
    const { room, occupants } = roomWithBots();
    const got: string[] = [];
    const chats: string[] = [];
    room.attach('me', (m) => {
      if (m.type === 'action_log') got.push(m.text);
      if (m.type === 'chat') chats.push(m.text);
    });
    occupants[1]!.player.stack = 0;
    (room as unknown as { botsRebuy: () => void }).botsRebuy();
    expect(got.some((t) => t.includes(occupants[1]!.player.name) && t.includes('自动补码'))).toBe(true);
    expect(chats).toHaveLength(0);
  });

  it('真实手牌结束后触发：机器人输光 → 自动补回', () => {
    const { room, occupants } = roomWithBots();
    // 把盲注调成和起始筹码一样大，一手就能把输家清空
    room.setBlinds('me', config.startingStack, config.startingStack);
    room.attach('me', () => {});
    room.ready('me');
    const h = (room as unknown as { hand: { isComplete: boolean; players: { stack: number }[] } }).hand;
    expect(h).not.toBeNull();
    // 等到这手结束（机器人先行动会自动出招；我方轮到时由测试代打）
    return new Promise<void>((resolve) => {
      const tick = () => {
        const hh = (room as unknown as { hand: { isComplete: boolean; actionSeat: number | null } | null }).hand;
        if (!hh || hh.isComplete) {
          const bot = occupants[1]!;
          expect(bot.player.stack).toBeGreaterThanOrEqual(0);
          // 无论输赢，结束后机器人都应该 ≥ 大盲（输光的话已被补回）
          expect(bot.player.stack).toBeGreaterThanOrEqual(config.startingStack);
          resolve();
          return;
        }
        if (hh.actionSeat === 0) {
          try {
            room.act('me', { type: 'call' });
          } catch {
            /* 还没轮到 */
          }
        }
        setTimeout(tick, 20);
      };
      tick();
    });
  });
});
