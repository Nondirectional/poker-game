import { cardIndex, FULL_DECK, RANK_CHARS } from './cards';
import { createEvaluator } from './handrank';
import { createRng, type Rng } from './rng';

/**
 * 胜率估算：preflop 用解析近似 + 查表；postflop 用 Monte Carlo。
 * 返回 [0,1]：本手牌对抗 n 个随机对手的期望胜率（平局计 0.5）。
 */
export interface EquityOptions {
  iterations?: number;
  rng?: Rng;
}

const evaluator = createEvaluator();

/** Chen 公式的简化版：单张牌强度 */
function chenRank(c: string): number {
  const r = RANK_CHARS.indexOf(c[0]!) + 2;
  return r === 14 ? 10 : r >= 12 ? r - 2 : r >= 10 ? r - 3 : r / 2;
}

/** 翻牌前牌力（0..1 的粗略胜率，对 1 个对手），用 Chen + 同花/连张修正 */
export function preflopStrength(c1: string, c2: string): number {
  const a = chenRank(c1);
  const b = chenRank(c2);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  const r1 = RANK_CHARS.indexOf(c1[0]!) + 2;
  const r2 = RANK_CHARS.indexOf(c2[0]!) + 2;
  let score = hi;
  if (r1 === r2) score = Math.max(5, a * 2); // 对子
  else {
    if (r1 !== r2) {
      const gap = Math.abs(r1 - r2) - 1;
      if (gap === 0) score += 1;
      else if (gap === 1) score += 0.5;
      if (gap <= 1 && hi < 12) score += 0.5;
    }
    if (c1[1] === c2[1]) score += 2;
  }
  void lo;
  // score 大致 0..20 → 转成对单一随机对手的胜率
  return clamp(0.25 + score / 40, 0.15, 0.93);
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/**
 * Monte Carlo 胜率。
 * @param hole 两张手牌
 * @param board 0/3/4/5 张公共牌
 * @param opponents 对手数量
 */
export function estimateEquity(hole: readonly [string, string], board: readonly string[], opponents: number, opts: EquityOptions = {}): number {
  const iters = opts.iterations ?? 600;
  const rng = opts.rng ?? createRng(Date.now() ^ (Math.random() * 0xffffffff));
  const opp = Math.max(1, opponents);
  if (board.length === 0 && iters < 200) {
    // 低预算时翻牌前直接用解析近似再按对手数折算
    return adjustForOpponents(preflopStrength(hole[0], hole[1]), opp);
  }
  const used = new Uint8Array(52);
  const h1 = cardIndex(hole[0]);
  const h2 = cardIndex(hole[1]);
  used[h1] = 1;
  used[h2] = 1;
  const boardIdx: number[] = [];
  for (const b of board) {
    const bi = cardIndex(b);
    used[bi] = 1;
    boardIdx.push(bi);
  }
  const need = 5 - boardIdx.length;
  const fullBoard: number[] = [...boardIdx, ...Array.from({ length: need }, () => 0)];
  let win = 0;
  // 可用牌池（固定，洗牌用部分 Fisher-Yates）
  const pool: number[] = [];
  for (let i = 0; i < 52; i++) if (!used[i]) pool.push(i);
  const oppHole: number[][] = Array.from({ length: opp }, () => [0, 0]);

  for (let it = 0; it < iters; it++) {
    // 部分洗牌：前 need + opp*2 张
    const drawCount = need + opp * 2;
    for (let k = 0; k < drawCount; k++) {
      const j = k + rng.int(pool.length - k);
      const tmp = pool[k]!;
      pool[k] = pool[j]!;
      pool[j] = tmp;
    }
    for (let k = 0; k < need; k++) fullBoard[boardIdx.length + k] = pool[k]!;
    for (let o = 0; o < opp; o++) {
      oppHole[o]![0] = pool[need + o * 2]!;
      oppHole[o]![1] = pool[need + o * 2 + 1]!;
    }
    const mine = evaluator.eval7([...fullBoard.slice(0, 5), h1, h2]);
    let best = -1;
    let tie = 0;
    for (let o = 0; o < opp; o++) {
      const v = evaluator.eval7([fullBoard[0]!, fullBoard[1]!, fullBoard[2]!, fullBoard[3]!, fullBoard[4]!, oppHole[o]![0]!, oppHole[o]![1]!]);
      if (v > mine) {
        best = v;
        break;
      }
      if (v === mine) tie++;
    }
    if (best > mine) continue;
    if (tie > 0) win += 1 / (tie + 1);
    else win += 1;
  }
  return win / iters;
}

function adjustForOpponents(oneVillain: number, opp: number): number {
  // 近似：p^n 修正（p 对单对手胜率）
  return Math.pow(oneVillain, opp) + (1 - Math.pow(oneVillain, opp)) * 0.08;
}

/** 牌的可读性：As Ks → "AKs"，Td 9c → "To" */
export function handLabel(c1: string, c2: string): string {
  const r1 = RANK_CHARS.indexOf(c1[0]!) + 2;
  const r2 = RANK_CHARS.indexOf(c2[0]!) + 2;
  const hi = Math.max(r1, r2);
  const lo = Math.min(r1, r2);
  const lab = (r: number): string => (r === 10 ? 'T' : r === 11 ? 'J' : r === 12 ? 'Q' : r === 13 ? 'K' : r === 14 ? 'A' : String(r));
  if (r1 === r2) return lab(hi) + lab(lo);
  return lab(hi) + lab(lo) + (c1[1] === c2[1] ? 's' : 'o');
}

export const DECK_INDICES: readonly number[] = FULL_DECK.map((_, i) => i);
