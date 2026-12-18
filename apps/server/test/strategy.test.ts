import { describe, expect, it } from 'vitest';
import { createRng, FULL_DECK, Hand, rangeWidth, type HandPlayerInput } from '@poker/engine';
import type { BotStyle } from '@poker/protocol';
import { decisionContext, observeHand, positionOf } from '../src/bot-context';
import { analyzeHand, drawsOf, riverNuts } from '../src/hand-features';
import { effectiveRaiseLimit, equityOf, ruleFromEquity, type DecisionContext } from '../src/bot';
import { emptyStats, inferRange, type OpponentStats } from '../src/opponents';

function start(stacks: number[], bb = 20) {
  const players: HandPlayerInput[] = stacks.map((stack, seat) => ({ id: String(seat), seat, stack, name: String(seat), isBot: false }));
  const h = new Hand(players, 0, { bb, sb: bb / 2 }, createRng(42));
  h.start();
  return h;
}

const read = (h: Hand, stats = new Map<string, OpponentStats>()) =>
  decisionContext(h, h.current!.seat, stats, () => undefined);

describe('有效底池和位置', () => {
  it('覆盖筹码不改变跟注赔率、推断范围和决策', () => {
    for (const stack of [2000, 10000]) {
      const h = start([stack, 2000, 2000], 200);
      h.act(0, { type: 'allin' });
      h.act(1, { type: 'fold' });
      const ctx = read(h);
      expect(ctx).toMatchObject({ pot: 2300, toCall: 1800, effectiveStack: 1800, potOdds: 1800 / 4100 });
      ctx.hole = ['7c', '2d'];
      const rng = createRng(42);
      const eq = equityOf(ctx, 3000, rng);
      expect(eq).toBeLessThan(0.36);
      for (let i = 0; i < 100; i++) expect(ruleFromEquity(ctx, 'tag', 'normal', eq, rng.next).move.type).toBe('fold');
    }
  });

  it('主池与边池分别保留合资格对手和金额，忽略英雄够不到的第三层', () => {
    const h = start([100, 2000, 500]);
    h.act(0, { type: 'allin' });
    h.act(1, { type: 'allin' });
    const ctx = read(h);
    expect(ctx.pots).toEqual([{ amount: 300, opponents: [0, 1] }, { amount: 800, opponents: [1] }]);
    expect(ctx.potOdds).toBeCloseTo(480 / 1100);
  });

  it('面对短码最多加到对手能匹配的筹码', () => {
    const h = start([2000, 250]);
    expect(effectiveRaiseLimit(read(h))).toBe(250);
    h.act(0, { type: 'call' });
    h.act(1, { type: 'check' });
    h.act(1, { type: 'check' });
    expect(effectiveRaiseLimit(read(h))).toBe(230);
  });

  it('六人桌的首个行动者是前位，单挑庄家在按钮位', () => {
    const h = start(Array(6).fill(2000));
    expect(h.players.map(p => positionOf(h, p.seat))).toEqual(['btn', 'sb', 'bb', 'early', 'middle', 'late']);
    expect(read(start([1000, 1000])).position).toBe('btn');
  });

  it('修改对手底牌不改变决策输入', () => {
    const h = start([2000, 2000, 2000]);
    const before = read(h);
    h.playerAt(1)!.cards = ['As', 'Ad'];
    expect(read(h)).toEqual(before);
  });
});

describe('听牌与牌型', () => {
  const board = ['Jh', 'Th', '2c'];
  it('同一牌面区分空气、两头顺、坚果花加卡顺，重叠补牌不重复计数', () => {
    expect(drawsOf(['7c', '3d'], board)).toMatchObject({ outs: 0, straight: null, flush: null });
    expect(drawsOf(['9s', '8s'], board)).toMatchObject({ outs: 8, straight: 'open' });
    expect(drawsOf(['Ah', 'Kh'], board)).toMatchObject({ outs: 12, straight: 'gutshot', flush: 'nut' });
    expect(drawsOf(['9h', '8h'], board)).toMatchObject({ outs: 15, straight: 'open', flush: 'regular' });
    expect(drawsOf(['Ah', 'Ks'], board).backdoorFlush).toBe(true);
    expect(analyzeHand(['2s', '2d'], board).category).toBe(3);
    expect(analyzeHand(['Jc', '3d'], board).weakKicker).toBe(true);
    expect(analyzeHand(['Ac', 'Ad'], board).overpair).toBe(true);
  });

  it('河牌区分公共坚果、手持坚果和可被超越的牌', () => {
    expect(riverNuts(['2s', '3c'], ['Ah', 'Kh', 'Qh', 'Jh', 'Th'])).toBe('board');
    expect(riverNuts(['Ah', '3c'], ['2s', 'Kh', 'Qh', 'Jh', 'Th'])).toBe('hero');
    expect(riverNuts(['9h', '3c'], ['2s', 'Kh', 'Qh', 'Jh', 'Th'])).toBeNull();
  });

  it('识别双卡顺和 A 两端的边界情况，排除公共听牌和河牌', () => {
    expect(drawsOf(['9c', 'Js'], ['5h', '7d', '8h'])).toMatchObject({ straight: 'double-gutshot', outs: 8 });
    expect(drawsOf(['As', '2d'], ['3h', '4s', 'Kd'])).toMatchObject({ straight: 'gutshot', outs: 4 });
    expect(drawsOf(['5s', '2d'], ['3h', '4s', 'Kd'])).toMatchObject({ straight: 'open', outs: 8 });
    expect(drawsOf(['2c', '7d'], ['Th', 'Js', 'Qd', 'Kh']).outs).toBe(0);
    expect(drawsOf(['Ah', 'Kh'], [...board, '4d', '8s']).outs).toBe(0);
    expect(drawsOf(['Ah', 'Ks'], [...board, '4h', '8s']).nutFlushBlocker).toBe(true);
  });
});

