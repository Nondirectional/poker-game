import type { BotStyle, BotDifficulty, PlayerMove } from '@poker/protocol';
import { estimateEquity, estimateEquityVsRanges, handClassOf, type Range } from '@poker/engine';
import { shouldUseLlm, llmDecision } from './llm';
import { PREFLOP_RANGES, STYLE_OPEN_RANGE, inRange, type ObservedAction } from './opponents';

/** 一个还有牌的对手 */
export interface OpponentInfo {
  seat: number;
  name: string;
  isBot: boolean;
  style?: BotStyle;
  difficulty?: BotDifficulty;
  inHand: boolean;
  folded: boolean;
  allIn: boolean;
  stack: number;
  streetBet: number;
  committed: number;
  /** 本手全部动作（含翻前） */
  actions: ObservedAction[];
  /** 推断出的当前范围 */
  range: Range;
  /** 历史统计描述（人类玩家） */
  statsText: string;
  /** 范围宽度描述 */
  rangeText: string;
}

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

  // ---- 增强信息（机器人变强所需）----
  /** 本手开始时我的筹码 */
  handStartStack: number;
  /** 底池赔率 = toCall / (pot + toCall) */
  potOdds: number;
  /** 有效筹码 / 底池 */
  spr: number;
  /** 本手翻前已经发生的加注次数 */
  preflopRaises: number;
  /** 翻前溜入的人数 */
  preflopLimpers: number;
  /** 未弃牌、还有筹码的对手（推断范围在这里） */
  villains: OpponentInfo[];
  /** 牌桌牌面湿润度 0（干燥）~1（极湿） */
  wetness: number;
  /** 公共牌是否有对子 */
  boardPaired: boolean;
  /** 本手累计轮到我行动的次数（第几条街的第几次） */
  streetIndex: number;
}

export interface Decision {
  move: PlayerMove;
  say: string | null;
  source: 'llm' | 'rule';
  equity: number;
  reasoning: string | null;
}

// ---------------------------------------------------------------------------
// 风格与难度
// ---------------------------------------------------------------------------

export interface StyleProfile {
  /** 开池范围宽度系数（>1 更松） */
  width: number;
  /** 基础诈唬频率 */
  bluffFreq: number;
  /** 连续开火倾向 */
  barrel: number;
  /** 跟注粘性（0 紧 - 1 跟注站） */
  stickiness: number;
  /** 加注/再加注倾向 */
  aggression: number;
  /** 强牌慢打频率 */
  trapFreq: number;
  /** 下注尺度偏好（1 = 标准） */
  sizeBias: number;
  /** 价值下注的薄度：越高越愿意用边缘牌下注 */
  thinValue: number;
}

export const STYLE: Record<BotStyle, StyleProfile> = {
  tag: { width: 1.0, bluffFreq: 0.16, barrel: 0.55, stickiness: 0.3, aggression: 1.0, trapFreq: 0.12, sizeBias: 1.0, thinValue: 0.5 },
  lag: { width: 1.28, bluffFreq: 0.3, barrel: 0.7, stickiness: 0.42, aggression: 1.25, trapFreq: 0.08, sizeBias: 1.12, thinValue: 0.62 },
  'calling-station': { width: 1.4, bluffFreq: 0.05, barrel: 0.2, stickiness: 0.88, aggression: 0.55, trapFreq: 0.05, sizeBias: 0.85, thinValue: 0.35 },
  maniac: { width: 1.75, bluffFreq: 0.45, barrel: 0.85, stickiness: 0.5, aggression: 1.6, trapFreq: 0.04, sizeBias: 1.35, thinValue: 0.75 },
};

/** 难度：规则层的噪声/抽样量，以及 LLM 的思考预算 */
export interface DifficultyProfile {
  noise: number;
  iterations: number;
  bluffMul: number;
  /** 随机"失误"概率（简单档会犯明显错误，正常档偶尔） */
  mistake: number;
  /** 对下注尺度的判断力（越低越粗糙） */
  sizeSkill: number;
}

