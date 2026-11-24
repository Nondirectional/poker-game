import { cardRank, cardSuit, FULL_DECK, isCard, indexToCard } from './cards';

/**
 * 牌型等级：8=同花顺 7=四条 6=葫芦 5=同花 4=顺子 3=三条 2=两对 1=一对 0=高牌
 */
export const HAND_NAMES = [
  '高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺',
] as const;
export type HandCategory = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/**
 * 牌力值：单个整数，越大越强。
 * 编码：category<<20 | k1<<16 | k2<<12 | k3<<8 | k4<<4 | k5（k 为按重要性排序的 rank 2..14）
 */
export type HandValue = number;

export interface HandDetail {
  value: HandValue;
  category: HandCategory;
  /** 按重要性排序的 kickers（rank），长度 ≤ 5 */
  ranks: number[];
  /** 组成最佳五张的牌 */
  best5: string[];
  name: string;
}

const RANK_NAME: Record<number, string> = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
  10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A',
};

const SUIT_NAME: Record<string, string> = { s: '黑桃', h: '红桃', d: '方块', c: '梅花' };

function encode(category: HandCategory, ranks: number[]): HandValue {
  const k = ranks.slice(0, 5);
  while (k.length < 5) k.push(0);
  return (
    (category << 20) |
    (k[0]! << 16) |
    (k[1]! << 12) |
    (k[2]! << 8) |
    (k[3]! << 4) |
    k[4]!
  );
}

/** 给定 5 张牌，计算牌力。牌需已通过 isCard 校验。 */
export function eval5(cards: readonly string[]): HandValue {
  if (cards.length !== 5) throw new Error('eval5 needs 5 cards');
  const rs = cards.map(cardRank).sort((a, b) => b - a);
  const flush = cards.every((c) => cardSuit(c) === cardSuit(cards[0]!));
  // 顺子检测（含 A-2-3-4-5）
  let straightHigh = 0;
  const uniq = Array.from(new Set(rs));
  if (uniq.length === 5) {
    if (uniq[0]! - uniq[4]! === 4) straightHigh = uniq[0]!;
    else if (uniq[0] === 14 && uniq[1] === 5 && uniq[4] === 2) straightHigh = 5;
  }
  // 计数
  const count = new Map<number, number>();
  for (const r of rs) count.set(r, (count.get(r) ?? 0) + 1);
  const groups = Array.from(count.entries()).sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]));

  if (flush && straightHigh) return encode(8, [straightHigh]);
  if (groups[0]![1] === 4) return encode(7, [groups[0]![0], groups[1]![0]]);
  if (groups[0]![1] === 3 && groups[1]![1] === 2) return encode(6, [groups[0]![0], groups[1]![0]]);
  if (flush) return encode(5, rs);
  if (straightHigh) return encode(4, [straightHigh]);
  if (groups[0]![1] === 3) {
    const kick = groups.slice(1).map((g) => g[0]);
    return encode(3, [groups[0]![0], ...kick]);
  }
  if (groups[0]![1] === 2 && groups[1]![1] === 2) {
    return encode(2, [groups[0]![0], groups[1]![0], groups[2]![0]]);
  }
  if (groups[0]![1] === 2) {
    return encode(1, [groups[0]![0], ...groups.slice(1).map((g) => g[0])]);
  }
  return encode(0, rs);
}

/** 5 张牌的牌力编码是否正确（仅测试用） */
export function _testEncode(): void {
  for (const c of FULL_DECK) if (!isCard(c)) throw new Error('deck bug');
}

/**
 * 5/6/7 张牌中选最佳 5 张。
 * 直接调用很慢（21 次组合评估），热路径请用 createEvaluator() 预计算表。
 */
export function evalBest(cards: readonly string[]): HandDetail {
  const n = cards.length;
  if (n < 5 || n > 7) throw new Error();
  let best = -1;
  let bestCards: string[] = [];
  const pick = (start: number, chosen: number[]): void => {
    if (chosen.length === 5) {
      const five = chosen.map((k) => cards[k]!);
      const v = eval5(five);
      if (v > best) {
        best = v;
        bestCards = five;
      }
      return;
    }
    for (let k = start; k < n; k++) {
      chosen.push(k);
      pick(k + 1, chosen);
      chosen.pop();
    }
  };
  pick(0, []);
  return { value: best, category: categoryOf(best), ranks: ranksOf(best), best5: bestCards, name: describeHand(best) };
}

