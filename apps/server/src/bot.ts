import type { BotStyle, BotDifficulty, PlayerMove } from '@poker/protocol';
import { estimateEquity } from '@poker/engine';
import { shouldUseLlm, llmDecision } from './llm';

/** 决策上下文（由 Room 从 Hand 中提取） */
export interface DecisionContext {
  hole: [string, string];
  board: string[];
  street: 'preflop' | 'flop' | 'turn' | 'river';
  pot: number;
  toCall: number;
  currentBet: number;
  minRaiseTo: number;
  maxRaiseTo: number;
  canCheck: boolean;
  canBet: boolean;
  canRaise: boolean;
  stack: number;
  committed: number;
  opponents: number;
  opponentsInHand: number;
  position: string;
  isHeadsUp: boolean;
  /** 本手动作历史文本，例如 "A: raise 60; B: call; C: fold" */
  history: string;
  handLabel: string;
  /** 对手风格标签文本 */
  opponentStyles: string;
  /** 大盲注 */
  bb: number;
}

export interface Decision {
  move: PlayerMove;
  say: string | null;
  source: 'llm' | 'rule';
  equity: number;
  reasoning: string | null;
}

// ---------------------------------------------------------------------------
// 规则型决策（也是 LLM 失败时的兜底）
// ---------------------------------------------------------------------------

export interface StyleProfile {
  /** 入局所需的最低胜率（翻牌前） */
  enterThresh: number;
  /** 加注所需最低胜率 */
  raiseThresh: number;
  /** 加注规模（相对底池） */
  betSize: [number, number];
  /** 诈唬频率 */
  bluffFreq: number;
  /** 跟注倾向（0 紧 - 1 跟注站） */
  stickiness: number;
}

export const STYLE: Record<BotStyle, StyleProfile> = {
  tag: { enterThresh: 0.50, raiseThresh: 0.64, betSize: [0.55, 0.8], bluffFreq: 0.10, stickiness: 0.35 },
  lag: { enterThresh: 0.42, raiseThresh: 0.58, betSize: [0.6, 1.0], bluffFreq: 0.26, stickiness: 0.5 },
  'calling-station': { enterThresh: 0.36, raiseThresh: 0.78, betSize: [0.4, 0.6], bluffFreq: 0.02, stickiness: 0.92 },
  maniac: { enterThresh: 0.34, raiseThresh: 0.48, betSize: [0.9, 1.8], bluffFreq: 0.40, stickiness: 0.55 },
};

/** 难度对规则型 AI 的影响：简单 = 更松、更随机、不诈唬 */
interface DifficultyProfile {
  noise: number;
  enterShift: number;
  raiseShift: number;
  bluffMul: number;
}

const DIFF: Record<BotDifficulty, DifficultyProfile> = {
  easy: { noise: 0.10, enterShift: -0.06, raiseShift: -0.04, bluffMul: 0.3 },
  normal: { noise: 0.05, enterShift: 0, raiseShift: 0, bluffMul: 1 },
  hard: { noise: 0.02, enterShift: 0.02, raiseShift: 0.03, bluffMul: 1.1 },
};

function rand(): number {
  return Math.random();
}

function randBetween(a: number, b: number): number {
  return a + Math.random() * (b - a);
}

function mk(kind: 'fold' | 'check' | 'call' | 'bet' | 'raise', amount: number, eq: number): Decision {
  let move: PlayerMove;
  if (kind === 'fold') move = { type: 'fold' };
  else if (kind === 'check') move = { type: 'check' };
  else if (kind === 'call') move = { type: 'call' };
  else if (kind === 'bet') move = { type: 'bet', amount };
  else move = { type: 'raise', amount };
  return { move, say: null, source: 'rule', equity: eq, reasoning: null };
}

