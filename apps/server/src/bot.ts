import type { BotStyle, BotDifficulty, PlayerMove } from '@poker/protocol';
import { estimateEquity, estimateEquityVsRanges, cardRank, handClassOf, type Range, type EquityPot, type Rng } from '@poker/engine';
import { shouldUseLlm, llmDecision } from './llm';
import { analyzeHand } from './hand-features';
import { PREFLOP_RANGES, STYLE_OPEN_RANGE, type ObservedAction } from './opponents';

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
  /** 对手历史统计摘要 */
  statsText: string;
  /** 范围宽度描述 */
  rangeText: string;
  foldRate?: number;
  aggression?: number;
  stealRate?: number;
  missedBarrelRate?: number;
  riverBetRate?: number;
}

/** 决策上下文（由 Room 从 Hand 中提取） */
export interface DecisionContext {
  hole: [string, string];
  board: string[];
  street: 'preflop' | 'flop' | 'turn' | 'river';
  /** 当前可争夺的筹码，不含本次跟注 */
  pot: number;
  pots?: EquityPot[];
  effectiveStack?: number;
  initiative?: boolean;
  nuts?: 'board' | 'hero' | null;
  checkedTo?: boolean;
  aggressorSeat?: number;
  previousAggressorSeat?: number;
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
  /** 按街和座位记录的公开动作 */
  history: string;
  handLabel: string;
  /** 大盲注 */
  bb: number;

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
  /** 仍参与争池的对手，包含已全下者。 */
  villains: OpponentInfo[];
  /** 牌桌牌面湿润度 0（干燥）~1（极湿） */
  wetness: number;
  /** 公共牌是否有对子 */
  boardPaired: boolean;
}

export interface Decision {
  move: PlayerMove;
  source: 'llm' | 'rule';
  equity: number;
  reasoning: string | null;
}

// ---------------------------------------------------------------------------
// 风格与难度
// ---------------------------------------------------------------------------

export interface StyleProfile {
  /** 基础诈唬频率 */
  bluffFreq: number;
  /** 连续开火倾向 */
  barrel: number;
  /** 用边缘牌小额跟注、再看一张牌的倾向。 */
  lightCall: number;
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
  tag: { bluffFreq: 0.16, barrel: 0.55, lightCall: 0.21, stickiness: 0.3, aggression: 1.0, trapFreq: 0.12, sizeBias: 1.0, thinValue: 0.5 },
  lag: { bluffFreq: 0.3, barrel: 0.7, lightCall: 0.46, stickiness: 0.42, aggression: 1.25, trapFreq: 0.08, sizeBias: 1.12, thinValue: 0.62 },
  'calling-station': { bluffFreq: 0.05, barrel: 0.2, lightCall: 0.68, stickiness: 0.88, aggression: 0.55, trapFreq: 0.05, sizeBias: 0.85, thinValue: 0.35 },
  maniac: { bluffFreq: 0.45, barrel: 0.85, lightCall: 0.5, stickiness: 0.5, aggression: 1.6, trapFreq: 0.04, sizeBias: 1.35, thinValue: 0.75 },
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
  /** 读取对手倾向和利用位置的程度 */
  adapt: number;
  positionSkill: number;
}

export const DIFF: Record<BotDifficulty, DifficultyProfile> = {
  easy: { noise: 0.13, iterations: 400, bluffMul: 0.55, mistake: 0.12, sizeSkill: 0.45, adapt: 0, positionSkill: 0.4 },
  normal: { noise: 0.06, iterations: 900, bluffMul: 1.0, mistake: 0.03, sizeSkill: 0.8, adapt: 0.5, positionSkill: 0.85 },
  hard: { noise: 0.025, iterations: 1800, bluffMul: 1.15, mistake: 0, sizeSkill: 1.0, adapt: 1, positionSkill: 1 },
};

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));
const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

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
export function equityOf(ctx: DecisionContext, iterations: number, rng?: Rng): number {
  const live = ctx.villains.filter((v) => v.inHand && !v.folded);
  if (live.length === 0) return estimateEquity(ctx.hole, ctx.board, 1, { iterations, rng });
  const ranges: Array<Range | null> = live.map((v) => (v.range.size > 0 ? v.range : null));
  return estimateEquityVsRanges(ctx.hole, ctx.board, ranges, { iterations, rng, pots: ctx.pots && ctx.pots.length > 1 ? ctx.pots : undefined });
}

