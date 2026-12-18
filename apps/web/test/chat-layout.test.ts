import { describe, expect, it } from 'vitest';
import { bubbleSpace } from '../src/chat-layout';

const table = { left: 40, right: 840, top: 60, bottom: 600 };
const avatar = (x: number, y: number) => ({ left: x - 28, right: x + 28, top: y - 28, bottom: y + 28 });

describe('头像上方的聊天气泡', () => {
  it('左右边缘的气泡只向桌内延伸，保留箭头位置', () => {
    expect(bubbleSpace(avatar(72, 200), [], table, false).left).toBe(26);
    expect(bubbleSpace(avatar(808, 200), [], table, false).right).toBe(26);
  });

  it('相邻玩家同时发言时在中间留出间隙', () => {
    const a = avatar(240, 200);
    const b = avatar(370, 208);
    const one = bubbleSpace(a, [a, b], table, false);
    const two = bubbleSpace(b, [a, b], table, false);
    expect(240 + one.right).toBeLessThan(370 - two.left);
  });

  it('避开上方的头像和底池，忽略下方的玩家', () => {
    const me = avatar(400, 440);
    const pot = { left: 310, right: 355, top: 365, bottom: 391 };
    const space = bubbleSpace(me, [avatar(479, 360), avatar(380, 550)], table, false, pot);
    expect(space).toEqual({ left: 39, right: 45 });
  });

  it('紧凑预览可以使用两行气泡才会占用的空间', () => {
    const me = avatar(300, 350);
    const above = avatar(380, 250);
    expect(bubbleSpace(me, [above], table, true).right).toBeGreaterThan(bubbleSpace(me, [above], table, false).right);
  });
});
