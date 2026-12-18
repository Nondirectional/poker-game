/** 对手手牌范围（range）：169 类手牌 → 权重，以及"对抗带范围对手"的 Monte Carlo 胜率 */

import { RANK_CHARS, cardIndex, isCard } from './cards';
import { createEvaluator } from './handrank';
import { createRng, type Rng } from './rng';

/** 169 类手牌：'AA' | 'AKs' | 'AKo' | 'T9s' …（高张在前；对子不带 s/o 后缀） */
export type HandClass = string;

/** 权重 0..1 的范围表 */
export type Range = Map<HandClass, number>;

/** 匹配本次跟注后的可争夺池。对手下标对应 ranges 的顺序。 */
export interface EquityPot {
  amount: number;
  opponents: number[];
}

export interface RangeEquityOptions {
  pots?: readonly EquityPot[];
  iterations?: number;
  rng?: Rng;
}

const TOTAL_COMBOS = 1326;
const MAX_SAMPLE_TRIES = 40;

type ClassKind = 'pair' | 'suited' | 'offsuit';

interface ClassParts {
  /** 高张 rank 索引 0..12（对子时与 lo 相同） */
  hi: number;
  lo: number;
  kind: ClassKind;
}

const CLASS_RE = /^([2-9TJQKA])([2-9TJQKA])([SO])?$/;
const BARE_RE = /^([2-9TJQKA])([2-9TJQKA])$/;

function rankIdxOf(c: string): number {
  return RANK_CHARS.indexOf(c[0]!.toUpperCase());
}

/** 解析类别文本（大小写不敏感，未排序的对子也能识别） */
function classParts(cls: HandClass): ClassParts | null {
  const m = CLASS_RE.exec(cls.trim().toUpperCase());
  if (!m) return null;
  const a = RANK_CHARS.indexOf(m[1]!);
  const b = RANK_CHARS.indexOf(m[2]!);
  if (a < 0 || b < 0) return null;
  const suffix = m[3];
  if (a === b) return suffix ? null : { hi: a, lo: a, kind: 'pair' };
  if (!suffix) return null;
  return { hi: Math.max(a, b), lo: Math.min(a, b), kind: suffix === 'S' ? 'suited' : 'offsuit' };
}

function className(hi: number, lo: number, kind: ClassKind): HandClass {
  const h = RANK_CHARS[hi]!;
  const l = RANK_CHARS[lo]!;
  if (kind === 'pair') return h + h;
  return h + l + (kind === 'suited' ? 's' : 'o');
}

/** 两张具体牌 → 手牌类别。例：('As','Ks') => 'AKs'；('As','Kd') => 'AKo'；('7c','7d') => '77' */
export function handClassOf(c1: string, c2: string): HandClass {
  if (!isCard(c1)) throw new Error(`invalid card: ${c1}`);
  if (!isCard(c2)) throw new Error(`invalid card: ${c2}`);
  if (c1 === c2) throw new Error(`duplicate card: ${c1}`);
  const r1 = rankIdxOf(c1);
  const r2 = rankIdxOf(c2);
  if (r1 === r2) return className(r1, r1, 'pair');
  const hi = Math.max(r1, r2);
  const lo = Math.min(r1, r2);
  return className(hi, lo, c1[1] === c2[1] ? 'suited' : 'offsuit');
}

/** 类别的组合数：对子 6，同花 4，不同花 12；非法类别返回 0 */
export function classCombos(cls: HandClass): number {
  const p = classParts(cls);
  if (!p) return 0;
  return p.kind === 'pair' ? 6 : p.kind === 'suited' ? 4 : 12;
}

/**
 * 两张具体牌是否都未被 dead 占用。
 * @param dead 牌索引集合（0..51）或牌面字符串数组
 */
export function comboAlive(c1: string, c2: string, dead: ReadonlySet<number> | readonly string[]): boolean {
  if (!isCard(c1) || !isCard(c2) || c1 === c2) return false;
  const i1 = cardIndex(c1);
  const i2 = cardIndex(c2);
  if (Array.isArray(dead)) {
    for (const d of dead as readonly (string | number)[]) {
      const idx = typeof d === 'number' ? d : cardIndex(d);
      if (idx === i1 || idx === i2) return false;
    }
    return true;
  }
  const set = dead as ReadonlySet<number>;
  return !set.has(i1) && !set.has(i2);
}