// ---------------------------------------------------------------------------
// 动作构造
// ---------------------------------------------------------------------------

type Random = () => number;

function passive(ctx: DecisionContext, continuePlaying: boolean): PlayerMove {
  if (ctx.canCheck) return { type: 'check' };
  return continuePlaying ? { type: 'call' } : { type: 'fold' };
}

/** 有效上限按本街计算。只在对手短于最小加注时允许多报到最小合法额。 */
export function effectiveRaiseLimit(ctx: DecisionContext): number {
  const alreadyBet = ctx.maxRaiseTo - ctx.stack;
  return Math.min(ctx.maxRaiseTo, Math.max(ctx.minRaiseTo, alreadyBet + (ctx.effectiveStack ?? ctx.stack)));
}

function aggressive(ctx: DecisionContext, want: number, bluff = false): PlayerMove {
  if (!ctx.canBet && !ctx.canRaise) return passive(ctx, !bluff);
  const target = Math.min(effectiveRaiseLimit(ctx), Math.max(ctx.minRaiseTo, Math.round(want)));
  if (bluff) {
    // 即使最小加注很大也不将小额试探升级成全下。
    const paid = target - (ctx.maxRaiseTo - ctx.stack);
    const risk = Math.min(ctx.stack * 0.45, ctx.toCall + (ctx.pot + ctx.toCall) * 0.9);
    if (paid > Math.ceil(risk)) return passive(ctx, false);
  }
  return { type: ctx.canRaise ? 'raise' : 'bet', amount: target };
}

// 每行从左到右为优质牌、强牌、常规前位牌、后位牌、宽范围、防守边缘牌、其余牌。
// 入池与入池后主动加注分开控制，避免把松被动玩家变成最常加注的人。
const OPEN: Record<BotStyle, { play: number[]; raise: number[] }> = {
  tag:               { play: [1, 1, 0.97, 0.82, 0.14, 0.02, 0], raise: [0.97, 0.95, 0.92, 0.89, 0.66, 0.4, 0] },
  lag:               { play: [1, 1, 1, 0.98, 0.82, 0.27, 0.025], raise: [0.98, 0.97, 0.95, 0.92, 0.9, 0.81, 0.7] },
  'calling-station': { play: [1, 1, 1, 1, 0.95, 0.67, 0.12], raise: [0.75, 0.52, 0.31, 0.1, 0.04, 0.02, 0] },
  maniac:            { play: [1, 1, 1, 1, 0.99, 0.88, 0.34], raise: [0.99, 0.97, 0.96, 0.96, 0.95, 0.91, 0.82] },
};
const BANDS = [
  PREFLOP_RANGES.premium, PREFLOP_RANGES.threeBet, PREFLOP_RANGES.openEarly,
  PREFLOP_RANGES.openLate, STYLE_OPEN_RANGE['calling-station'], STYLE_OPEN_RANGE.maniac,
];