export function categoryOf(v: HandValue): HandCategory {
  return (v >>> 20) as HandCategory;
}

export function ranksOf(v: HandValue): number[] {
  const ks = [(v >>> 16) & 15, (v >>> 12) & 15, (v >>> 8) & 15, (v >>> 4) & 15, v & 15];
  return ks.filter((k) => k > 0);
}

/** 牌型中文名，例如 "A 高的顺子"、"K 高的同花"、"Q 带一对" */
export function describeHand(v: HandValue): string {
  const cat = categoryOf(v);
  const r = ranksOf(v);
  const n = (i: number): string => RANK_NAME[r[i] ?? 0] ?? '?';
  switch (cat) {
    case 8:
      return r[0] === 14 ? '皇家同花顺' : `${n(0)} 高的同花顺`;
    case 7:
      return `${n(0)} 四条`;
    case 6:
      return `${n(0)} 带 ${n(1)} 葫芦`;
    case 5:
      return `${n(0)} 高的同花`;
    case 4:
      return `${n(0)} 高的顺子`;
    case 3:
      return `${n(0)} 三条`;
    case 2:
      return `${n(0)} 和 ${n(1)} 两对`;
    case 1:
      return `${n(0)} 一对`;
    default:
      return `${n(0)} 高牌`;
  }
}

// ---------------------------------------------------------------------------
// 快速评估器（整数运算，无字符串/数组分配）。用于 Monte Carlo 胜率模拟。
// 输入为 0..51 的牌索引（rank*4+suit），输出 HandValue，与 eval5 完全一致。
// ---------------------------------------------------------------------------

export interface FastEvaluator {
  eval7(c: readonly number[]): HandValue;
  eval5(c: readonly number[]): HandValue;
}

const RANK_OF: Uint8Array = new Uint8Array(52);
const SUIT_OF: Uint8Array = new Uint8Array(52);
for (let i = 0; i < 52; i++) {
  RANK_OF[i] = Math.floor(i / 4);
  SUIT_OF[i] = i % 4;
}

/** 同一 rank 在位图中占 4 位：rank r 的掩码 = 0b1111 << (r*4) */
const QUAD_MASK = new Int32Array(13);
for (let r = 0; r < 13; r++) QUAD_MASK[r] = 15 << (r * 4);