export function ruleDecision(ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty): Decision {
  const sp = STYLE[style]!;
  const dp = DIFF[difficulty]!;
  const eq = estimateEquity(ctx.hole, ctx.board, Math.max(1, ctx.opponentsInHand), { iterations: ctx.street === 'preflop' ? 400 : 700 });
  const noisy = eq + (Math.random() - 0.5) * 2 * dp.noise;

  const potOdds = ctx.toCall > 0 ? ctx.toCall / (ctx.pot + ctx.toCall) : 0;
  const enter = sp.enterThresh + dp.enterShift - (ctx.isHeadsUp ? 0.08 : 0) - (ctx.position === 'late' || ctx.position === 'btn' ? 0.03 : 0);
  const raiseAt = sp.raiseThresh + dp.raiseShift;
  const maxTo = ctx.maxRaiseTo;
  const minTo = ctx.minRaiseTo;

  // 非超强牌不应把一次加注无意变成全下：单次投入封顶为本手剩余筹码的 35%（浅筹码或超强牌除外）
  // 多人底池胜率天然更低，"超强"阈值随对手数上调
  const veryStrong = noisy > 0.8 + 0.035 * ctx.opponentsInHand;
  const depth = (ctx.stack + ctx.committed) / ctx.bb;
  const softCap = veryStrong || depth < 20 ? maxTo : Math.max(Math.round(ctx.stack * 0.3), ctx.currentBet);
  /** 把加注目标额压到软上限内；返回 -1 表示"与其勉强加注不如跟注" */
  const capRaiseTo = (target: number): number => {
    if (target <= softCap) return Math.max(minTo, Math.min(maxTo, Math.round(target)));
    if (minTo > softCap && !veryStrong) return -1;
    return Math.max(minTo, Math.min(maxTo, Math.round(softCap)));
  };
  /** 下注/加注到的目标额：底池比例 → 软上限 → 合法区间。返回 -1 表示"不值得下注/加注" */
  const betTo = (frac: number): number => {
    const target = Math.round(ctx.currentBet + ctx.pot * frac);
    if (ctx.canBet || ctx.canRaise) return capRaiseTo(target);
    return -1;
  };

  // --- 翻牌前 ---
  if (ctx.street === 'preflop') {
    if (ctx.toCall === 0) {
      // BB option
      if (noisy > raiseAt && rand() < 0.7) { const r = betTo(randBetween(sp.betSize[0]!, sp.betSize[1]!) + 0.6); if (r >= 0) return mk('raise', r, eq); }
      return mk('check', 0, eq);
    }
    const limpOnly = ctx.toCall <= ctx.bb;
    if (noisy > raiseAt && rand() < 0.75) {
      if (!ctx.canRaise) return mk('call', 0, eq);
      const target = limpOnly ? Math.round(ctx.bb * randBetween(2.5, 3.5) + ctx.opponents * ctx.bb) : Math.round(ctx.currentBet * 2.5 + ctx.pot * 0.3);
      const capped = capRaiseTo(target);
      if (capped < 0) return mk('call', 0, eq);
      return mk('raise', capped, eq);
    }
    if (noisy > enter || rand() < sp.stickiness * 0.15) return mk('call', 0, eq);
    return mk('fold', 0, eq);
  }

  // --- 翻牌后 ---
  const strong = noisy > raiseAt + 0.05;
  const good = noisy > enter + 0.04;
  const canBluff = rand() < sp.bluffFreq * dp.bluffMul * (ctx.street === 'river' ? 0.5 : 1);

  if (ctx.toCall === 0) {
    if (strong) { const b = betTo(randBetween(sp.betSize[0], sp.betSize[1])); if (b >= 0) return mk('bet', b, eq); }
    if (good && rand() < 0.4) { const b = betTo(0.5); if (b >= 0) return mk('bet', b, eq); }
    if (canBluff && rand() < 0.5) { const b = betTo(0.6); if (b >= 0) return mk('bet', b, eq); }
    return mk('check', 0, eq);
  }

  if (strong) {
    if (rand() < 0.65) { const r = betTo(randBetween(0.8, 1.3)); if (r >= 0) return mk('raise', r, eq); }
    return mk('call', 0, eq);
  }
  if (good && (noisy > potOdds + 0.05 || rand() < sp.stickiness)) return mk('call', 0, eq);
  if (canBluff && rand() < 0.35 && ctx.toCall < ctx.pot * 0.5) { const r = betTo(1.0); if (r >= 0) return mk('raise', r, eq); }
  if (rand() < sp.stickiness * 0.6 && ctx.toCall <= ctx.pot * 0.35) return mk('call', 0, eq);
  return mk('fold', 0, eq);
}