/** 边缘牌小额跟入。只给本来会弃的牌一次跟注机会，不提高加注频率。 */
function seeCheapFlop(ctx: DecisionContext, sp: StyleProfile, band: number, random: Random): boolean {
  if (ctx.canCheck || ctx.preflopRaises >= 2 || ctx.currentBet > 4 * ctx.bb || ctx.villains.some(v => v.allIn)) return false;
  const cost = ctx.toCall / Math.max(1, ctx.effectiveStack ?? ctx.stack);
  if (cost >= 0.1) return false;

  const [a, b] = ctx.hole;
  const high = Math.max(cardRank(a), cardRank(b));
  const low = Math.min(cardRank(a), cardRank(b));
  const playable = band <= 3 || a[1] === b[1] || high - low <= 2;
  const quality = playable ? 1 : high >= 11 ? 0.7 : 0.3;
  const discount = ctx.position === 'bb' || ctx.position === 'sb' || ctx.preflopLimpers > 0;
  const price = clamp01((0.1 - cost) / 0.06) * Math.min(1, 2 * ctx.bb / ctx.toCall);
  return random() < sp.lightCall * quality * price * (discount ? 1.2 : 1);
}

function preflop(ctx: DecisionContext, style: BotStyle, dp: DifficultyProfile, eq: number, random: Random): PlayerMove {
  const sp = STYLE[style];
  const cls = handClassOf(...ctx.hole);
  const index = BANDS.findIndex(b => b.has(cls));
  const band = index < 0 ? BANDS.length : index;
  const blind = ctx.position === 'sb' || ctx.position === 'bb';
  const late = ctx.position === 'btn' || ctx.position === 'late';
  const depth = (ctx.effectiveStack ?? ctx.stack) / ctx.bb;
  if (ctx.currentBet <= ctx.bb && !ctx.preflopRaises) {
    const chart = OPEN[style];
    const position = ctx.isHeadsUp ? 1.3 : ctx.position === 'btn' ? 1 : ctx.position === 'late' ? 0.84
      : ctx.position === 'early' ? 0.24 : ctx.position === 'middle' ? 0.5 : 0.72;
    const adjustment = 1 + (position - 1) * dp.positionSkill;
    const play = chart.play[band]! * (band < 3 ? 1 : adjustment);
    const error = band >= 3 ? dp.mistake * 0.35 : 0;
    if (random() >= clamp01(play + error)) return passive(ctx, seeCheapFlop(ctx, sp, band, random));
    const overlimp = ctx.preflopLimpers > 0 && band >= 3;
    const raise = chart.raise[band]! * (overlimp ? 0.65 : 1);
    if (random() >= raise || (!ctx.canRaise && !ctx.canBet)) return passive(ctx, true);
    if (depth <= 10 && band <= 2 && style !== 'calling-station') return aggressive(ctx, ctx.maxRaiseTo);
    const size = (late ? 2.2 : blind ? 3 : 2.5) + random() * 0.5 + ctx.preflopLimpers;
    return aggressive(ctx, size * ctx.bb, band >= 5);
  }

  const opener = ctx.villains.find(v => v.seat === ctx.aggressorSeat);
  const steal = blind && ctx.preflopRaises === 1 ? ((opener?.stealRate ?? 0.4) - 0.4) * dp.adapt : 0;
  const threeBet = ctx.preflopRaises >= 2;
  const pressure = ctx.toCall / Math.max(1, ctx.effectiveStack ?? ctx.stack);
  const premium = cls === 'AA' || cls === 'KK';
  const canReraise = ctx.canRaise && (premium || (band <= (threeBet ? 0 : 1) && eq > ctx.potOdds));
  if (canReraise && random() < (premium ? 0.92 : 0.64 * sp.aggression)) {
    return aggressive(ctx, depth <= 16 ? ctx.maxRaiseTo : ctx.currentBet * (blind ? 3.5 : 2.8));
  }
  // 诈唬再加注优先选带 A 阻断牌的同花牌，面对重注不做随机再加注。
  if (!threeBet && ctx.canRaise && pressure < 0.16 && cls.startsWith('A') && cls.endsWith('s')
      && random() < sp.bluffFreq * dp.bluffMul * (0.32 + steal)) {
    return aggressive(ctx, ctx.currentBet * (blind ? 3.5 : 2.8), true);
  }
  const defense = ctx.position === 'bb' ? PREFLOP_RANGES.bbDefend
    : ctx.position === 'sb' ? PREFLOP_RANGES.sbDefend : PREFLOP_RANGES.callOpen;
  const inRange = (threeBet ? PREFLOP_RANGES.callThreeBet : defense).has(cls);
  const margin = 0.085 - 0.1 * sp.stickiness - 0.13 * steal + (threeBet ? 0.025 : 0)
    + (inRange ? -0.035 : 0.055) + (pressure > 0.25 ? 0.04 : 0);
  const speculative = !threeBet && pressure < 0.08 &&
    ((inRange && band <= 3) || (style === 'calling-station' && band <= 4));
  const lowOffsuit = band >= 5 && cls.endsWith('o');
  const caution = lowOffsuit && style === 'tag' ? 0.09 : 0;
  const play = premium || eq > ctx.potOdds + margin + caution || (speculative && random() < 0.45 + sp.stickiness * 0.5);
  return passive(ctx, play || seeCheapFlop(ctx, sp, band, random));
}

