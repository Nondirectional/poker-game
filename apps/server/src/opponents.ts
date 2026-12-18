/**
 * 对手建模：把对手过去的行为整理成可读的统计数据，并把"他这手牌可能是什么"
 * 收敛成一个手牌范围（Range），供胜率计算与 LLM 决策使用。
 *
 * 设计要点：
 *  - 统计数据只用于"调整范围宽度/激进度"，不做重度 ML；
 *  - 范围推断基于翻前动作形态（open / limp / 3bet / 冷跟 / 大盲过牌）+ 翻后激进度；
 *  - 所有函数都是纯函数，方便单测。
 */
import {
  createEvaluator,
  cardIndex,
  rangeWidth,
  parseRange,
  mergeRanges,
  type HandClass,
  type Range,
} from '@poker/engine';
import { drawsOf } from './hand-features';
import type { ActionType, BotStyle, Street } from '@poker/protocol';

// ---------------------------------------------------------------------------
// 统计
// ---------------------------------------------------------------------------

export interface OpponentStats {
  /** 记录到的手数 */
  hands: number;
  /** 翻前主动入池（跟注/加注）次数 */
  vpip: number;
  /** 翻前加注次数 */
  pfr: number;
  /** 翻前再加注（3bet+）次数 */
  threeBet: number;
  /** 看过翻牌的手数 */
  sawFlop: number;
  /** 翻后下注/加注次数 */
  betsPost: number;
  /** 翻后跟注次数 */
  callsPost: number;
  /** 面对下注/加注后弃牌次数 */
  foldsToBet: number;
  /** 面对下注/加注的总次数 */
  facedBet: number;
  stealChances: number;
  steals: number;
  turnChances: number;
  missedBarrels: number;
  riverChances: number;
  riverBets: number;
  /** 摊牌次数 */
  showdown: number;
  /** 摊牌获胜次数 */
  showdownWins: number;
  /** 累计净赢筹码 */
  net: number;
}

export function emptyStats(): OpponentStats {
  return {
    hands: 0,
    vpip: 0,
    pfr: 0,
    threeBet: 0,
    sawFlop: 0,
    betsPost: 0,
    callsPost: 0,
    foldsToBet: 0,
    facedBet: 0,
    stealChances: 0, steals: 0,
    turnChances: 0, missedBarrels: 0,
    riverChances: 0, riverBets: 0,
    showdown: 0,
    showdownWins: 0,
    net: 0,
  };
}

export interface HandActionRow {
  position?: string;
  playerId: string;
  street: Street;
  action: ActionType;
  /** 动作后该玩家在本街的累计下注 */
  streetTotal: number;
  /** 动作前本街最高下注 */
  facing: number;
  /** 该街大盲注额（用于判断是否算主动入池） */
  bb: number;
}

export interface HandResultRow {
  playerId: string;
  sawFlop: boolean;
  wentToShowdown: boolean;
  won: number;
  net: number;
}

/** 全下可能只是跟注，用本街总额识别是否提高了当前注。 */
export function isAggressive(a: Pick<ObservedAction, 'action' | 'streetTotal' | 'facing'>): boolean {
  return a.action === 'raise' || a.action === 'bet' || (a.action === 'allin' && a.streetTotal > a.facing);
}

