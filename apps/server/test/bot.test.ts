import { describe, it, expect } from 'vitest';
import type { Card, BotStyle, BotDifficulty, Street } from '@poker/protocol';
import { createRng } from '@poker/engine';
import { ruleFromEquity, ruleDecision, type DecisionContext, type OpponentInfo } from '../src/bot';
import { inferRange } from '../src/opponents';
import type { Range } from '@poker/engine';

const STYLES: BotStyle[] = ['tag', 'lag', 'calling-station', 'maniac'];
const DIFFS: BotDifficulty[] = ['easy', 'normal', 'hard'];

function mkCtx(opts: {
  street: Street;
  board: Card[];
  hole: [Card, Card];
  pot: number;
  toCall: number;
  currentBet: number;
  stack: number;
  committed: number;
  canCheck: boolean;
  pos?: string;
  villains?: number;
}): DecisionContext {
  const bb = 20;
  const villains: OpponentInfo[] = [];
  const empty: Range = new Map();
  for (let i = 0; i < (opts.villains ?? 2); i++) {
    villains.push({
      seat: i + 1,
      name: `v${i}`,
      isBot: true,
      style: 'tag',
      difficulty: 'normal',
      inHand: true,
      folded: false,
      allIn: false,
      stack: 2000,
      streetBet: 0,
      committed: 0,
      actions: [],
      range: inferRange({ actions: [], board: opts.board, bb, style: 'tag', stats: undefined }),
      statsText: '样本不足',
      rangeText: '较宽（约 25% 手牌）',
    });
  }
  void empty;
  return {
    hole: opts.hole,
    board: opts.board,
    street: opts.street,
    pot: opts.pot,
    toCall: opts.toCall,
    potOdds: opts.toCall > 0 ? opts.toCall / (opts.pot + opts.toCall) : 0,
    spr: opts.stack / Math.max(1, opts.pot),
    currentBet: opts.currentBet,
    minRaiseTo: opts.currentBet === 0 ? bb : opts.currentBet + bb,
    maxRaiseTo: opts.committed + opts.stack,
    canCheck: opts.canCheck,
    canCall: opts.toCall > 0,
    canBet: opts.currentBet === 0,
    canRaise: opts.currentBet > 0,
    stack: opts.stack,
    committed: opts.committed,
    handStartStack: opts.stack + opts.committed,
    opponents: villains.length,
    opponentsInHand: villains.length,
    position: opts.pos ?? 'btn',
    isHeadsUp: villains.length === 1,
    positionNote: '',
    history: '',
    handLabel: 'AKs',
    bb,
    streetIndex: opts.street === 'preflop' ? 0 : opts.street === 'flop' ? 1 : opts.street === 'turn' ? 2 : 3,
    preflopRaises: 0,
    preflopLimpers: 0,
    wetness: 0.2,
    boardPaired: false,
    villains,
    opponentStyles: [],
    opponentPlans: [],
  };
}

/** 与 room.ts 的 isLegal 等价的合法性检查 */
function legal(ctx: DecisionContext, move: { type: string; amount?: number }): string | null {
  const amt = move.amount ?? 0;
  switch (move.type) {
    case 'fold':
      return ctx.canCheck ? '可以免费过牌时不应弃牌' : null;
    case 'check':
      return ctx.canCheck ? null : '不能过牌';
    case 'call':
      return ctx.canCall ? null : '不能跟注';
    case 'bet':
      if (!ctx.canBet) return '不能下注';
      return amt >= ctx.minRaiseTo && amt <= ctx.maxRaiseTo ? null : `下注额非法 ${amt}`;
    case 'raise':
      if (!ctx.canRaise) return '不能加注';
      return amt >= ctx.minRaiseTo && amt <= ctx.maxRaiseTo ? null : `加注额非法 ${amt}`;
    case 'allin':
      return ctx.stack > 0 ? null : '不能全下';
    default:
      return `未知动作 ${move.type}`;
  }
}

const HOLES: Array<[Card, Card]> = [
  ['As', 'Ah'],
  ['Ks', 'Kh'],
  ['Qs', 'Jh'],
  ['8d', '7d'],
  ['Ah', 'Qh'],
  ['5c', '5d'],
  ['Kd', '9s'],
  ['7h', '2c'],
  ['3s', '2d'],
];
const BOARDS: Card[][] = [
  [],
  ['Kh', '9d', '4c'],
  ['Ah', 'Jh', '7c'],
  ['9s', '9d', 'Qh', 'Td'],
  ['2c', '7d', 'Js', '3h', 'Kd'],
];

