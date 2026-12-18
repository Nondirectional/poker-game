import { describe, it, expect } from 'vitest';
import {
  handClassOf,
  classCombos,
  comboAlive,
  parseRange,
  rangeWidth,
  mergeRanges,
  scaleRange,
  estimateEquityVsRanges,
  type Range,
} from '../src/range';
import { createRng } from '../src/rng';
import { cardIndex } from '../src/cards';

const opts = (seed: number, iterations = 2000): { iterations: number; rng: ReturnType<typeof createRng> } => ({
  iterations,
  rng: createRng(seed),
});

/** 范围内全部组合数（含权重） */
const combosOf = (r: Range): number => {
  let n = 0;
  for (const [cls, w] of r) n += classCombos(cls) * w;
  return n;
};

describe('handClassOf', () => {
  it('对子 / 同花 / 不同花', () => {
    expect(handClassOf('7c', '7d')).toBe('77');
    expect(handClassOf('As', 'Ks')).toBe('AKs');
    expect(handClassOf('As', 'Kd')).toBe('AKo');
  });

  it('高张在前（与入参顺序、花色无关）', () => {
    expect(handClassOf('Ks', 'As')).toBe('AKs');
    expect(handClassOf('Td', '2h')).toBe('T2o');
    expect(handClassOf('2h', 'Td')).toBe('T2o');
    expect(handClassOf('9h', 'Th')).toBe('T9s');
  });

  it('非法/重复牌抛错', () => {
    expect(() => handClassOf('As', 'As')).toThrow();
    expect(() => handClassOf('Xs', 'Kd')).toThrow();
  });
});

describe('classCombos', () => {
  it('对子 6 / 同花 4 / 不同花 12，非法类别 0', () => {
    expect(classCombos('AA')).toBe(6);
    expect(classCombos('AKs')).toBe(4);
    expect(classCombos('AKo')).toBe(12);
    expect(classCombos('AXs')).toBe(0);
  });
});

describe('comboAlive', () => {
  it('支持 Set<number> 与字符串数组两种 dead', () => {
    expect(comboAlive('Kh', 'Kd', ['As'])).toBe(true);
    expect(comboAlive('As', 'Ks', ['As'])).toBe(false);
    const dead = new Set<number>([cardIndex('As'), cardIndex('Kd')]);
    expect(comboAlive('As', 'Ks', dead)).toBe(false);
    expect(comboAlive('Kh', 'Qh', dead)).toBe(true);
  });

  it('同一张牌不算有效组合', () => {
    expect(comboAlive('As', 'As', [])).toBe(false);
  });
});

describe('parseRange', () => {
  it('22+ 是 13 个对子 × 6 = 78 种组合', () => {
    const r = parseRange('22+');
    expect(r.size).toBe(13);
    expect(combosOf(r)).toBe(78);
    expect(r.get('22')).toBe(1);
    expect(r.get('AA')).toBe(1);
    expect(r.has('AKs')).toBe(false);
  });

  it('any / random 覆盖全部 169 类，宽度 ≈ 1', () => {
    const any = parseRange('any');
    expect(any.size).toBe(169);
    expect(rangeWidth(any)).toBeCloseTo(1, 10);
    expect(parseRange('RANDOM').size).toBe(169);
  });

  it('空字符串 => 空范围', () => {
    expect(parseRange('').size).toBe(0);
    expect(parseRange('   ,;  ').size).toBe(0);
    expect(rangeWidth(parseRange(''))).toBe(0);
  });

  it('区间 + 加号混写', () => {
    const r = parseRange('ATo+, KQs, 99-77');
    for (const cls of ['ATo', 'AJo', 'AQo', 'AKo', 'KQs', '99', '88', '77']) {
      expect(r.get(cls)).toBe(1);
    }
    for (const cls of ['ATs', 'KQo', 'TT', 'QQ', 'A9o', '76s']) {
      expect(r.has(cls)).toBe(false);
    }
    // 4 个 ATo+ 不同花 + KQs + 3 个对子
    expect(r.size).toBe(8);
  });

  it('同花/不同花加号与反向区间', () => {
    const r = parseRange('a2s+, K9o-KQo, QQ-99');
    expect(r.has('A2s')).toBe(true);
    expect(r.has('AKs')).toBe(true);
    expect(r.has('A2o')).toBe(false);
    expect(r.has('K9o')).toBe(true);
    expect(r.has('KQo')).toBe(true);
    expect(r.has('QQ')).toBe(true);
    expect(r.has('JJ')).toBe(true);
    expect(r.has('99')).toBe(true);
    expect(r.has('88')).toBe(false);
  });

  it('忽略未知 token', () => {
    const r = parseRange('AA, ZZs, 2x, 42s++');
    expect(r.size).toBe(1);
    expect(r.get('AA')).toBe(1);
  });
});