/** 把一手的动作与结果并入统计表（原地修改）。 */
export function applyHand(
  table: Map<string, OpponentStats>,
  actions: readonly HandActionRow[],
  results: readonly HandResultRow[],
): void {
  const entered = new Set<string>();
  let flopAggressor: string | null = null;
  const raised = new Set<string>();
  const reraised = new Set<string>();
  for (const a of actions) {
    const aggressive = isAggressive(a);
    const called = a.action === 'call' || (a.action === 'allin' && !aggressive);
    if (a.street === 'preflop') {
      if (!entered.size && (a.position === 'btn' || a.position === 'late' || a.position === 'sb')) {
        const s = ensure(table, a.playerId);
        s.stealChances++;
        if (aggressive) s.steals++;
      }
      if (aggressive || called) entered.add(a.playerId);
      if (aggressive) {
        raised.add(a.playerId);
        if (a.facing > a.bb) reraised.add(a.playerId);
      }
    } else if (a.street !== 'showdown') {
      const s = ensure(table, a.playerId);
      if (a.street === 'flop' && aggressive) flopAggressor = a.playerId;
      if (a.street === 'turn' && a.playerId === flopAggressor && a.facing === 0) {
        s.turnChances++;
        if (a.action === 'check') s.missedBarrels++;
      }
      if (a.street === 'river' && a.facing === 0) {
        s.riverChances++;
        if (aggressive) s.riverBets++;
      }
      if (aggressive) s.betsPost++;
      if (called) s.callsPost++;
      if (a.facing > 0 && (aggressive || called || a.action === 'fold')) {
        s.facedBet++;
        if (a.action === 'fold') s.foldsToBet++;
      }
    }
  }
  for (const r of results) {
    const s = ensure(table, r.playerId);
    s.hands += 1;
    if (r.sawFlop) s.sawFlop += 1;
    if (r.wentToShowdown) s.showdown += 1;
    if (r.won > 0) {
      if (r.wentToShowdown) s.showdownWins += 1;
    }
    s.net += r.net;
    if (entered.has(r.playerId)) s.vpip++;
    if (raised.has(r.playerId)) s.pfr++;
    if (reraised.has(r.playerId)) s.threeBet++;
  }
}

function ensure(table: Map<string, OpponentStats>, id: string): OpponentStats {
  let s = table.get(id);
  if (!s) {
    s = emptyStats();
    table.set(id, s);
  }
  return s;
}

const ratio = (a: number, b: number, def = 0): number => (b > 0 ? a / b : def);

/** VPIP（主动入池率） */
export const vpipOf = (s: OpponentStats | undefined): number => ratio(s?.vpip ?? 0, s?.hands ?? 0, 0.28);
/** PFR（翻前加注率） */
export const pfrOf = (s: OpponentStats | undefined): number => ratio(s?.pfr ?? 0, s?.hands ?? 0, 0.18);
/** 翻后下注率（下注/加注 占 翻后动作 的比例） */
export const postAggroOf = (s: OpponentStats | undefined): number => {
  const bets = s?.betsPost ?? 0;
  const calls = s?.callsPost ?? 0;
  return ratio(bets, bets + calls, 0.4);
};
/** 面对下注的弃牌率 */
export const foldToBetOf = (s: OpponentStats | undefined): number => ratio(s?.foldsToBet ?? 0, s?.facedBet ?? 0, 0.4);

/** 生成给 LLM / 日志看的中文统计描述 */
export function describeStats(s: OpponentStats | undefined): string {
  if (!s || s.hands === 0) return '样本不足';
  const pct = (x: number): string => `${Math.round(x * 100)}%`;
  return [
    `${s.hands} 手样本`,
    `入池 ${pct(vpipOf(s))}`,
    `翻前加注 ${pct(pfrOf(s))}`,
    `翻后主动 ${pct(postAggroOf(s))}`,
    `遇注弃牌 ${pct(foldToBetOf(s))}`,
  ].join('，');
}

// ---------------------------------------------------------------------------
// 翻前基准范围
// ---------------------------------------------------------------------------

/** 各风格常见入池范围，供推断和起手牌分档使用。 */
export const STYLE_OPEN_RANGE: Record<BotStyle, Range> = {
  tag: parseRange('22+,A9s+,KTs+,QTs+,JTs,T9s,98s,87s,AJo+,KQo'),
  lag: parseRange('22+,A2s+,K6s+,Q7s+,J8s+,T7s+,96s+,86s+,75s+,65s,54s,A5o+,K9o+,Q9o+,J9o+,T8o+,98o'),
  'calling-station': parseRange('22+,A2s+,K5s+,Q7s+,J8s+,T7s+,96s+,85s+,74s+,64s+,53s+,A2o+,K8o+,Q8o+,J8o+,T8o+,97o+,87o,76o'),
  maniac: parseRange('22+,A2s+,K2s+,Q3s+,J4s+,T5s+,95s+,84s+,73s+,63s+,52s+,42s+,32s,A2o+,K3o+,Q5o+,J6o+,T6o+,95o+,85o+,74o+,64o+,53o+'),
};