function addAllClasses(out: Range): void {
  for (let r = 0; r < 13; r++) out.set(className(r, r, 'pair'), 1);
  for (let hi = 1; hi < 13; hi++) {
    for (let lo = 0; lo < hi; lo++) {
      out.set(className(hi, lo, 'suited'), 1);
      out.set(className(hi, lo, 'offsuit'), 1);
    }
  }
}

function addPlus(out: Range, base: string): void {
  const p = classParts(base);
  if (p) {
    if (p.kind === 'pair') {
      for (let r = p.hi; r < 13; r++) out.set(className(r, r, 'pair'), 1);
      return;
    }
    // 高张固定，低张从 base 一路到 high-1：'A2s+' => A2s..AKs
    for (let r = p.lo; r < p.hi; r++) out.set(className(p.hi, r, p.kind), 1);
    return;
  }
  // 省略后缀（'A2+'）：同花 + 不同花都算
  const m = BARE_RE.exec(base);
  if (!m) return;
  const a = RANK_CHARS.indexOf(m[1]!);
  const b = RANK_CHARS.indexOf(m[2]!);
  if (a === b) {
    for (let r = a; r < 13; r++) out.set(className(r, r, 'pair'), 1);
    return;
  }
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  for (let r = lo; r < hi; r++) {
    out.set(className(hi, r, 'suited'), 1);
    out.set(className(hi, r, 'offsuit'), 1);
  }
}

function addDash(out: Range, left: string, right: string): void {
  const p = classParts(left);
  const q = classParts(right);
  if (!p || !q) return;
  if (p.kind === 'pair' && q.kind === 'pair') {
    const lo = Math.min(p.hi, q.hi);
    const hi = Math.max(p.hi, q.hi);
    for (let r = lo; r <= hi; r++) out.set(className(r, r, 'pair'), 1);
    return;
  }
  // 只支持高张相同、后缀相同的区间：'K9s-KQs'
  if (p.kind !== q.kind || p.hi !== q.hi) return;
  const lo = Math.min(p.lo, q.lo);
  const hi = Math.max(p.lo, q.lo);
  for (let r = lo; r <= hi; r++) out.set(className(p.hi, r, p.kind), 1);
}

function addToken(out: Range, rawToken: string): void {
  const tok = rawToken.trim().toUpperCase();
  if (tok === '') return;
  if (tok === 'ANY' || tok === 'RANDOM') {
    addAllClasses(out);
    return;
  }
  if (tok.endsWith('+') && tok.length > 1) {
    addPlus(out, tok.slice(0, -1));
    return;
  }
  const dash = tok.indexOf('-');
  if (dash > 0 && dash < tok.length - 1 && tok.indexOf('-', dash + 1) < 0) {
    addDash(out, tok.slice(0, dash), tok.slice(dash + 1));
    return;
  }
  const p = classParts(tok);
  if (p) out.set(className(p.hi, p.lo, p.kind), 1);
}

/**
 * 解析范围文本。支持 'AA' 'AKs' '22+' 'A2s+' 'ATo+' 'K9s-KQs' 'QQ-99'，
 * 逗号/空格/分号分隔，大小写不敏感；'any' / 'random' => 全部 169 类；未知 token 忽略。
 */
export function parseRange(text: string): Range {
  const out: Range = new Map();
  for (const token of text.split(/[\s,;]+/)) addToken(out, token);
  return out;
}

/** 范围占全部 1326 种组合的比例（0..1） */
export function rangeWidth(r: Range): number {
  let combos = 0;
  for (const [cls, w] of r) {
    if (!(w > 0)) continue;
    combos += classCombos(cls) * Math.min(1, w);
  }
  const width = combos / TOTAL_COMBOS;
  return width < 0 ? 0 : width > 1 ? 1 : width;
}

/** 合并：结果权重 = max(a, b * weightB) */
export function mergeRanges(a: Range, b: Range, weightB = 1): Range {
  const out: Range = new Map(a);
  for (const [cls, w] of b) {
    const scaled = w * weightB;
    const v = scaled < 0 ? 0 : scaled > 1 ? 1 : scaled;
    const cur = out.get(cls) ?? 0;
    if (v > cur) out.set(cls, v);
  }
  return out;
}