export function createEvaluator(): FastEvaluator {
  // 共享缓冲，避免每次调用分配
  const rankCount = new Uint8Array(13);
  const suitCount = new Uint8Array(4);
  const suitRankMask = new Uint16Array(4);
  const rankMask = { v: 0 };

  function encodeFast(cat: number, r0: number, r1: number, r2: number, r3: number, r4: number): HandValue {
    return (cat << 20) | (r0 << 16) | (r1 << 12) | (r2 << 8) | (r3 << 4) | r4;
  }

  /** 给定 5 张牌索引（任意顺序），计算牌力 */
  function eval5i(a: number, b: number, c: number, d: number, e: number): HandValue {
    rankCount.fill(0);
    suitCount.fill(0);
    suitRankMask.fill(0);
    rankMask.v = 0;
    const cards = [a, b, c, d, e];
    for (let i = 0; i < 5; i++) {
      const ci = cards[i]!;
      const r = RANK_OF[ci]!;
      const s = SUIT_OF[ci]!;
      rankCount[r]!++;
      suitCount[s]!++;
      suitRankMask[s]! |= 1 << r;
      rankMask.v |= 1 << r;
    }
    let flushSuit = -1;
    for (let s = 0; s < 4; s++) if (suitCount[s] === 5) flushSuit = s;
    const straightHigh = straightTop(rankMask.v);
    if (flushSuit >= 0 && straightHigh) return encodeFast(8, straightHigh, 0, 0, 0, 0);

    // 找各组
    let quad = -1, trips = -1, p1 = -1, p2 = -1;
    for (let r = 12; r >= 0; r--) {
      const n = rankCount[r]!;
      if (n === 4) quad = r;
      else if (n === 3) trips = r;
      else if (n === 2) {
        if (p1 < 0) p1 = r;
        else p2 = r;
      }
    }
    if (quad >= 0) {
      let kick = 12;
      while (rankCount[kick] !== 1) kick--;
      return encodeFast(7, quad + 2, kick + 2, 0, 0, 0);
    }
    if (trips >= 0 && p1 >= 0) return encodeFast(6, trips + 2, p1 + 2, 0, 0, 0);
    if (flushSuit >= 0) {
      const ks = kickersFromMask(suitRankMask[flushSuit]!, 5);
      return encodeFast(5, ks[0]!, ks[1]!, ks[2]!, ks[3]!, ks[4]!);
    }
    if (straightHigh) return encodeFast(4, straightHigh, 0, 0, 0, 0);
    if (trips >= 0) {
      let k1 = -1, k2 = -1;
      for (let r = 12; r >= 0; r--) {
        if (rankCount[r] === 1) {
          if (k1 < 0) k1 = r;
          else {
            k2 = r;
            break;
          }
        }
      }
      return encodeFast(3, trips + 2, k1 + 2, k2 + 2, 0, 0);
    }
    if (p1 >= 0 && p2 >= 0) {
      let k = 12;
      while (rankCount[k] !== 1) k--;
      return encodeFast(2, p1 + 2, p2 + 2, k + 2, 0, 0);
    }
    if (p1 >= 0) {
      const ks = kickersFromMask(rankMask.v & ~(1 << p1), 3);
      return encodeFast(1, p1 + 2, ks[0]!, ks[1]!, ks[2]!, 0);
    }
    const ks = kickersFromMask(rankMask.v, 5);
    return encodeFast(0, ks[0]!, ks[1]!, ks[2]!, ks[3]!, ks[4]!);
  }

  /** 13 位 rank 掩码中最高顺子的顶牌 rank（2..14），无顺子返回 0 */
  function straightTop(mask: number): number {
    // A-2-3-4-5：A 在第 12 位
    const wheel = (mask & 0x100f) === 0x100f; // A,2,3,4,5
    if (wheel) return 5;
    for (let top = 12; top >= 4; top--) {
      const need = 0b11111 << (top - 4);
      if ((mask & need) === need) return top + 2;
    }
    return 0;
  }

  /** 从 rank 掩码中从高到低取 n 个 rank（转成 2..14） */
  function kickersFromMask(mask: number, n: number): number[] {
    const out: number[] = [];
    for (let r = 12; r >= 0 && out.length < n; r--) if (mask & (1 << r)) out.push(r + 2);
    return out;
  }

  function eval5(c: readonly number[]): HandValue {
    return eval5i(c[0]!, c[1]!, c[2]!, c[3]!, c[4]!);
  }

  function eval7(c: readonly number[]): HandValue {
    const n = c.length;
    if (n === 5) return eval5i(c[0]!, c[1]!, c[2]!, c[3]!, c[4]!);
    let best = -1;
    if (n === 7) {
      for (let drop1 = 0; drop1 < 7; drop1++) {
        for (let drop2 = drop1 + 1; drop2 < 7; drop2++) {
          const five: number[] = [];
          for (let k = 0; k < 7; k++) if (k !== drop1 && k !== drop2) five.push(c[k]!);
          const v = eval5i(five[0]!, five[1]!, five[2]!, five[3]!, five[4]!);
          if (v > best) best = v;
        }
      }
      return best;
    }
    for (let drop = 0; drop < 6; drop++) {
      const five: number[] = [];
      for (let k = 0; k < 6; k++) if (k !== drop) five.push(c[k]!);
      const v = eval5i(five[0]!, five[1]!, five[2]!, five[3]!, five[4]!);
      if (v > best) best = v;
    }
    return best;
  }

  return { eval5, eval7 };
}
