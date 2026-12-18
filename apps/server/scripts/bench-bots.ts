import { Hand, createRng, illegalReason } from '@poker/engine';
import type { BotStyle } from '@poker/protocol';
import { DIFF, equityOf, ruleFromEquity } from '../src/bot';
import { decisionContext, observeHand } from '../src/bot-context';
import { type OpponentStats, vpipOf, pfrOf, postAggroOf } from '../src/opponents';

// 固定牌序，轮换庄位，每手重新买入 100BB。只调用本地策略，不连接模型或写入数据库。
const hands = Number(process.argv[2] ?? 100);
const seed = Number(process.argv[3] ?? 42);
if (!Number.isSafeInteger(hands) || hands < 1 || !Number.isSafeInteger(seed)) throw Error('参数应为正整数手数和整数种子');
const styles: BotStyle[] = ['tag', 'lag', 'calling-station', 'maniac'];
const players = styles.map((style, seat) => ({ id: style, name: style, stack: 2000, seat, isBot: true }));
const stats = new Map<string, OpponentStats>();
const strategy = createRng(seed ^ 0x9e3779b9);
const simulation = createRng(seed ^ 0x85ebca6b);
const difficulty = 'normal';
let decisions = 0;
for (let i = 0; i < hands; i++) {
  const h = new Hand(players, i % players.length, { sb: 10, bb: 20 }, createRng(seed + i), i + 1);
  h.start();
  while (!h.isComplete) {
    if (!h.current || h.actions.length > 400) throw Error(`第 ${i + 1} 手未结束`);
    const seat = h.current.seat;
    const ctx = decisionContext(h, seat, stats, s => ({ style: styles[s]!, difficulty }));
    const equity = equityOf(ctx, DIFF[difficulty].iterations, simulation);
    const { move } = ruleFromEquity(ctx, styles[seat]!, difficulty, equity, strategy.next);
    const reason = illegalReason(move, h.legalMoves(seat));
    if (reason) throw Error(`第 ${i + 1} 手，座位 ${seat}，${reason}`);
    const result = h.act(seat, move);
    if (!result.ok) throw Error(result.error);
    decisions++;
  }
  if (h.players.reduce((sum, p) => sum + p.stack, 0) !== 8000) throw Error('筹码不守恒');
  observeHand(h, stats);
}
const pct = (n: number) => (n * 100).toFixed(1) + '%';
console.log(`普通难度，${hands} 手，种子 ${seed}，${decisions} 次决策`);
console.table(styles.map(style => {
  const s = stats.get(style)!;
  return { style, 入池率: pct(vpipOf(s)), 翻前加注率: pct(pfrOf(s)), 翻后主动率: pct(postAggroOf(s)), 净赢BB: s.net / 20 };
}));