export const DIFF: Record<BotDifficulty, DifficultyProfile> = {
  easy: { noise: 0.13, iterations: 400, bluffMul: 0.55, mistake: 0.12, sizeSkill: 0.45 },
  normal: { noise: 0.06, iterations: 900, bluffMul: 1.0, mistake: 0.03, sizeSkill: 0.8 },
  hard: { noise: 0.025, iterations: 1800, bluffMul: 1.15, mistake: 0, sizeSkill: 1.0 },
};

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));
const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const rand = (): number => Math.random();
const randBetween = (a: number, b: number): number => a + Math.random() * (b - a);

// ---------------------------------------------------------------------------
// 牌面与胜率
// ---------------------------------------------------------------------------

/** 牌面湿润度：同花/连张/对子都会提高 */
export function textureOf(board: readonly string[]): { wet: number; paired: boolean } {
  if (board.length < 3) return { wet: 0.35, paired: false };
  const suit = new Map<string, number>();
  const ranks: number[] = [];
  const rankChars = '23456789TJQKA';
  for (const c of board) {
    const s = c[1] ?? 's';
    suit.set(s, (suit.get(s) ?? 0) + 1);
    ranks.push(rankChars.indexOf((c[0] ?? '2').toUpperCase()));
  }
  const maxSuit = Math.max(...suit.values());
  const uniq = [...new Set(ranks)].sort((a, b) => a - b);
  const paired = uniq.length < ranks.length;
  let straightish = 0;
  for (let i = 0; i + 1 < uniq.length; i++) {
    const gap = (uniq[i + 1] ?? 0) - (uniq[i] ?? 0);
    if (gap === 1) straightish += 1;
    else if (gap === 2) straightish += 0.5;
  }
  const wet = clamp01(0.18 + (maxSuit >= 3 ? 0.4 : maxSuit === 2 ? 0.22 : 0) + Math.min(0.35, straightish * 0.14) + (paired ? 0.08 : 0));
  return { wet, paired };
}

/** 用对手的推断范围算胜率（没有对手信息时退回随机手牌） */
export function equityOf(ctx: DecisionContext, iterations: number): number {
  const live = ctx.villains.filter((v) => v.inHand && !v.folded);
  if (live.length === 0) return estimateEquity(ctx.hole, ctx.board, 1, { iterations });
  const ranges: Array<Range | null> = live.map((v) => (v.range.size > 0 ? v.range : null));
  return estimateEquityVsRanges(ctx.hole, ctx.board, ranges, { iterations });
}

// ---------------------------------------------------------------------------
// 动作构造
// ---------------------------------------------------------------------------

function mk(kind: 'fold' | 'check' | 'call' | 'bet' | 'raise', amount: number, eq: number): Decision {
  let move: PlayerMove;
  if (kind === 'fold') move = { type: 'fold' };
  else if (kind === 'check') move = { type: 'check' };
  else if (kind === 'call') move = { type: 'call' };
  else if (kind === 'bet') move = { type: 'bet', amount };
  else move = { type: 'raise', amount };
  return { move, say: null, source: 'rule', equity: eq, reasoning: null };
}

/** 下注/加注目标额（本街总额），非法或超出软上限时收敛 */
function targetTo(ctx: DecisionContext, want: number, veryStrong: boolean): number {
  const minTo = ctx.minRaiseTo;
  const maxTo = ctx.maxRaiseTo;
  const softCap = veryStrong ? maxTo : Math.max(Math.round(ctx.stack * 0.45), Math.round(ctx.pot * 1.4), minTo);
  let to = Math.round(want);
  if (to > softCap) to = softCap;
  if (to < minTo) {
    if (minTo > softCap) return -1;
    to = minTo;
  }
  return Math.max(minTo, Math.min(maxTo, to));
}

/** 下注尺度（相对底池）：强度越高、牌面越湿，下注越大 */
function sizeFraction(ctx: DecisionContext, style: StyleProfile, diff: DifficultyProfile, eq: number, rng: () => number): number {
  const strength = clamp01((eq - 0.45) / 0.45);
  const base = 0.42 + strength * 0.45;
  const wetBoost = 1 + ctx.wetness * 0.25;
  const jitter = 1 + (rng() - 0.5) * 0.3 * (1.15 - diff.sizeSkill);
  return base * wetnessClamp(wetBoost) * style.sizeBias * jitter;
}

function wetnessClamp(x: number): number {
  return x < 0.8 ? 0.8 : x > 1.5 ? 1.5 : x;
}

// ---------------------------------------------------------------------------
// 翻前
// ---------------------------------------------------------------------------