/** 价值下注与诈唬共用同一组尺度。牌面、行动历史和对手倾向改变混合比例。 */
function betSize(ctx: DecisionContext, sp: StyleProfile, dp: DifficultyProfile, largeBias: number, random: Random) {
  const large = clamp01(0.22 + 0.27 * ctx.wetness + largeBias);
  const pick = random();
  const fraction = pick < large ? 0.82 : pick < large + 0.31 ? 0.56 : 0.34;
  const jitter = 1 + (random() - 0.5) * (0.35 - dp.sizeSkill * 0.22);
  return ctx.currentBet + (ctx.pot + ctx.toCall) * Math.min(0.9, fraction * sp.sizeBias * jitter);
}

function postflop(ctx: DecisionContext, sp: StyleProfile, dp: DifficultyProfile, eq: number, random: Random): PlayerMove {
  const hand = analyzeHand(ctx.hole, ctx.board);
  const active = ctx.villains.filter(v => !v.folded && !v.allIn);
  const meanFold = active.length ? active.reduce((sum, v) => sum + (v.foldRate ?? 0.4), 0) / active.length : 0.4;
  const foldBias = (meanFold - 0.4) * dp.adapt;
  const bettor = ctx.villains.find(v => v.seat === ctx.aggressorSeat);
  const prior = ctx.villains.find(v => v.seat === ctx.previousAggressorSeat);
  const multiway = Math.max(0, ctx.opponentsInHand - 1);
  const river = ctx.street === 'river';
  const draw = Math.min(1, hand.discountedOuts / 9);
  const blocker = hand.nutFlushBlocker && hand.category < 5 ? dp.adapt : 0;
  const continuation = ctx.initiative ? sp.barrel * dp.positionSkill : 0;
  const position = ctx.checkedTo || ctx.position === 'btn';
  const giveUp = ctx.street === 'turn' && ctx.checkedTo && prior?.actions.some(a => a.street === 'turn' && a.action === 'check')
    ? ((prior.missedBarrelRate ?? 0.5) - 0.5) * dp.adapt : 0;
  // 仍有人全下时，诈唬无法拿走主池。多人底池也显著减少纯空气施压。
  const canBluff = active.length === ctx.villains.length && active.length > 0;
  const bluffBase = canBluff ? sp.bluffFreq * dp.bluffMul * (1 + 1.5 * foldBias) / (1 + multiway * 0.8) : 0;
  const thin = hand.weakKicker || (hand.category === 1 && !hand.topPair && !hand.overpair);
  const strong = eq >= 0.8;

  if (ctx.canCheck) {
    if (!ctx.canBet) return { type: 'check' };
    const valueThreshold = 0.57 - sp.thinValue * 0.055 + 0.05 * foldBias + (thin ? 0.045 : 0);
    const value = eq < 0.36 ? 0 : sigmoid((eq - valueThreshold) * 14)
      * (strong ? Math.min(0.97, sp.aggression + 0.22) : Math.min(0.9, sp.aggression * 0.8));
    const trap = !river && strong && !multiway && random() < sp.trapFreq * (1 - ctx.wetness);
    if (trap) return { type: 'check' };
    const semi = draw * (0.65 + dp.adapt * 0.4) + (hand.backdoorFlush ? 0.12 : 0);
    const pressure = river ? 0.36 + 0.9 * blocker + continuation * 0.28
      : 0.26 + semi + continuation * (1 - 0.45 * ctx.wetness) + (position ? 0.15 : 0) + giveUp;
    const bluff = eq < 0.5 ? bluffBase * Math.max(0, pressure) : 0;
    const roll = random();
    if (roll >= clamp01(value + bluff)) return { type: 'check' };
    const asBluff = roll >= value || eq < 0.4;
    const largeBias = asBluff ? 0.1 + blocker * 0.12 : (strong ? 0.18 : -0.11) - foldBias * 0.4;
    const want = strong && ctx.spr < 1.1 ? ctx.maxRaiseTo : betSize(ctx, sp, dp, largeBias, random);
    return aggressive(ctx, want, asBluff);
  }

  const highAggression = ((river ? bettor?.riverBetRate : bettor?.aggression) ?? 0.4) - 0.4;
  const trap = strong && !river && random() < sp.trapFreq * (1 - ctx.wetness);
  const raiseProb = sigmoid((eq - 0.74) * 13) * sp.aggression * 0.8;
  if (!trap && ctx.canRaise && eq > 0.61 && random() < raiseProb) {
    return aggressive(ctx, ctx.spr < 1.25 ? ctx.maxRaiseTo : betSize(ctx, sp, dp, 0.1, random));
  }
  if (ctx.canRaise && eq < 0.5 && random() < bluffBase * (0.04 + draw * 0.38 + blocker * 0.12)) {
    return aggressive(ctx, betSize(ctx, sp, dp, 0.12, random), true);
  }

  // 抽样已含未来成牌概率。只为命中后还有筹码可赢的听牌计少量隐含赔率。
  const behind = Math.max(0, (ctx.effectiveStack ?? ctx.stack) - ctx.toCall);
  const implied = draw * Math.min(1, behind / Math.max(1, ctx.pot + ctx.toCall)) * dp.adapt * 0.055;
  const bluffCatch = highAggression * dp.adapt * (river ? 0.14 : 0.07);
  const margin = 0.055 - sp.stickiness * 0.1 - implied - bluffCatch + (thin && !position ? 0.025 : 0);
  const float = ctx.street === 'flop' && position ? ((bettor?.missedBarrelRate ?? 0.5) - 0.5) * dp.adapt * 0.1 : 0;
  if (strong || eq >= ctx.potOdds + margin - float) return passive(ctx, true);

  // 翻牌面对约 1/3 池以内的首次小注，有对子或补牌时偶尔多看一张。
  // 配对公共牌本身不算命中，也不在转牌、河牌延续这次宽松跟注。
  const smallFlopBet = ctx.street === 'flop' && ctx.potOdds <= 0.21
    && ctx.toCall === ctx.currentBet && ctx.toCall < 0.1 * (ctx.effectiveStack ?? ctx.stack)
    && active.length === ctx.villains.length
    && !active.some(v => v.actions.some(a => a.street === 'flop' && a.action === 'raise'));
  if (smallFlopBet) {
    const pair = ctx.hole[0][0] === ctx.hole[1][0] || ctx.hole.some(c => ctx.board.some(b => b[0] === c[0]));
    const potential = pair || hand.outs > 0 ? 1 : hand.backdoorFlush ? 0.45 : 0;
    const chance = sp.lightCall * potential * clamp01(eq / Math.max(ctx.potOdds, 0.01));
    if (random() < chance) return { type: 'call' };
  }
  return { type: 'fold' };
}