describe('rangeWidth', () => {
  it('AA ≈ 6/1326，AA,KK ≈ 12/1326', () => {
    expect(rangeWidth(parseRange('AA'))).toBeCloseTo(6 / 1326, 12);
    expect(rangeWidth(parseRange('AA,KK'))).toBeCloseTo(12 / 1326, 12);
  });

  it('权重按比例折算', () => {
    const half = scaleRange(parseRange('AA'), 0.5);
    expect(rangeWidth(half)).toBeCloseTo(3 / 1326, 12);
  });
});

describe('mergeRanges / scaleRange', () => {
  it('mergeRanges 取 max(a, b*weightB)', () => {
    const a = scaleRange(parseRange('AA'), 0.5); // AA: 0.5
    const b = parseRange('AA,KK'); // AA: 1, KK: 1
    const m = mergeRanges(a, b, 0.4);
    expect(m.get('AA')).toBeCloseTo(0.5, 12);
    expect(m.get('KK')).toBeCloseTo(0.4, 12);
    // 不修改入参
    expect(a.get('AA')).toBeCloseTo(0.5, 12);
    expect(b.get('KK')).toBe(1);
  });

  it('mergeRanges 默认 weightB = 1', () => {
    const m = mergeRanges(new Map([['AA', 0.2]]), parseRange('KK'));
    expect(m.get('AA')).toBeCloseTo(0.2, 12);
    expect(m.get('KK')).toBe(1);
  });

  it('scaleRange 乘以 k 并截断到 [0,1]', () => {
    const r: Range = new Map([
      ['AA', 1],
      ['KK', 0.8],
      ['QQ', 0.3],
    ]);
    const s = scaleRange(r, 0.5);
    expect(s.get('AA')).toBeCloseTo(0.5, 12);
    expect(s.get('KK')).toBeCloseTo(0.4, 12);
    expect(s.get('QQ')).toBeCloseTo(0.15, 12);
    expect(scaleRange(r, 4).get('AA')).toBe(1);
    expect(scaleRange(r, 0).size).toBe(0);
    // 原表不变
    expect(r.get('KK')).toBe(0.8);
  });
});

