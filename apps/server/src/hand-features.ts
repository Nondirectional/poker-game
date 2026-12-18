import { cardIndex, cardRank, cardSuit, createEvaluator, describeHand, ranksOf, SUITS } from '@poker/engine';

const evaluator = createEvaluator();
const straights = Array.from({ length: 10 }, (_, i) =>
  Array.from({ length: 5 }, (_, j) => i + j + 1 === 1 ? 14 : i + j + 1));

export type StraightDraw = 'open' | 'gutshot' | 'double-gutshot' | null;

export interface Draws {
  straight: StraightDraw;
  flush: 'nut' | 'regular' | null;
  backdoorFlush: boolean;
  nutFlushBlocker: boolean;
  /** 下一张能补成顺子或同花的不同牌数。折算值仅供策略使用。 */
  outs: number;
  discountedOuts: number;
}

/** 只计算底牌实际参与的听牌。A 同时可作最低牌及最高牌。 */
export function drawsOf(hole: readonly string[], board: readonly string[]): Draws {
  const result: Draws = {
    straight: null, flush: null, backdoorFlush: false, nutFlushBlocker: false, outs: 0, discountedOuts: 0,
  };
  if (board.length < 3) return result;
  const boardRanks = new Set(board.map(cardRank));
  const paired = boardRanks.size !== board.length;
  const ranks = new Set([...boardRanks, ...hole.map(cardRank)]);
  const future = board.length < 5;
  let flushSuit: string | undefined;
  let madeFlush = false;
  const suits = new Map<string, number>();
  for (const suit of SUITS) {
    const onBoard = board.filter(c => cardSuit(c) === suit);
    suits.set(suit, onBoard.length);
    const held = hole.filter(c => cardSuit(c) === suit);
    if (onBoard.length + held.length >= 5) madeFlush = true;
    if (!held.length || onBoard.length < 1) continue;
    let highest = 14;
    while (onBoard.some(c => cardRank(c) === highest)) highest--;
    const hasNut = held.some(c => cardRank(c) === highest);
    if (hasNut && onBoard.length >= 3) result.nutFlushBlocker = true;
    if (future && onBoard.length + held.length === 4) {
      flushSuit = suit;
      result.flush = hasNut ? 'nut' : 'regular';
    }
    if (board.length === 3 && onBoard.length + held.length === 3) result.backdoorFlush = true;
  }
  if (!future || madeFlush) return result;
  const missing = new Set<number>();
  const madeStraight = straights.some(run => run.every(r => ranks.has(r)));
  if (!madeStraight) {
    for (const run of straights) {
      const absent = run.filter(r => !ranks.has(r));
      if (absent.length === 1 && run.some(r => ranks.has(r) && !boardRanks.has(r))) missing.add(absent[0]!);
    }
    if (missing.size === 1) result.straight = 'gutshot';
    if (missing.size > 1) {
      const open = straights.slice(0, -1).some((run, i) =>
        missing.has(run[0]!) && missing.has(i + 6) && run.slice(1).every(r => ranks.has(r)));
      result.straight = open ? 'open' : 'double-gutshot';
    }
  }

  // 同一张牌可能同时补顺和补花。公对面、低花和会补成对手同花的牌打折。
  const count = (rank: number, suit: string) => {
    const flush = suit === flushSuit;
    const quality = flush ? (result.flush === 'nut' ? 1 : 0.8) : (suits.get(suit)! >= 2 ? 0.55 : 1);
    result.outs++;
    result.discountedOuts += quality * (paired || boardRanks.has(rank) ? 0.75 : 1);
  };
  for (const rank of missing) for (const suit of SUITS) count(rank, suit);
  if (flushSuit) {
    const blocked = new Set([...hole, ...board].filter(c => cardSuit(c) === flushSuit).map(cardRank));
    for (let rank = 2; rank <= 14; rank++) if (!blocked.has(rank) && !missing.has(rank)) count(rank, flushSuit);
  }
  return result;
}

export function analyzeHand(hole: [string, string], board: string[]) {
  const score = evaluator.eval7([...hole, ...board].map(cardIndex));
  const category = score >>> 20;
  const ranks = ranksOf(score);
  const top = Math.max(...board.map(cardRank));
  const topPair = category === 1 && ranks[0] === top && hole.some(c => cardRank(c) === top);
  const overpair = category === 1 && ranks[0]! > top;
  const weakKicker = topPair && hole.some(c => cardRank(c) !== top && cardRank(c) < 10);
  const draws = drawsOf(hole, board);
  const description = [
    overpair ? '超对' : topPair ? (weakKicker ? '顶对弱踢脚' : '顶对') : describeHand(score),
    draws.flush === 'nut' ? '坚果同花听牌' : draws.flush ? '同花听牌' : '',
    draws.straight ? { open: '两头顺', gutshot: '卡顺', 'double-gutshot': '双卡顺' }[draws.straight] : '',
    draws.backdoorFlush ? '后门同花' : '',
    draws.nutFlushBlocker ? '持有最大同花阻断牌' : '',
    draws.outs ? `顺子和同花共 ${draws.outs} 张潜在补牌` : '',
  ].filter(Boolean).join('，');
  return { ...draws, category, topPair, overpair, weakKicker, description };
}

/** 河牌已发完，枚举余下 45 张牌的两张组合。只依赖公共信息与自己的阻断牌。 */
export function riverNuts(hole: [string, string], board: string[]): 'board' | 'hero' | null {
  if (board.length !== 5) return null;
  const table = board.map(cardIndex);
  const seven = [...table, ...hole.map(cardIndex)];
  const mine = evaluator.eval7(seven);
  const blocked = new Set(seven);
  for (let a = 0; a < 52; a++) {
    if (blocked.has(a)) continue;
    seven[5] = a;
    for (let b = a + 1; b < 52; b++) {
      if (blocked.has(b)) continue;
      seven[6] = b;
      if (evaluator.eval7(seven) > mine) return null;
    }
  }
  return evaluator.eval5(table) === mine ? 'board' : 'hero';
}