/** 每类权重乘以 k 并截断到 [0,1] */
export function scaleRange(r: Range, k: number): Range {
  const out: Range = new Map();
  for (const [cls, w] of r) {
    const scaled = w * k;
    const v = scaled < 0 ? 0 : scaled > 1 ? 1 : scaled;
    if (v > 0) out.set(cls, v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 抽样用的预处理表
// ---------------------------------------------------------------------------

/** 一张展开表：cards[2i], cards[2i+1] 是第 i 个组合的两张牌索引，cumulative 为累计权重 */
interface ComboTable {
  cards: Int32Array;
  cumulative: Float64Array;
  total: number;
  count: number;
}

/** 类别 → 组合索引（只增不改，重复调用安全） */
const classIndexCache = new Map<HandClass, Int32Array>();
/** Range 对象 → 展开表（Range 不可变使用时可放心复用） */
const rangeTableCache = new WeakMap<Range, ComboTable>();

function classIndices(cls: HandClass): Int32Array {
  const cached = classIndexCache.get(cls);
  if (cached) return cached;
  const p = classParts(cls);
  const out: number[] = [];
  if (p) {
    if (p.kind === 'pair') {
      const base = p.hi * 4;
      for (let s1 = 0; s1 < 4; s1++) for (let s2 = s1 + 1; s2 < 4; s2++) out.push(base + s1, base + s2);
    } else if (p.kind === 'suited') {
      for (let s = 0; s < 4; s++) out.push(p.hi * 4 + s, p.lo * 4 + s);
    } else {
      for (let s1 = 0; s1 < 4; s1++) {
        for (let s2 = 0; s2 < 4; s2++) if (s1 !== s2) out.push(p.hi * 4 + s1, p.lo * 4 + s2);
      }
    }
  }
  const arr = Int32Array.from(out);
  classIndexCache.set(cls, arr);
  return arr;
}

function buildTable(r: Range): ComboTable {
  const cards: number[] = [];
  const weights: number[] = [];
  for (const [cls, w] of r) {
    if (!(w > 0)) continue;
    const idx = classIndices(cls);
    for (let k = 0; k + 1 < idx.length; k += 2) {
      cards.push(idx[k]!, idx[k + 1]!);
      weights.push(w);
    }
  }
  const n = weights.length;
  const cumulative = new Float64Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    total += weights[i]!;
    cumulative[i] = total;
  }
  return { cards: Int32Array.from(cards), cumulative, total, count: n };
}

function tableFor(r: Range | null | undefined): ComboTable | null {
  if (!r || r.size === 0) return null;
  let t = rangeTableCache.get(r);
  if (!t) {
    t = buildTable(r);
    rangeTableCache.set(r, t);
  }
  return t.total > 0 ? t : null;
}

/** 按累计权重抽一个组合下标 */
function pickIndex(table: ComboTable, rng: Rng): number {
  const r = rng.next() * table.total;
  let lo = 0;
  let hi = table.count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (table.cumulative[mid]! <= r) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 从剩余牌（used[i]===0）中均匀抽一张，返回 -1 表示无牌可抽 */
function drawFree(used: Uint8Array, rng: Rng): number {
  let n = 0;
  for (let i = 0; i < 52; i++) if (!used[i]) n++;
  if (n === 0) return -1;
  let k = rng.int(n);
  for (let i = 0; i < 52; i++) {
    if (used[i]) continue;
    if (k === 0) return i;
    k--;
  }
  return -1;
}

const evaluator = createEvaluator();

/**
 * 对抗若干"带范围的对手"的胜率。
 *
 * @param hole 自己的两张手牌
 * @param board 0/3/4/5 张公共牌
 * @param ranges 每个对手一个 Range；null/undefined 表示该对手按任意两张牌处理
 * @returns 胜率 [0,1]，平局按 1/(平局人数+1) 折算（与 estimateEquity 一致）
 */
export function estimateEquityVsRanges(
  hole: readonly [string, string],
  board: readonly string[],
  ranges: ReadonlyArray<Range | null | undefined>,
  opts: RangeEquityOptions = {},
): number {
  const h1 = cardIndex(hole[0]);
  const h2 = cardIndex(hole[1]);
  if (h1 === h2) throw new Error(`duplicate hole card: ${hole[0]}`);
  if (board.length > 5) throw new Error(`board has too many cards: ${board.length}`);

  const knownBoard: number[] = [];
  const used = new Uint8Array(52);
  used[h1] = 1;
  used[h2] = 1;
  for (const b of board) {
    const bi = cardIndex(b);
    if (used[bi]) throw new Error(`card used twice: ${b}`);
    used[bi] = 1;
    knownBoard.push(bi);
  }

  const iters = Math.max(1, Math.floor(opts.iterations ?? 600));
  const rng = opts.rng ?? createRng((Date.now() ^ (Math.random() * 0xffffffff)) >>> 0);
  const oppCount = ranges.length;
  const pots = opts.pots;
  const total = pots?.reduce((sum, p) => sum + p.amount, 0) ?? 0;
  // 同一轮共享对手手牌和公共牌，不为每个边池重新抽样。
  const scores = pots && total > 0 ? new Int32Array(oppCount) : null;
  const tables: (ComboTable | null)[] = new Array(oppCount);
  for (let o = 0; o < oppCount; o++) tables[o] = tableFor(ranges[o]);

  const need = 5 - knownBoard.length;
  const boardCards = new Int32Array(5);
  const oppCards = new Int32Array(Math.max(1, oppCount) * 2);

  // 每手牌固定 7 张（5 公共 + 2 手牌），复用数组避免迭代内分配
  const seven: number[] = [0, 0, 0, 0, 0, h1, h2];
  const oppSeven: number[] = [0, 0, 0, 0, 0, 0, 0];

  let win = 0;
  for (let it = 0; it < iters; it++) {
    // 重置占用：只保留自己的手牌与已知公共牌
    used.fill(0);
    used[h1] = 1;
    used[h2] = 1;
    for (let k = 0; k < knownBoard.length; k++) {
      const c = knownBoard[k]!;
      boardCards[k] = c;
      used[c] = 1;
    }

    // 1) 先按范围抽各对手的手牌（与手牌/已知公共牌/前面对手冲突时拒绝采样重试），
    //    再从剩余牌里补公共牌——等价于一次完整发牌，且不会因公共牌耗尽某类组合而失真。
    let deckExhausted = false;
    for (let o = 0; o < oppCount; o++) {
      const table = tables[o];
      let a = -1;
      let b = -1;
      if (table) {
        for (let t = 0; t < MAX_SAMPLE_TRIES; t++) {
          const idx = pickIndex(table, rng);
          const c1 = table.cards[idx * 2]!;
          const c2 = table.cards[idx * 2 + 1]!;
          if (!used[c1] && !used[c2]) {
            a = c1;
            b = c2;
            break;
          }
        }
      }
      if (a < 0) {
        // 兜底：从剩余牌中随机抽两张，保证循环一定能走完
        a = drawFree(used, rng);
        if (a >= 0) used[a] = 1;
        b = a >= 0 ? drawFree(used, rng) : -1;
        if (b < 0) {
          deckExhausted = true;
          break;
        }
      }
      used[a] = 1;
      used[b] = 1;
      oppCards[o * 2] = a;
      oppCards[o * 2 + 1] = b;
    }
    if (deckExhausted) continue;

    // 2) 补齐剩余公共牌
    for (let k = 0; k < need; k++) {
      const c = drawFree(used, rng);
      if (c < 0) break;
      used[c] = 1;
      boardCards[knownBoard.length + k] = c;
    }

    for (let k = 0; k < 5; k++) {
      seven[k] = boardCards[k]!;
      oppSeven[k] = boardCards[k]!;
    }

    const mine = evaluator.eval7(seven);
    if (scores && pots) {
      for (let o = 0; o < oppCount; o++) {
        oppSeven[5] = oppCards[o * 2]!;
        oppSeven[6] = oppCards[o * 2 + 1]!;
        scores[o] = evaluator.eval7(oppSeven);
      }
      for (const pot of pots) {
        let winners = 1;
        for (const index of pot.opponents) {
          if (scores[index]! > mine) { winners = 0; break; }
          if (scores[index] === mine) winners++;
        }
        if (winners) win += pot.amount / total / winners;
      }
      continue;
    }
    let beaten = false;
    let tie = 0;

    for (let o = 0; o < oppCount; o++) {
      oppSeven[5] = oppCards[o * 2]!;
      oppSeven[6] = oppCards[o * 2 + 1]!;
      const v = evaluator.eval7(oppSeven);
      if (v > mine) {
        beaten = true;
        break;
      }
      if (v === mine) tie++;
    }

    if (beaten) continue;
    win += tie > 0 ? 1 / (tie + 1) : 1;
  }

  return win / iters;
}