function button() {
  const h = start(Array(6).fill(2000));
  for (let i = 3; i < 6; i++) h.act(i, { type: 'fold' });
  return read(h);
}

function sample(ctx: DecisionContext, style: BotStyle, eq: number, n = 1000) {
  const rng = createRng(42);
  const amounts: number[] = [];
  let calls = 0;
  for (let i = 0; i < n; i++) {
    const { move } = ruleFromEquity(ctx, style, 'hard', eq, rng.next);
    if (move.type === 'raise' || move.type === 'bet') amounts.push(move.amount);
    if (move.type === 'call') calls++;
  }
  return { amounts, calls, bets: amounts.length };
}

describe('策略与画像', () => {
  it('遍历全部起手组合，跟注站更爱跟，松凶比紧凶更宽，疯子也会弃牌', () => {
    const ctx = button();
    function measure(style: BotStyle, position = 'btn') {
      const rng = createRng(42);
      let raises = 0, calls = 0;
      for (const [i, first] of FULL_DECK.entries()) {
        for (const second of FULL_DECK.slice(i + 1)) {
          const input = { ...ctx, hole: [first, second] as [string, string], position };
          for (let j = 0; j < 10; j++) {
            const { move } = ruleFromEquity(input, style, 'normal', 0.5, rng.next);
            if (move.type === 'raise') raises++;
            if (move.type === 'call') calls++;
          }
        }
      }
      return { raises: raises / 13260, calls: calls / 13260 };
    }
    const station = measure('calling-station');
    const tight = measure('tag');
    const loose = measure('lag');
    const maniac = measure('maniac');
    expect(station.calls).toBeGreaterThan(0.4);
    expect(station.raises).toBeLessThan(0.15);
    expect(tight.raises).toBeGreaterThan(measure('tag', 'early').raises);
    expect(tight.raises).toBeLessThan(loose.raises);
    expect(loose.raises).toBeLessThan(maniac.raises);
    expect(maniac.raises + maniac.calls).toBeLessThan(0.95);
    expect(sample({ ...ctx, hole: ['7c', '2d'] }, 'tag', 0.2).bets).toBe(0);
  });

  it('便宜的翻前跟注更偏向同花连张，保留性格差异', () => {
    const h = start([2000, 2000, 2000, 2000]);
    h.act(3, { type: 'raise', amount: 60 });
    const ctx = read(h);
    const suited: DecisionContext = { ...ctx, hole: ['8h', '6h'] };
    const weak: DecisionContext = { ...ctx, hole: ['7h', '2c'] };
    const tight = sample(suited, 'tag', 0.18);
    const loose = sample(suited, 'lag', 0.18);
    expect(tight.calls).toBeGreaterThan(50);
    expect(loose.calls).toBeGreaterThan(tight.calls);
    expect(sample(suited, 'calling-station', 0.18).calls).toBeGreaterThan(loose.calls);
    expect(loose.calls).toBeGreaterThan(2 * sample(weak, 'lag', 0.18).calls);
    expect(loose.bets).toBe(0);
  });

  it('重注、短筹码、再加注和已有全下时不为看翻牌额外跟注', () => {
    const h = start([2000, 2000, 2000, 2000]);
    h.act(3, { type: 'raise', amount: 60 });
    const ctx: DecisionContext = { ...read(h), hole: ['7h', '2c'] };
    const situations = [
      { ...ctx, toCall: 100, currentBet: 100, potOdds: 100 / 230 },
      { ...ctx, effectiveStack: 500 },
      { ...ctx, preflopRaises: 2 },
      { ...ctx, villains: ctx.villains.map((v, i) => ({ ...v, allIn: i === 0 })) },
    ];
    for (const situation of situations) {
      expect(sample(situation, 'calling-station', 0.12).calls).toBe(0);
    }
  });

  it('翻牌小注可用弱对子再看一张，公对、重注和转牌不额外跟注', () => {
    const h = start([2000, 2000]);
    h.act(0, { type: 'raise', amount: 60 });
    h.act(1, { type: 'call' });
    h.act(1, { type: 'bet', amount: 40 });
    const flop: DecisionContext = { ...read(h), board: ['8c', 'Kd', 'Qs'], hole: ['8s', '6h'] };
    const calls = (patch: Partial<DecisionContext>) =>
      sample({ ...flop, ...patch }, 'calling-station', 0.10).calls;
    expect(calls({})).toBeGreaterThan(100);
    expect(calls({ board: ['Qc', 'Kd', 'Qs'] })).toBe(0);
    expect(calls({ villains: flop.villains.map(v => ({
      ...v, actions: [{ seat: v.seat, street: 'flop', action: 'raise', facing: 20, streetTotal: 40 }],
    })) })).toBe(0);
    expect(calls({ street: 'turn', board: [...flop.board, '3s'] })).toBe(0);
    expect(calls({ pot: 240, toCall: 120, currentBet: 120, potOdds: 1 / 3 })).toBe(0);
  });

  it('常规开池、再加注和深筹全下的范围不同，保留顶级牌', () => {
    for (const style of [undefined, 'lag', 'tag'] as const) {
      const range = (streetTotal: number, facing: number) => inferRange({
        actions: [{ street: 'preflop', seat: 1, streetTotal, facing, action: streetTotal === 2000 ? 'allin' : 'raise' }],
        board: [], bb: 20, style,
      });
      const open = range(60, 20);
      expect(open.has('AA') && open.has('AKs')).toBe(true);
      expect(rangeWidth(open)).toBeGreaterThan(rangeWidth(range(180, 60)));
      expect(rangeWidth(open)).toBeGreaterThan(rangeWidth(range(2000, 20)));
    }
  });

  it('同一胜率下组合听牌更主动，对常弃牌的玩家增加半诈唬', () => {
    const ctx: DecisionContext = {
      ...button(), hole: ['Ah', 'Kh'], street: 'flop', board: ['Jh', 'Th', '2c'],
      pot: 200, currentBet: 0, toCall: 0, canCheck: true, canRaise: false, canBet: true, minRaiseTo: 20,
    };
    const draw = sample(ctx, 'lag', 0.25).bets;
    expect(draw).toBeGreaterThan(sample({ ...ctx, hole: ['7c', '3d'] }, 'lag', 0.25).bets + 80);
    const against = (foldRate: number) => sample({ ...ctx, villains: ctx.villains.map(v => ({ ...v, foldRate })) }, 'lag', 0.25);
    expect(against(0.8).bets).toBeGreaterThan(against(0.1).bets);
    expect(sample({ ...ctx, initiative: true }, 'lag', 0.25).bets).toBeGreaterThan(draw);
  });

  it('河牌强牌和空气牌共用尺度，阻断坚果花时更常诈唬', () => {
    const ctx: DecisionContext = {
      ...button(), hole: ['7c', '3d'], street: 'river', board: ['Jh', 'Th', '2c', '4h', '8s'],
      pot: 400, currentBet: 0, toCall: 0, canCheck: true, canRaise: false, canBet: true, minRaiseTo: 20,
      opponentsInHand: 1, villains: button().villains.slice(0, 1),
    };
    const weak = sample(ctx, 'tag', 0.04, 2000);
    const value = sample({ ...ctx, hole: ['Ah', 'Kh'] }, 'tag', 0.95, 2000);
    const blocker = sample({ ...ctx, hole: ['Ah', '3d'] }, 'tag', 0.04, 2000);
    expect(blocker.bets).toBeGreaterThan(weak.bets * 2);
    expect(value.bets).toBeGreaterThan(blocker.bets);
    for (const group of [value, weak]) {
      expect(Math.min(...group.amounts)).toBeLessThan(ctx.pot * 0.45);
      expect(Math.max(...group.amounts)).toBeGreaterThan(ctx.pot * 0.7);
    }
  });

  it('记录按钮偷盲、翻牌下注后转牌放弃、河牌下注机会', () => {
    const h = start([1000, 1000]);
    for (const move of [
      { type: 'raise', amount: 60 }, { type: 'call' }, { type: 'check' }, { type: 'bet', amount: 80 },
      { type: 'call' }, { type: 'check' }, { type: 'check' }, { type: 'check' }, { type: 'check' },
    ] as const) expect(h.act(h.current!.seat, move).ok).toBe(true);
    const stats = new Map([['0', emptyStats()]]);
    observeHand(h, stats);
    expect(stats.get('0')).toMatchObject({ steals: 1, stealChances: 1, missedBarrels: 1, turnChances: 1, riverChances: 1, riverBets: 0 });
  });
});