const POSITION_WIDTH: Record<string, number> = { btn: 1.3, late: 1.22, sb: 1.05, bb: 1.0, middle: 1.0, early: 0.85 };

/** 主动下注：有下注可加注时用 raise，否则用 bet（翻前无人加注的局面） */
function aggr(ctx: DecisionContext, to: number, eq: number): Decision {
  return mk(ctx.canRaise ? 'raise' : 'bet', to, eq);
}

function preflopDecision(ctx: DecisionContext, sp: StyleProfile, dp: DifficultyProfile, eq: number): Decision {
  const cls = handClassOf(ctx.hole[0], ctx.hole[1]);
  const bb = ctx.bb;
  const openRange = STYLE_OPEN_RANGE[styleKeyOf(sp)] ?? PREFLOP_RANGES.openLate;
  const openW = inRange(openRange, cls) > 0 ? 1 : 0;
  const width = (POSITION_WIDTH[ctx.position] ?? 1) * sp.width;
  const inOpen = openW > 0 || (width > 1.05 && rand() < (width - 1.05) * 0.9);
  const facingRaise = ctx.currentBet > bb;
  const raised = ctx.preflopRaises;
  const potOdds = ctx.toCall > 0 ? ctx.toCall / (ctx.pot + ctx.toCall) : 0;

  // 3bet / 4bet 范围
  const threeBetW = inRange(PREFLOP_RANGES.threeBet, cls);
  const callThreeBetW = inRange(PREFLOP_RANGES.callThreeBet, cls);

  if (!facingRaise) {
    // 无人加注：开池或过牌
    if (ctx.canCheck && ctx.position === 'bb') {
      // 大盲选项：强牌加注，其余过牌
      if (inOpen && rand() < 0.75) {
        const to = targetTo(ctx, bb * randBetween(3, 4) + ctx.preflopLimpers * bb, false);
        if (to > 0) return aggr(ctx, to, eq);
      }
      if (sp.width > 1.2 && rand() < 0.18) {
        const to = targetTo(ctx, bb * 4, false);
        if (to > 0) return aggr(ctx, to, eq);
      }
      return mk('check', 0, eq);
    }
    if (inOpen) {
      const mult = ctx.position === 'btn' || ctx.position === 'late' ? randBetween(2.2, 2.8) : randBetween(2.5, 3.2);
      const want = bb * mult + ctx.preflopLimpers * bb * 1.2;
      const to = targetTo(ctx, want, false);
      if (to > 0 && rand() < 0.94 - dp.mistake) return aggr(ctx, to, eq);
      if (ctx.canCheck) return mk('check', 0, eq);
      if (ctx.toCall <= bb) return mk('call', 0, eq);
    }
    // 不在开池范围：跟注站/疯子偶尔溜入
    if (ctx.toCall > 0 && ctx.toCall <= bb) {
      const limpChance = sp.stickiness * 0.35 * (dp.mistake > 0 ? 1.4 : 1);
      if (rand() < limpChance) return mk('call', 0, eq);
    }
    if (ctx.canCheck) return mk('check', 0, eq);
    return mk('fold', 0, eq);
  }

  // 面对加注
  const facingThreeBet = raised >= 2;
  if (facingThreeBet) {
    if (threeBetW > 0 && rand() < 0.55 * sp.aggression) {
      const to = targetTo(ctx, ctx.currentBet * 2.4, true);
      if (to > 0) return aggr(ctx, to, eq);
    }
    if ((callThreeBetW > 0 || eq > 0.45) && eq > potOdds + 0.05) return mk('call', 0, eq);
    if (rand() < sp.stickiness * 0.25 && ctx.toCall < ctx.stack * 0.18) return mk('call', 0, eq);
    return mk('fold', 0, eq);
  }

  // 面对单个开池：3bet / 跟注 / 弃牌
  const bluffThreeBet = sp.bluffFreq * dp.bluffMul * (sp.aggression > 1.2 ? 0.5 : 0.3);
  if ((threeBetW > 0 || rand() < bluffThreeBet * 0.25) && ctx.canRaise) {
    if (rand() < 0.72 * (0.7 + sp.aggression * 0.3)) {
      const to = targetTo(ctx, ctx.currentBet * randBetween(2.7, 3.3) + ctx.pot * 0.15, threeBetW > 0);
      if (to > 0) return aggr(ctx, to, eq);
    }
  }
  const callW = inRange(PREFLOP_RANGES.callOpen, cls) > 0 || inRange(PREFLOP_RANGES.bbDefend, cls) > 0 || inRange(PREFLOP_RANGES.sbDefend, cls) > 0;
  const need = potOdds + 0.04 - sp.stickiness * 0.03 - (dp.mistake > 0 ? 0.03 : 0);
  if (callW || eq > need + 0.06) {
    if (ctx.toCall === 0) return mk('check', 0, eq);
    // 跟注额过大时（>25% 筹码）要求更强的牌
    const commitment = ctx.toCall / Math.max(1, ctx.stack);
    if (commitment > 0.25 && eq < need + 0.12) return mk('fold', 0, eq);
    return mk('call', 0, eq);
  }
  if (ctx.toCall === 0) return mk('check', 0, eq);
  if (rand() < sp.stickiness * 0.3 && ctx.toCall <= bb * 2) return mk('call', 0, eq);
  return mk('fold', 0, eq);
}