// ---------------------------------------------------------------------------
// 牌桌发言
// ---------------------------------------------------------------------------
type TalkKey = 'win' | 'lose' | 'raise' | 'fold' | 'call' | 'bluff' | 'allin';

const TALK: Record<BotStyle, Record<TalkKey, string[]>> = {
  tag: {
    win: ['打得不错。', '正常发挥。', '牌就是这样。'],
    lose: ['下次再来。', '你更好。', '哼。'],
    raise: ['加注。', '该我了。', '压力给你。'],
    fold: ['不跟。', '这手不划算。', '弃。'],
    call: ['跟注看看。', '跟。'],
    bluff: ['你就当我有牌吧。', '赌一把。'],
    allin: ['全下，你决定。', '全下。'],
  },
  lag: {
    win: ['嘿嘿，读你一脸。', '运气加技术。', '收工。'],
    lose: ['好吧，你赢了这手。', '我的读牌失误了。', '可恶。'],
    raise: ['再加一点。', '加注，跟不跟？', '来点刺激的。'],
    fold: ['这手让你。', '换个机会。'],
    call: ['跟一手看看。', '看看你葫芦里卖什么药。'],
    bluff: ['我就赌你没有。', '大胆一点。'],
    allin: ['全下！敢跟吗？', '梭哈！'],
  },
  maniac: {
    win: ['哈哈哈！', '谁敢跟我？', '这就是气势！'],
    lose: ['不可能！', '再来！', '运气差而已。'],
    raise: ['加！加！加！', '全部都加！', '怕了吧？'],
    fold: ['切。', '没意思。'],
    call: ['跟！', '跟你玩玩。'],
    bluff: ['我有大牌，信不信？', '你敢跟吗？'],
    allin: ['全下！不怕死就来！', '梭哈梭哈梭哈！'],
  },
  'calling-station': {
    win: ['啊，我赢了？', '原来这手不错。'],
    lose: ['哦。', '这样啊。'],
    raise: ['我加一点。', '这手好像不错。'],
    fold: ['那算了。', '我不玩了这手。'],
    call: ['跟。', '跟一下。', '再跟一手。'],
    bluff: ['呃……下注？', '我也有牌的……'],
    allin: ['全……全下？', '那我就全下吧。'],
  },
};

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

/** 根据动作类型挑一句牌桌发言；约 55% 概率说话 */
export function randomTableTalk(style: BotStyle, move: PlayerMove): string | null {
  if (Math.random() > 0.55) return null;
  const t = TALK[style]!;
  let key: TalkKey;
  if (move.type === 'raise' || move.type === 'bet') key = Math.random() < 0.25 ? 'bluff' : 'raise';
  else if (move.type === 'allin') key = 'allin';
  else if (move.type === 'call') key = 'call';
  else if (move.type === 'fold') key = 'fold';
  else return null;
  return pick(t[key]);
}

// ---------------------------------------------------------------------------
// 决策入口
// ---------------------------------------------------------------------------
export interface BotPersona {
  style: BotStyle;
  difficulty: BotDifficulty;
}

/** 机器人决策：先估胜率 → 按难度决定是否用 LLM → 失败回退规则型 */
export async function decide(ctx: DecisionContext, persona: BotPersona): Promise<{ decision: Decision; thinkMs: number }> {
  const t0 = Date.now();
  const equity = estimateEquity(ctx.hole, ctx.board, Math.max(1, ctx.opponentsInHand), { iterations: ctx.street === 'preflop' ? 400 : 700 });
  let decision: Decision | null = null;
  if (shouldUseLlm(persona.difficulty)) {
    const r = await llmDecision(ctx, persona.style, persona.difficulty, equity);
    if (r) decision = { move: r.move, say: r.say, reasoning: r.reasoning, source: 'llm', equity };
  }
  if (!decision) {
    const rule = ruleDecision(ctx, persona.style, persona.difficulty);
    decision = { ...rule, say: randomTableTalk(persona.style, rule.move) };
  }
  return { decision, thinkMs: Date.now() - t0 };
}
