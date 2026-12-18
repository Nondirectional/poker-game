import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { config } from '../src/config';
import { llmDecision } from '../src/llm';
import type { Card, BotStyle, BotDifficulty } from '@poker/protocol';
import { createRng } from '@poker/engine';
import { decide, ruleFromEquity, ruleDecision, type DecisionContext, type OpponentInfo } from '../src/bot';
import { inferRange } from '../src/opponents';

const STYLES: BotStyle[] = ['tag', 'lag', 'calling-station', 'maniac'];
const DIFFS: BotDifficulty[] = ['easy', 'normal', 'hard'];

function mkCtx(opts: {
  street: DecisionContext['street'];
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
    canBet: opts.currentBet === 0,
    canRaise: opts.currentBet > 0,
    stack: opts.stack,
    committed: opts.committed,
    handStartStack: opts.stack + opts.committed,
    opponents: villains.length,
    opponentsInHand: villains.length,
    position: opts.pos ?? 'btn',
    isHeadsUp: villains.length === 1,
    history: '',
    handLabel: 'AKs',
    bb,
    preflopRaises: 0,
    preflopLimpers: 0,
    wetness: 0.2,
    boardPaired: false,
    villains,
  };
}

/** 对规则机器人输出的独立检查 */
function legal(ctx: DecisionContext, move: { type: string; amount?: number }): string | null {
  const amt = move.amount ?? 0;
  switch (move.type) {
    case 'fold':
      return ctx.canCheck ? '可以免费过牌时不应弃牌' : null;
    case 'check':
      return ctx.canCheck ? null : '不能过牌';
    case 'call':
      return ctx.toCall > 0 ? null : '不能跟注';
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
    for (const street of ['preflop', 'flop', 'turn', 'river'] as const) {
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
        maxBet = Math.max(maxBet, m.type === 'bet' ? m.amount : ctx.stack);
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

describe('机器人外部决策', () => {
  const ctx = mkCtx({
    street: 'preflop', board: [], hole: ['As', 'Kd'], pot: 30, toCall: 10,
    currentBet: 20, stack: 1990, committed: 10, canCheck: false,
  });
  const original = { ...config.llm };
  const persona = { style: 'tag', difficulty: 'normal' } as const;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(config.llm, { noAuth: true, apiKey: '', model: 'test', timeoutMs: 50 });
  });
  afterEach(() => {
    Object.assign(config.llm, original);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('非字符串动作回退到规则决策', async () => {
    const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: '{"action":1}' } }] }));
    vi.stubGlobal('fetch', fetch);
    expect((await decide({ ...ctx, preflopRaises: 2 }, persona)).decision.source).toBe('rule');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('常规开池不发请求，复杂局面采用合法动作，拒绝不合理的超额全下', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(async () => Response.json({ choices: [{ message: { content: '{"action":"call"}' } }] }))
      .mockImplementationOnce(async () => Response.json({ choices: [{ message: { content: '{"action":"allin"}' } }] }));
    vi.stubGlobal('fetch', fetch);
    expect((await decide(ctx, persona)).decision.source).toBe('rule');
    expect(fetch).not.toHaveBeenCalled();
    const facing = { ...ctx, pot: 400, toCall: 50, currentBet: 100, minRaiseTo: 150, potOdds: 50 / 450, preflopRaises: 2, effectiveStack: 400 };
    expect((await decide(facing, persona)).decision.source).toBe('llm');
    expect((await decide(facing, persona)).decision.source).toBe('rule');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('Magpie 的 Qwen4 按配置切换思考模式，补发格式请求时不再思考', async () => {
    Object.assign(config.llm, { model: 'qwen/qwen4-35b-a3b', baseUrl: 'http://127.0.0.1:3425/v1', thinking: true });
    const switches: boolean[] = [];
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      switches.push(body.chat_template_kwargs.enable_thinking);
      const message = switches.length === 1 ? { reasoning_content: 'test' } : { content: '{"action":"call"}' };
      return Response.json({ choices: [{ message }] });
    });
    vi.stubGlobal('fetch', fetch);
    expect((await llmDecision(ctx, 'tag', 'hard', 0.5))?.move.type).toBe('call');
    config.llm.thinking = false;
    expect((await llmDecision(ctx, 'tag', 'normal', 0.5))?.move.type).toBe('call');
    expect(switches).toEqual([true, false, false]);
  });

  it('二次请求和响应正文共用预算，超时后释放并发名额', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
        return Response.json({ choices: [{ message: { reasoning: 'test' } }] });
      })
      .mockImplementationOnce(async (_url, { signal }) => ({
        ok: true,
        json: () => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      }))
      .mockImplementation(async () => Response.json({ choices: [{ message: { content: '{"action":"call"}' } }] }));
    vi.stubGlobal('fetch', fetch);
    const request = () => llmDecision(ctx, 'tag', 'normal', 0.5);
    const pending = request();
    await vi.advanceTimersByTimeAsync(51);
    expect(await pending).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await request())?.move.type).toBe('call');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('排队的机器人取消后不再发请求', async () => {
    const fetch = vi.fn(async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetch);
    const cancel = new AbortController();
    const busy = Array.from({ length: config.llm.maxParallel }, () =>
      llmDecision(ctx, 'tag', 'normal', 0.5, undefined, cancel.signal));
    const queue = new AbortController();
    const queued = llmDecision(ctx, 'tag', 'normal', 0.5, undefined, queue.signal);
    await vi.advanceTimersByTimeAsync(1);
    queue.abort();
    expect(await queued).toBeNull();
    cancel.abort();
    await Promise.all(busy);
    expect(fetch).toHaveBeenCalledTimes(config.llm.maxParallel);
  });
});