/** 用风格反查 key（trap/normal 逻辑里需要） */
function styleKeyOf(sp: StyleProfile): BotStyle {
  for (const [k, v] of Object.entries(STYLE)) if (v === sp) return k as BotStyle;
  return 'tag';
}

// ---------------------------------------------------------------------------
// 翻后
// ---------------------------------------------------------------------------

function postflopDecision(ctx: DecisionContext, style: BotStyle, sp: StyleProfile, dp: DifficultyProfile, eq: number): Decision {
  const potOdds = ctx.toCall > 0 ? ctx.toCall / (ctx.pot + ctx.toCall) : 0;
  const veryStrong = eq > 0.82;
  const strong = eq > 0.66;
  const decent = eq > 0.5;
  const hasDraw = ctx.street !== 'river' && ctx.wetness > 0.45;
  const spr = ctx.spr;

  // 短筹码：直接按胜率决定是否全下
  if (spr < 1.1 && ctx.toCall > 0) {
    if (eq > potOdds + 0.04) {
      if (ctx.canRaise && eq > 0.55) {
        const to = targetTo(ctx, ctx.maxRaiseTo, true);
        if (to > 0) return aggr(ctx, to, eq);
      }
      return mk('call', 0, eq);
    }
    if (hasDraw && eq > potOdds - 0.05) return mk('call', 0, eq);
    return mk('fold', 0, eq);
  }

  if (ctx.toCall === 0) {
    // 无下注：价值下注 / 持续下注 / 诈唬 / 过牌
    const valueFreq = sigmoid((eq - (0.56 - sp.thinValue * 0.06)) * 11) * 0.88;
    const semiBluff = hasDraw && eq < 0.5 ? sp.bluffFreq * dp.bluffMul * 0.85 : 0;
    const bluff = sp.bluffFreq * dp.bluffMul * clamp01(1 - eq) * (0.6 + ctx.wetness * 0.5) * (ctx.street === 'river' ? 0.45 : 1);
    const barrelBonus = ctx.streetIndex > 0 ? (sp.barrel - 0.5) * 0.3 : 0;
    let betProb = clamp01(valueFreq + semiBluff + bluff + barrelBonus);

    // 慢打：超强牌偶尔过牌设陷阱（干燥面更常见）
    if (eq > 0.88 && rand() < sp.trapFreq * (1 - ctx.wetness * 0.6)) return mk('check', 0, eq);

    if (rand() < betProb) {
      // 区分"价值下注"和"诈唬下注"：诈唬的尺度不能失控（否则等于送筹码）
      const valueShare = clamp01(valueFreq / Math.max(1e-6, betProb));
      const valueish = rand() < valueShare;
      const frac = sizeFraction(ctx, sp, dp, eq, rand);
      const want = ctx.currentBet + ctx.pot * (valueish ? frac : Math.min(frac, 0.62) * 0.85);
      let to = targetTo(ctx, want, valueish && veryStrong);
      if (to > 0 && !(valueish && veryStrong)) {
        // 诈唬上限：不超过 0.9 池，且最多投入剩余筹码的 45%
        const cap = Math.round(Math.min(ctx.currentBet + ctx.pot * 0.9, ctx.committed + ctx.stack * 0.45));
        if (to > cap) to = cap >= ctx.minRaiseTo ? cap : -1;
      }
      if (to > 0) return mk('bet', to, eq);
    }
    return mk('check', 0, eq);
  }

  // 面对下注：弃 / 跟 / 加
  const implied = hasDraw ? Math.max(0, (1 - potOdds) * 0.1) : 0;
  const need = potOdds + 0.02 - sp.stickiness * 0.04 - implied;
  const raiseFreq = clamp01(sigmoid((eq - 0.74) * 9) * 0.85 * sp.aggression);

  if (veryStrong) {
    if (ctx.canRaise && rand() < raiseFreq) {
      const frac = sizeFraction(ctx, sp, dp, eq, rand) * 1.15;
      const to = targetTo(ctx, ctx.currentBet + ctx.pot * frac + ctx.toCall, true);
      if (to > 0) return aggr(ctx, to, eq);
    }
    // 慢打陷阱：强牌偶尔只跟
    if (rand() < sp.trapFreq * 0.6) return mk('call', 0, eq);
    return mk('call', 0, eq);
  }

  if (strong && ctx.canRaise && rand() < raiseFreq * 0.7) {
    const to = targetTo(ctx, ctx.currentBet + (ctx.pot + ctx.toCall) * 0.6, false);
    if (to > 0) return aggr(ctx, to, eq);
  }

  // 诈唬加注（对手弃牌率高时更常见）
  const bluffRaise = sp.bluffFreq * dp.bluffMul * (hasDraw ? 0.9 : 0.35) * clamp01(1 - eq);
  if (ctx.canRaise && rand() < bluffRaise * 0.5) {
    const to = targetTo(ctx, ctx.currentBet * 2.4, false);
    if (to > 0) return aggr(ctx, to, eq);
  }

  if (decent && eq > need) return mk('call', 0, eq);
  if (eq > need + 0.05) return mk('call', 0, eq);
  if (rand() < sp.stickiness * 0.5 && ctx.toCall <= ctx.pot * 0.3) return mk('call', 0, eq);
  // 简单档偶尔会莫名跟注
  if (rand() < dp.mistake * 0.8) return mk('call', 0, eq);
  return mk('fold', 0, eq);
}

