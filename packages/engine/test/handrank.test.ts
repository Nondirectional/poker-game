import { describe, it, expect } from 'vitest';
import { eval5, evalBest, describeHand, categoryOf, HandValue } from '../src/handrank';
import { FULL_DECK } from '../src/cards';

const v = (s: string): HandValue => eval5(s.split(' '));

describe('eval5 categories', () => {
  it('royal flush', () => {
    expect(describeHand(v('As Ks Qs Js Ts'))).toBe('皇家同花顺');
  });
  it('straight flush', () => {
    expect(categoryOf(v('9h 8h 7h 6h 5h'))).toBe(8);
    expect(describeHand(v('9h 8h 7h 6h 5h'))).toBe('9 高的同花顺');
  });
  it('wheel straight', () => {
    expect(categoryOf(v('Ah 2d 3c 4s 5h'))).toBe(4);
    expect(describeHand(v('Ah 2d 3c 4s 5h'))).toBe('5 高的顺子');
  });
  it('quads', () => {
    expect(describeHand(v('9c 9d 9h 9s 2c'))).toBe('9 四条');
  });
  it('full house', () => {
    expect(describeHand(v('3c 3d 3h 2c 2d'))).toBe('3 带 2 葫芦');
  });
  it('flush', () => {
    expect(describeHand(v('Ah Jh 8h 5h 2h'))).toBe('A 高的同花');
  });
  it('straight beats trips', () => {
    expect(v('5c 6d 7h 8s 9c')).toBeGreaterThan(v('Qc Qd Qh 2s 3c'));
  });
  it('two pair ordering', () => {
    expect(v('Ac Ad Kc Kd 2c')).toBeGreaterThan(v('Ah As Qc Qd Kc'));
  });
  it('kicker decides', () => {
    expect(v('Ac Ad Kc 4d 2c')).toBeGreaterThan(v('Ah As Qc 4d 2c'));
    expect(v('Ac Ad Kc 4d 3c')).toBeGreaterThan(v('Ah As Kc 4d 2c'));
  });
  it('high card', () => {
    expect(describeHand(v('Ah Qd 9c 5s 2h'))).toBe('A 高牌');
  });
});

describe('evalBest', () => {
  it('picks best 5 of 7', () => {
    const d = evalBest('As Ks Qs Js Ts 2d 3c'.split(' '));
    expect(d.category).toBe(8);
    expect(d.best5.sort()).toEqual(['Js', 'Ks', 'Qs', 'Ts', 'As'].sort());
  });
  it('board plays (wheel on board)', () => {
    const d = evalBest('Ah 2d 3c 4s 5h 9c 9d'.split(' '));
    expect(d.category).toBe(4);
  });
  it('board pair + hole pair = two pair', () => {
    const d = evalBest('9c 9d Ah 2d 7c 8c 3c'.split(' '));
    expect(d.category).toBe(1);
  });
  it('board pair + hole pair = two pair', () => {
    const d = evalBest('9c 9d Ah Ad 7c 8c 3c'.split(' '));
    expect(d.category).toBe(2);
    expect(d.ranks.slice(0, 2)).toEqual([14, 9]);
  });
  it('flush with 5 clubs beats pair', () => {
    const d = evalBest('9c 9d Ac 7c 8c 3c 2d'.split(' '));
    expect(d.category).toBe(5);
  });
  it('4 hearts is not a flush', () => {
    const d = evalBest('Ah 7h 8h 3h 2d Kc Qd'.split(' '));
    expect(d.category).toBe(0);
  });
  it('6-card best', () => {
    const d = evalBest('Ah Ad Kc 7c 2d 2c'.split(' '));
    expect(d.category).toBe(2);
  });
});

describe('exhaustive 5-card check', () => {
  it('all 52 cards are valid and distinct', () => {
    expect(new Set(FULL_DECK).size).toBe(52);
  });
});

import { createEvaluator } from '../src/handrank';
import { cardIndex } from '../src/cards';

describe('fast evaluator agrees with reference', () => {
  const fe = createEvaluator();
  const toIdx = (s: string): number[] => s.split(' ').map(cardIndex);
  it('known hands', () => {
    const cases: Array<[string, number]> = [
      ['As Ks Qs Js Ts', 8],
      ['9h 8h 7h 6h 5h', 8],
      ['Ah 2d 3c 4s 5h', 4],
      ['9c 9d 9h 9s 2c', 7],
      ['3c 3d 3h 2c 2d', 6],
      ['Ah Jh 8h 5h 2h', 5],
      ['5c 6d 7h 8s 9c', 4],
      ['Qc Qd Qh 2s 3c', 3],
      ['Ac Ad Kc Kd 2c', 2],
      ['Ah As Qc Qd Kc', 2],
      ['Ac Ad Kc 4d 2c', 1],
      ['Ah Qd 9c 5s 2h', 0],
    ];
    for (const [s, cat] of cases) {
      const ref = eval5(s.split(' '));
      const fast = fe.eval5(toIdx(s));
      expect(fast, s).toBe(ref);
      expect(categoryOf(fast)).toBe(cat);
    }
  });
  it('random 7-card hands match reference', () => {
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const deck = Array.from({ length: 52 }, (_, i) => i);
    for (let t = 0; t < 3000; t++) {
      const cards: number[] = [];
      const pool = deck.slice();
      for (let k = 0; k < 7; k++) cards.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]!);
      const names = cards.map((i) => '23456789TJQKA'[Math.floor(i / 4)]! + 'shdc'[i % 4]!);
      const ref = evalBest(names).value;
      expect(fe.eval7(cards), names.join(' ')).toBe(ref);
    }
  });
});

import { estimateEquity, preflopStrength, handLabel } from '../src/equity';
import { createRng } from '../src/rng';

describe('equity', () => {
  it('AA vs 1 is ~85%, vs 4 is ~60%', () => {
    const aa1 = estimateEquity(['Ah', 'Ad'], [], 1, { iterations: 1500, rng: createRng(1) });
    const aa4 = estimateEquity(['Ah', 'Ad'], [], 4, { iterations: 1500, rng: createRng(2) });
    expect(aa1).toBeGreaterThan(0.78);
    expect(aa1).toBeLessThan(0.90);
    expect(aa4).toBeGreaterThan(0.52);
    expect(aa4).toBeLessThan(0.68);
  });
  it('72o is trash', () => {
    const v = estimateEquity(['7h', '2d'], [], 1, { iterations: 1500, rng: createRng(3) });
    expect(v).toBeLessThan(0.40);
  });
  it('set on flop is strong', () => {
    const v = estimateEquity(['9h', '9d'], ['9c', 'Ks', '2h'], 2, { iterations: 1500, rng: createRng(4) });
    expect(v).toBeGreaterThan(0.85);
  });
  it('nut flush draw + 2 overcards vs 1', () => {
    const v = estimateEquity(['Ah', 'Kh'], ['Jh', '7h', '2c'], 1, { iterations: 1500, rng: createRng(5) });
    expect(v).toBeGreaterThan(0.65);
    expect(v).toBeLessThan(0.80);
  });
  it('labels', () => {
    expect(handLabel('As', 'Ks')).toBe('AKs');
    expect(handLabel('Td', '9c')).toBe('T9o');
    expect(handLabel('2h', '2d')).toBe('22');
  });
  it('preflopStrength ordering', () => {
    expect(preflopStrength('Ah', 'Ad')).toBeGreaterThan(preflopStrength('Kh', 'Qd'));
    expect(preflopStrength('Kh', 'Qd')).toBeGreaterThan(preflopStrength('7h', '2d'));
  });
});