describe('ruleFromEquity：合法性', () => {
  it('任意风格/难度/牌面下产出的动作都合法', () => {
    const rng = createRng(12345);
    let checked = 0;
    for (const street of ['preflop', 'flop', 'turn', 'river'] as Street[]) {
      const board = BOARDS[street === 'preflop' ? 0 : street === 'flop' ? 1 : street === 'turn' ? 3 : 4]!;
      for (const hole of HOLES) {
        for (const toCall of [0, 20, 60, 200, 800]) {
          for (const stack of [80, 400, 2000, 9000]) {
            const ctx = mkCtx({
              street,
              board,
              hole,
              pot: 120,
              toCall,
              currentBet: toCall > 0 ? 60 : 0,
              stack,
              committed: 20,
              canCheck: toCall === 0,
            });
            for (const style of STYLES) {
              for (const diff of DIFFS) {
                const eq = rng.next();
                const move = ruleFromEquity(ctx, style, diff, eq).move;
                const bad = legal(ctx, move);
                expect(bad, `${style}/${diff} ${street} toCall=${toCall} stack=${stack} -> ${JSON.stringify(move)}`).toBeNull();
                checked++;
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(3000);
  });

  it('诈唬下注受底池上限约束', () => {
    const ctx = mkCtx({
      street: 'river',
      board: ['2c', '7d', 'Js', '3h', 'Kd'],
      hole: ['3s', '2d'],
      pot: 400,
      toCall: 0,
      currentBet: 0,
      stack: 5000,
      committed: 0,
      canCheck: true,
      villains: 2,
      pos: 'btn',
    });
    let maxBet = 0;
    let bets = 0;
    for (let i = 0; i < 400; i++) {
      const m = ruleFromEquity(ctx, 'maniac', 'normal', 0.03 + (i % 10) * 0.005).move;
      if (m.type === 'bet' || m.type === 'allin') {
        bets++;
        maxBet = Math.max(maxBet, m.amount ?? ctx.stack);
      }
    }
    expect(bets).toBeGreaterThan(0);
    // 诈唬最多投入剩余筹码的 45%（含已投入），所以不会把 5000 直接推出去
    expect(maxBet).toBeLessThanOrEqual(Math.max(ctx.minRaiseTo, ctx.pot * 0.9 + 1, ctx.stack * 0.45 + 1));
  });

  it('强牌会主动下注/加注，弱牌会弃牌', () => {
    const nut = mkCtx({
      street: 'river',
      board: ['Kh', '9d', '4c', 'Kd', '2h'],
      hole: ['Ks', 'Kc'],
      pot: 300,
      toCall: 100,
      currentBet: 100,
      stack: 3000,
      committed: 0,
      canCheck: false,
    });
    const air = mkCtx({
      street: 'river',
      board: ['Kh', '9d', '4c', 'Kd', '2h'],
      hole: ['7s', '3s'],
      pot: 300,
      toCall: 300,
      currentBet: 300,
      stack: 3000,
      committed: 0,
      canCheck: false,
    });
    let nutAggr = 0;
    let airFold = 0;
    for (let i = 0; i < 200; i++) {
      const a = ruleFromEquity(nut, 'tag', 'normal', 0.95).move;
      if (a.type === 'raise' || a.type === 'allin' || a.type === 'call') nutAggr++;
      const b = ruleFromEquity(air, 'tag', 'normal', 0.12).move;
      if (b.type === 'fold') airFold++;
    }
    expect(nutAggr).toBe(200); // 坚果永远不弃
    expect(airFold).toBeGreaterThan(100); // 空气牌多数弃牌
  });

  it('ruleDecision 自己算胜率也能给出合法动作', () => {
    const ctx = mkCtx({
      street: 'flop',
      board: ['Ah', 'Jh', '7c'],
      hole: ['Kh', 'Qh'],
      pot: 300,
      toCall: 100,
      currentBet: 100,
      stack: 2400,
      committed: 0,
      canCheck: false,
    });
    const d = ruleDecision(ctx, 'lag', 'hard');
    expect(legal(ctx, d.move)).toBeNull();
    expect(d.equity).toBeGreaterThan(0.3);
  });
});
