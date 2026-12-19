import { afterEach, describe, expect, it, vi } from 'vitest';
import { motionVector, newDie, resizeDice, rollDice, shakeDetector } from '../src/dice';

describe('骰盅', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('生成 1 到 6 点，跳过无法均分的随机字节', () => {
    const bytes = [252, 255, 0, 1, 2, 3, 4, 251];
    vi.stubGlobal('crypto', { getRandomValues: (data: Uint8Array) => { data[0] = bytes.shift()!; } });
    expect(Array.from({ length: 6 }, newDie).map(d => d.value)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(bytes).toHaveLength(0);
  });

  it('只重摇没有锁的骰子，点数可能与上一次相同', () => {
    const dice = [{ value: 1, locked: true }, { value: 2, locked: false }, { value: 4, locked: true }];
    const roll = rollDice(dice);
    expect(roll[0]).toBe(dice[0]);
    expect(roll[1]).not.toBe(dice[1]);
    expect(roll[2]).toBe(dice[2]);
  });

  it('从最后一颗未锁定的骰子开始减少，保留已锁的点数', () => {
    const locked = { value: 3, locked: true };
    const before = [newDie(), newDie(), locked];
    const after = resizeDice(before, -1);
    expect(after).toEqual([before[0], locked]);
    expect(resizeDice(after, 1).slice(0, 2)).toEqual(after);
    expect(resizeDice([locked, locked], -1)).toHaveLength(2);
  });

  it('最少 1 颗，最多 9 颗', () => {
    expect(resizeDice([newDie()], -1)).toHaveLength(1);
    expect(resizeDice(Array.from({ length: 9 }, newDie), 1)).toHaveLength(9);
  });
});

describe('晃动手机', () => {
  it('优先使用线性加速度，在读数缺失时尝试含重力的读数', () => {
    const gravity = { x: 1, y: 2, z: 9.8 };
    const linear = { x: 0, y: 0, z: 0 };
    const sample = (acceleration: unknown, accelerationIncludingGravity: unknown) =>
      motionVector({ acceleration, accelerationIncludingGravity } as DeviceMotionEvent);
    expect(sample(linear, gravity)).toEqual(linear);
    expect(sample({ x: null, y: 0, z: 0 }, gravity)).toEqual(gravity);
    expect(sample(null, null)).toBeUndefined();
  });

  it('忽略小幅移动、单次碰撞和过于密集的采样', () => {
    const detect = shakeDetector();
    const sample = (y: number, t: number) => detect({ x: 0, y, z: 0 }, t);
    expect([sample(0, 0), sample(3, 80), sample(-20, 160), sample(20, 175), sample(0, 800)]).toEqual(
      [false, false, false, false, false],
    );
  });

  it('一段连续晃动只触发一次，停下后能再次摇动', () => {
    const detect = shakeDetector();
    const times = [0, 70, 160, 240, 320, 415, 500, 610, 730, 850, 950, 1550, 1650];
    expect(times.filter((t, i) => detect({ x: i % 2 ? 14 : -14, y: 0, z: 0 }, t))).toEqual([160, 1650]);
  });
});
