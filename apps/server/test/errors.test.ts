import { describe, it, expect } from 'vitest';
import { UserFacingError, isUserFacing } from '../src/errors';

process.env.DB_PATH = ':memory:';

const { Room } = await import('../src/room');

/** 模拟 index.ts 里 onMessage 的分流逻辑 */
function dispatch(fn: () => void): { kind: 'user' | 'internal'; message: string } {
  try {
    fn();
    return { kind: 'user', message: '' };
  } catch (e) {
    if (isUserFacing(e)) return { kind: 'user', message: e.message };
    return { kind: 'internal', message: '服务器内部错误' };
  }
}

describe('业务错误与内部错误的分流', () => {
  const room = new Room('r-err', 'ER0001', () => {});
  room.join('me', '我', '🃏');
  room.join('you', '你', '🐱');
  room.sit('me', 0);
  room.sit('you', 1);
  room.attach('me', () => {});
  room.attach('you', () => {});
  // 两位真人都点了准备，才会开始这一手
  room.ready('me');
  room.ready('you');
  // 此时手牌进行中，me 在局内

  it('手牌未结束时站起 → 用户可见的中文提示，而不是"服务器内部错误"', () => {
    const r = dispatch(() => room.standUp('me'));
    expect(r.kind).toBe('user');
    expect(r.message).toBe('本手牌尚未结束');
  });

  it('手牌未结束时离桌 / 补码 同样是用户可见提示', () => {
    expect(dispatch(() => room.leave('me')).message).toBe('本手牌尚未结束，暂不能离桌');
    expect(dispatch(() => room.rebuy('me')).message).toBe('本手牌尚未结束');
  });

  it('非 UserFacingError 的异常不会被当成业务提示泄露给客户端', () => {
    const r = dispatch(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'x')");
    });
    expect(r.kind).toBe('internal');
    expect(r.message).toBe('服务器内部错误');
  });

  it('UserFacingError 仍是 Error 的子类，name 固定', () => {
    const e = new UserFacingError('x');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('UserFacingError');
    expect(isUserFacing(new Error('plain'))).toBe(false);
  });
});