/** 翻前基准范围（推断对手 & 机器人自身使用） */
export const PREFLOP_RANGES = {
  /** 前位开池 */
  openEarly: parseRange('22+,A9s+,KTs+,QTs+,JTs,T9s,98s,87s,AJo+,KQo'),
  /** 后位开池 */
  openLate: parseRange('22+,A2s+,K7s+,Q8s+,J8s+,T7s+,97s+,86s+,76s,65s,54s,A5o+,K9o+,Q9o+,J9o+,T9o'),
  /** 3bet */
  threeBet: parseRange('QQ+,AKs,AKo,AQs,A5s,99+,KQs'),
  /** 冷跟开池 */
  callOpen: parseRange('22-JJ,A2s-AQs,KTs-KQs,QTs+,JTs,T9s,98s,87s,76s,65s,AJo+,KJo+,QJo'),
  /** 跟注 3bet */
  callThreeBet: parseRange('TT-88,AQs,AJs,KQs,AKo,99,77'),
  /** 溜入（limp） */
  limp: parseRange('22-66,A2s-A9s,KTs,QTs,JTs,T9s,98s,87s,76s,A2o-A9o,K9o,Q9o,J9o,T9o,98o'),
  /** 大盲防守（对小幅加注） */
  bbDefend: parseRange('22+,A2s+,K5s+,Q7s+,J7s+,T7s+,96s+,85s+,75s+,64s+,54s,A2o+,K8o+,Q9o+,J9o+,T9o,98o,87o'),
  /** 按钮/小盲对小盲开池的防守 */
  sbDefend: parseRange('22+,A2s+,K8s+,Q8s+,J8s+,T8s+,97s+,86s+,76s,65s,A4o+,K9o+,Q9o+,J9o+,T9o'),
  premium: parseRange('QQ+,AKs,AKo'),
  shove: parseRange('TT+,AQs+,AKo'),
  shortShove: parseRange('55+,A8s+,ATo+,KTs+,KQo,QJs'),
  /** 任何两张 */
  any: parseRange('any'),
};

// ---------------------------------------------------------------------------
// 翻后：按牌面与激进度收窄
// ---------------------------------------------------------------------------

const evaluator = createEvaluator();

/** 成牌强度 0..1（粗略分档，够用即可） */
function madeStrength(hole: [string, string], board: string[]): number {
  if (board.length < 3) return 0.3;
  const idx = [...hole, ...board].map(cardIndex);
  const v = evaluator.eval7(idx);
  const cat = v >> 20;
  const base = [0.16, 0.34, 0.55, 0.72, 0.8, 0.86, 0.92, 0.98, 1][cat] ?? 0.4;
  // 同一档内按 kicker 微调
  const kick = ((v >> 16) & 0xf) / 15;
  return Math.min(1, base + kick * 0.03);
}

/** 该手牌类别在给定牌面上的代表组合（用于评分） */
function repsOf(cls: HandClass, board: string[]): Array<[string, string]> {
  const r1 = cls[0] ?? '2';
  const r2 = cls[1] ?? '2';
  const suited = cls[2] === 's';
  const dead = new Set(board);
  const suits = ['s', 'h', 'd', 'c'];
  const out: Array<[string, string]> = [];
  if (r1 === r2) {
    for (let i = 0; i < suits.length; i++) {
      for (let j = i + 1; j < suits.length; j++) {
        const a = r1 + suits[i];
        const b = r2 + suits[j];
        if (!dead.has(a) && !dead.has(b)) out.push([a, b]);
      }
    }
  } else if (suited) {
    for (const s of suits) {
      const a = r1 + s;
      const b = r2 + s;
      if (!dead.has(a) && !dead.has(b)) out.push([a, b]);
    }
  } else {
    for (const s1 of suits) {
      for (const s2 of suits) {
        if (s1 === s2) continue;
        const a = r1 + s1;
        const b = r2 + s2;
        if (!dead.has(a) && !dead.has(b)) out.push([a, b]);
      }
    }
  }
  return out;
}

/**
 * 翻后收窄：按"成牌强度 + 听牌"给出类别的可信度权重。
 * aggressive=true 表示该对手在这个牌面上主动下注/加注过。
 */