/** 纯规则决策（给定胜率） */
export function ruleFromEquity(ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty, equity: number): Decision {
  const sp = STYLE[style];
  const dp = DIFF[difficulty];
  const noisy = clamp01(equity + (rand() - 0.5) * 2 * dp.noise);
  if (ctx.street === 'preflop') return preflopDecision(ctx, sp, dp, noisy);
  return postflopDecision(ctx, style, sp, dp, noisy);
}

/** 规则决策：自己先算胜率 */
export function ruleDecision(ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty): Decision {
  const eq = equityOf(ctx, DIFF[difficulty].iterations);
  return ruleFromEquity(ctx, style, difficulty, eq);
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
  const t = TALK[style];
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

/** 场上是否存在真正需要思考的选择（只有一个合法动作时不必问模型） */
function hasChoice(ctx: DecisionContext): boolean {
  const options = [ctx.toCall === 0 ? 'check' : 'fold', 'call', ctx.canRaise || ctx.canBet ? 'aggr' : ''].filter(Boolean);
  return new Set(options).size > 1 || ctx.toCall > 0;
}

/**
 * 机器人决策：范围化胜率 → 规则先验 → LLM 思考（三档难度思考深度不同）→ 规则兜底。
 */
export async function decide(ctx: DecisionContext, persona: BotPersona): Promise<{ decision: Decision; thinkMs: number }> {
  const t0 = Date.now();
  const dp = DIFF[persona.difficulty];
  const equity = equityOf(ctx, dp.iterations);
  const prior = ruleFromEquity(ctx, persona.style, persona.difficulty, equity);

  let decision: Decision | null = null;
  if (shouldUseLlm(persona.difficulty) && hasChoice(ctx)) {
    const r = await llmDecision(ctx, persona.style, persona.difficulty, equity, prior);
    if (r) decision = { move: r.move, say: r.say, reasoning: r.reasoning, source: 'llm', equity };
  }
  if (!decision) decision = prior;
  if (!decision.say) decision.say = randomTableTalk(persona.style, decision.move);
  return { decision, thinkMs: Date.now() - t0 };
}