describe('estimateEquityVsRanges', () => {
  it('按各池合资格对手分配胜率，输主池仍可赢边池', () => {
    const board = ['2c', '5d', '8h', 'Js', 'Qc'];
    const pots = [{ amount: 300, opponents: [0, 1] }, { amount: 800, opponents: [1] }];
    const simulate = (second: string) => estimateEquityVsRanges(
      ['Kh', 'Kd'], board, [parseRange('AA'), parseRange(second)], { ...opts(42, 20), pots },
    );
    expect(simulate('TT')).toBeCloseTo(800 / 1100, 10);
    expect(simulate('KK')).toBeCloseTo(400 / 1100, 10);
    expect(simulate('QQ')).toBe(0);
  });

  it('每抽一张公共牌，可用牌池减少一张', () => {
    const sizes: number[] = [];
    const rng = createRng(42);
    estimateEquityVsRanges(['As', 'Ad'], [], [parseRange('KK')], {
      iterations: 2,
      rng: { ...rng, int(n) { sizes.push(n); return 0; } },
    });
    expect(sizes).toEqual([48, 47, 46, 45, 44, 48, 47, 46, 45, 44]);
  });

  it('AA 翻牌前对 1 个任意对手 > 0.80', () => {
    const eq = estimateEquityVsRanges(['As', 'Ad'], [], [null], opts(7));
    expect(eq).toBeGreaterThan(0.8);
    expect(eq).toBeLessThanOrEqual(1);
  });

  it('AA 对抗只打 AA 的范围：几乎全分池，显著低于对抗随机牌', () => {
    const vsRandom = estimateEquityVsRanges(['As', 'Ad'], [], [null], opts(7));
    const vsAA = estimateEquityVsRanges(['As', 'Ad'], [], [parseRange('AA')], opts(7));
    // 双方同为 AA 时基本分池（1/(1+1) = 0.5），只剩花色同花造成的微小偏移
    expect(vsAA).toBeLessThan(0.5);
    expect(vsAA).toBeLessThan(vsRandom - 0.3);
  });

  it('KK 对抗 AA 范围被严重压制 < 0.25', () => {
    expect(estimateEquityVsRanges(['Kh', 'Kd'], [], [parseRange('AA')], opts(7))).toBeLessThan(0.25);
  });

  it('72o 翻牌前对 1 个任意对手 < 0.45', () => {
    expect(estimateEquityVsRanges(['7c', '2d'], [], [null], opts(7))).toBeLessThan(0.45);
  });

  it('翻牌后：AhKh + Jh 7h 2c 对抗暗三/两对范围低于对抗随机牌', () => {
    const board = ['Jh', '7h', '2c'];
    const vsRandom = estimateEquityVsRanges(['Ah', 'Kh'], board, [null], opts(7));
    const vsStrong = estimateEquityVsRanges(['Ah', 'Kh'], board, [parseRange('JJ,77,22,J7s')], opts(7));
    expect(vsStrong).toBeLessThan(vsRandom);
    expect(vsStrong).toBeLessThan(0.4);
  });

  it('对手越多胜率越低（AA 对 3 个随机对手）', () => {
    const one = estimateEquityVsRanges(['As', 'Ad'], [], [null], opts(11));
    const three = estimateEquityVsRanges(['As', 'Ad'], [], [null, null, null], opts(11));
    expect(three).toBeLessThan(one);
    expect(three).toBeGreaterThan(0.5);
  });

  it('0 个对手 => 1', () => {
    expect(estimateEquityVsRanges(['As', 'Ad'], [], [], opts(5, 50))).toBe(1);
  });

  it('可复现：同种子两次结果完全相同', () => {
    const board = ['Jh', '7h', '2c'];
    const a = estimateEquityVsRanges(['Ah', 'Kh'], board, [parseRange('JJ,77,22,J7s'), parseRange('A2s+,KQo')], opts(3));
    const b = estimateEquityVsRanges(['Ah', 'Kh'], board, [parseRange('JJ,77,22,J7s'), parseRange('A2s+,KQo')], opts(3));
    expect(a).toBe(b);
  });

  it('性能：3 个对手 2000 次迭代 < 3 秒', () => {
    const ranges: (Range | null)[] = [null, parseRange('22+,A2s+,K9s-KQs'), parseRange('AA,KK,AKs,AQo+')];
    const start = Date.now();
    const eq = estimateEquityVsRanges(['Ah', 'Kh'], [], ranges, opts(1, 2000));
    const elapsed = Date.now() - start;
    expect(eq).toBeGreaterThan(0);
    expect(eq).toBeLessThan(1);
    expect(elapsed).toBeLessThan(3000);
  });
});