export function ruleFromEquity(
  ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty, equity: number, random: Random = Math.random,
): Decision {
  const sp = STYLE[style];
  const dp = DIFF[difficulty];
  const noisy = clamp01(equity + (random() - 0.5) * 2 * dp.noise);
  let move: PlayerMove;
  if (ctx.nuts === 'board') {
    move = passive(ctx, true);
  } else if (ctx.toCall > 0 && (ctx.stack <= ctx.toCall || ctx.villains.every(v => v.allIn))) {
    // 没有后续下注时，只比较可争夺池的期望份额。避免把额外覆盖筹码当成奖励。
    const margin = (0.45 - sp.stickiness) * 0.06;
    move = passive(ctx, noisy >= ctx.potOdds + margin);
  } else {
    move = ctx.street === 'preflop'
      ? preflop(ctx, style, dp, noisy, random)
      : postflop(ctx, sp, dp, noisy, random);
  }
  if (ctx.nuts === 'hero' && move.type === 'fold') move = { type: 'call' };
  return { move, source: 'rule', equity, reasoning: null };
}

/** 规则决策：自己先算胜率 */
export function ruleDecision(ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty): Decision {
  const eq = equityOf(ctx, DIFF[difficulty].iterations);
  return ruleFromEquity(ctx, style, difficulty, eq);
}