export function narrowPostflop(
  range: Range, board: string[], aggressive: boolean, keep = aggressive ? 0.55 : 0.85,
  scores = new Map<HandClass, number>(),
): Range {
  if (board.length < 3) return range;
  const scored: Array<{ c: HandClass; w: number; score: number }> = [];
  for (const [cls, weight] of range) {
    let score = scores.get(cls);
    if (score === undefined) {
      const reps = repsOf(cls, board);
      let sum = 0;
      for (const r of reps) {
        const made = madeStrength(r, board);
        const draw = board.length < 5 && made < 0.72 ? drawsOf(r, board).discountedOuts : 0;
        sum += Math.min(1, made + Math.min(0.35, draw * 0.036));
      }
      // 对同一种起手牌的可用花色求均值。负值表示所有组合都被公共牌阻断。
      score = reps.length ? sum / reps.length : -1;
      scores.set(cls, score);
    }
    if (score >= 0) scored.push({ c: cls, w: weight, score });
  }
  if (scored.length === 0) return range;
  scored.sort((a, b) => b.score - a.score);
  const cut = scored[Math.max(0, Math.min(scored.length - 1, Math.round(scored.length * keep) - 1))]?.score ?? 0;
  const out: Range = new Map();
  for (const s of scored) {
    // 阈值附近平滑，避免"一刀切"把范围切成可读的两截
    const r = s.score - cut;
    const soft = r > 0.04 ? 1 : r > -0.04 ? 0.55 : 0.12;
    const w = s.w * soft;
    if (w > 0.02) out.set(s.c, w);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 范围推断
// ---------------------------------------------------------------------------

export interface ObservedAction {
  seat: number;
  street: Street;
  action: ActionType;
  streetTotal: number;
  facing: number;
  potBefore?: number;
}

export interface InferInput {
  actions: readonly ObservedAction[];
  board: readonly string[];
  bb: number;
  style?: BotStyle;
  stats?: OpponentStats;
  position?: string;
  effectiveStart?: number;
}

/** 有限样本向默认值收缩，不能把一两次动作当作稳定倾向。 */
export function tendency(count: number, opportunities: number, prior = 0.4): number {
  return (count + 10 * prior) / (opportunities + 10);
}

function preflopRange(input: InferInput): Range {
  const { bb, style, stats, position } = input;
  const pre = input.actions.filter(a => a.street === 'preflop');
  const last = pre.at(-1);
  if (!last) return PREFLOP_RANGES.any;
  const late = position === 'btn' || position === 'late' || position === 'sb';
  const pressure = isAggressive(last);
  const size = Math.min(input.effectiveStart ?? Infinity, pressure ? last.streetTotal : last.facing) / bb;
  const loose = style === 'maniac' || style === 'lag';
  let base: Range;
  if (last.action === 'check') {
    // 大盲免费过牌可以持有几乎任意两张牌。
    return PREFLOP_RANGES.any;
  } else if (size >= 20 || (last.action === 'allin' && size >= 4)) {
    base = size <= 12 ? PREFLOP_RANGES.shortShove : PREFLOP_RANGES.shove;
    return loose ? mergeRanges(base, PREFLOP_RANGES.openEarly, 0.35) : base;
  } else if (pressure && (last.facing > bb || size >= 7)) {
    base = PREFLOP_RANGES.threeBet;
    if (loose) base = mergeRanges(base, PREFLOP_RANGES.openEarly, 0.35);
  } else if (pressure) {
    base = late ? PREFLOP_RANGES.openLate : PREFLOP_RANGES.openEarly;
    if (style) {
      if (style === 'calling-station') base = PREFLOP_RANGES.openEarly;
      else base = mergeRanges(STYLE_OPEN_RANGE[style], base, late ? 0.85 : 0.5);
    }
    if (size >= 4) base = mergeRanges(PREFLOP_RANGES.threeBet, base, 0.55);
  } else {
    const blind = position === 'bb' || position === 'sb';
    const calls = size <= 1 ? PREFLOP_RANGES.limp
      : size >= 6 ? PREFLOP_RANGES.callThreeBet
      : blind ? (position === 'bb' ? PREFLOP_RANGES.bbDefend : PREFLOP_RANGES.sbDefend)
      : PREFLOP_RANGES.callOpen;
    base = mergeRanges(calls, PREFLOP_RANGES.premium, 0.12);
    if (style === 'calling-station' || loose) base = mergeRanges(base, STYLE_OPEN_RANGE[style], size > 4 ? 0.24 : 0.65);
  }
  if (!stats || stats.hands < 8) return base;
  const prior = pressure ? 0.18 : 0.3;
  const observed = tendency(pressure ? stats.pfr : stats.vpip, stats.hands, prior);
  if (observed > prior) return mergeRanges(base, PREFLOP_RANGES.any, Math.min(0.35, (observed - prior) * 0.6));
  const tightened = new Map(base);
  for (const [cls, w] of base) {
    if (!PREFLOP_RANGES.threeBet.has(cls)) tightened.set(cls, w * Math.max(0.25, observed / prior));
  }
  return tightened;
}

// 同一手各座位共享公共牌数组。分街缓存 169 类手牌评分，不缓存玩家行为或胜率。
const boardScores = new WeakMap<readonly string[], Map<string, Map<HandClass, number>>>();

function scoresFor(board: readonly string[], visible: string[]) {
  let streets = boardScores.get(board);
  if (!streets) {
    streets = new Map();
    boardScores.set(board, streets);
  }
  const key = visible.join('');
  let scores = streets.get(key);
  if (!scores) {
    scores = new Map();
    streets.set(key, scores);
  }
  return scores;
}

/** 每街只使用当时已翻开的公共牌。大注、连续施压或再加注会进一步收紧范围。 */
export function inferRange(input: InferInput): Range {
  if (input.actions.some(a => a.action === 'fold')) return new Map();
  let range = preflopRange(input);
  const loose = input.style === 'maniac' || input.style === 'lag';
  for (const [street, length] of [['flop', 3], ['turn', 4], ['river', 5]] as const) {
    if (input.board.length < length) break;
    const actions = input.actions.filter(a => a.street === street);
    const aggressive = actions.findLast(isAggressive);
    const call = actions.some(a => a.action === 'call' || a.action === 'allin');
    if (!aggressive && !call) continue;
    const big = aggressive && (aggressive.facing > 0 ||
      (aggressive.potBefore && aggressive.streetTotal >= aggressive.potBefore * 0.8));
    const keep = aggressive ? (loose ? 0.72 : 0.58) - (big ? 0.17 : 0) : 0.82;
    const visible = input.board.slice(0, length);
    range = narrowPostflop(range, visible, !!aggressive, keep, scoresFor(input.board, visible));
  }
  return range;
}

/** 给 LLM 用的范围宽度描述 */
export function rangeWidthText(range: Range): string {
  const pct = rangeWidth(range) * 100;
  if (pct > 55) return `很宽（约 ${Math.round(pct)}% 手牌）`;
  if (pct > 30) return `偏宽（约 ${Math.round(pct)}% 手牌）`;
  if (pct > 15) return `中等（约 ${Math.round(pct)}% 手牌）`;
  if (pct > 6) return `偏紧（约 ${Math.round(pct)}% 手牌）`;
  return `很紧（约 ${Math.max(1, Math.round(pct))}% 手牌）`;
}

/** 本手对手的动作描述（给 LLM） */
export function describeActions(actions: readonly ObservedAction[], street: Street): string {
  const order: Street[] = ['preflop', 'flop', 'turn', 'river'];
  const names: Record<string, string> = { fold: '弃牌', check: '过牌', call: '跟注', bet: '下注', raise: '加注', allin: '全下' };
  const parts: string[] = [];
  for (const s of order) {
    if (order.indexOf(s) > order.indexOf(street)) break;
    const list = actions.filter((a) => a.street === s);
    if (list.length === 0) continue;
    parts.push(`${s === 'preflop' ? '翻前' : s === 'flop' ? '翻牌' : s === 'turn' ? '转牌' : '河牌'}：` + list.map((a) => names[a.action] ?? a.action).join('→'));
  }
  return parts.length ? parts.join('；') : '尚无动作';
}