// ---------------------------------------------------------------------------
// 决策入口
// ---------------------------------------------------------------------------
export interface BotPersona {
  style: BotStyle;
  difficulty: BotDifficulty;
}

/** 常规动作由本地策略直接执行。模型只参与需要权衡的局面。 */
export function needsModel(ctx: DecisionContext, equity: number): boolean {
  if (ctx.nuts === 'board') return false;
  const closeCall = ctx.toCall > 0 && Math.abs(equity - ctx.potOdds) < 0.09;
  if (!ctx.canRaise && !ctx.canBet) return closeCall;
  if (ctx.street === 'preflop') return ctx.preflopRaises >= 2 || (ctx.currentBet > ctx.bb && closeCall);
  if (ctx.toCall > 0) return closeCall || ctx.toCall >= ctx.pot * 0.33 || ctx.opponentsInHand >= 2;
  return ctx.street === 'river' || !!ctx.initiative || ctx.opponentsInHand >= 2 || equity > 0.85;
}

function reasonableModelMove(ctx: DecisionContext, move: PlayerMove, eq: number): boolean {
  if (move.type === 'fold') return !ctx.nuts && eq < 0.92;
  const callOnly = move.type === 'call' || (move.type === 'allin' && ctx.maxRaiseTo <= ctx.currentBet);
  if (callOnly) return eq + 0.09 >= ctx.potOdds;
  if (move.type === 'check') return true;
  const amount = move.type === 'allin' ? ctx.maxRaiseTo : move.amount;
  if (amount > effectiveRaiseLimit(ctx)) return false;
  const extra = amount - (ctx.maxRaiseTo - ctx.stack);
  return eq >= 0.5 || (extra <= 0.45 * ctx.stack && amount <= ctx.currentBet + 0.9 * (ctx.pot + ctx.toCall));
}

/**
 * 机器人决策：范围化胜率 → 规则先验 → LLM 思考（三档难度思考深度不同）→ 规则兜底。
 */
export async function decide(ctx: DecisionContext, persona: BotPersona, signal?: AbortSignal): Promise<{ decision: Decision; thinkMs: number }> {
  const t0 = Date.now();
  const dp = DIFF[persona.difficulty];
  const equity = equityOf(ctx, dp.iterations);
  const prior = ruleFromEquity(ctx, persona.style, persona.difficulty, equity);

  let decision: Decision | null = null;
  if (shouldUseLlm(persona.difficulty) && needsModel(ctx, equity)) {
    const r = await llmDecision(ctx, persona.style, persona.difficulty, equity, prior, signal);
    if (r && reasonableModelMove(ctx, r.move, equity)) decision = { move: r.move, reasoning: r.reasoning, source: 'llm', equity };
  }
  if (!decision) decision = prior;
  return { decision, thinkMs: Date.now() - t0 };
}
