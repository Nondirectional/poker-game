import { handLabel, type EquityPot, type Hand } from '@poker/engine';
import type { BotStyle, BotDifficulty, Street } from '@poker/protocol';
import { riverNuts } from './hand-features';
import { textureOf, type DecisionContext, type OpponentInfo } from './bot';
import { applyHand, describeStats, inferRange, isAggressive, rangeWidthText, tendency, type ObservedAction, type OpponentStats } from './opponents';

export function actionSequence(h: Hand): ObservedAction[] {
  const high: Record<Street, number> = { preflop: h.blinds.bb, flop: 0, turn: 0, river: 0, showdown: 0 };
  // 从总投入减去所有主动动作得到开局盲注，包含短码不足盲注的情形。
  const refunds = h.showdown?.entries.reduce((sum, e) => sum + e.refunded, 0) ?? 0;
  let pot = refunds + h.players.reduce((sum, p) => sum + p.committed, 0) - h.actions.reduce((sum, a) => sum + a.amount, 0);
  return h.actions.map(a => {
    const facing = high[a.street];
    high[a.street] = Math.max(facing, a.streetTotal);
    const potBefore = pot;
    pot += a.amount;
    return { seat: h.seatOf(a.playerId)!, street: a.street, action: a.action, streetTotal: a.streetTotal, facing, potBefore };
  });
}

// 座位可能不连续。先按庄位旋转，再跳过按钮和两个盲位。
export function positionOf(h: Hand, seat: number): string {
  if (seat === h.dealerSeat) return 'btn';
  if (seat === h.smallBlindSeat) return 'sb';
  if (seat === h.bigBlindSeat) return 'bb';
  const seats = h.players.map(p => p.seat).sort((a, b) => a - b);
  const fromButton = (seats.indexOf(seat) - seats.indexOf(h.dealerSeat) + seats.length) % seats.length;
  if (fromButton === seats.length - 1) return 'late';
  return fromButton - 3 < Math.ceil((seats.length - 4) / 2) ? 'early' : 'middle';
}

/** 按跟注后的累计投入封顶，弃牌者贡献保留，短码全下者只参与较低层。 */
export function contestablePot(h: Hand, seat: number, call: number) {
  const hero = h.playerAt(seat)!;
  const cap = hero.committed + call;
  const opponents = h.active.filter(p => p.seat !== seat);
  const effectiveStack = Math.min(hero.stack, Math.max(call, ...opponents.map(p => p.committed + p.stack - hero.committed)));
  const levels = [...new Set([cap, ...opponents.filter(p => p.allIn && p.committed < cap).map(p => p.committed)])].sort((a, b) => a - b);
  const pots: EquityPot[] = [];
  let previous = 0;
  for (const level of levels) {
    const amount = h.players.reduce((sum, p) => {
      const paid = p === hero ? cap : p.committed;
      return sum + Math.max(0, Math.min(level, paid) - previous);
    }, 0);
    // 仍能行动者保留争池资格，尚未跟入的筹码不计收益。
    const eligible = opponents.flatMap((p, index) => !p.allIn || p.committed >= level ? [index] : []);
    if (amount > 0) pots.push({ amount, opponents: eligible });
    previous = level;
  }
  const total = pots.reduce((sum, p) => sum + p.amount, 0);
  return { pot: total - call, pots, effectiveStack, potOdds: total ? call / total : 0 };
}

/** 用已结束的手牌更新画像，不记录任何私牌。 */
export function observeHand(h: Hand, stats: Map<string, OpponentStats>) {
  if (!h.showdown) return;
  const seq = actionSequence(h);
  const rows = seq.map(a => ({
    ...a, playerId: h.playerAt(a.seat)!.id, position: positionOf(h, a.seat), bb: h.blinds.bb,
  }));
  const results = h.showdown.entries.map(entry => {
    const player = h.playerAt(entry.seat)!;
    const foldedPreflop = player.folded && player.lastAction?.street === 'preflop';
    return {
      playerId: player.id, sawFlop: h.board.length > 0 && !foldedPreflop,
      wentToShowdown: !h.showdown!.uncontested && !player.folded,
      won: entry.won, net: entry.won - player.committed,
    };
  });
  applyHand(stats, rows, results);
}

type Profile = { style: BotStyle | null; difficulty: BotDifficulty | null };

/** 实战与离线评测共用此入口。只取自己的底牌和对手公开信息。 */
export function decisionContext(
  h: Hand, seat: number, statsById: ReadonlyMap<string, OpponentStats>,
  profileAt: (seat: number) => Profile | undefined,
): DecisionContext {
  const p = h.playerAt(seat)!;
  const legal = h.legalMoves(seat);
  const { bb } = h.blinds;
  const toCall = legal.callAmount;
  const { pot, pots, potOdds, effectiveStack } = contestablePot(h, seat, toCall);
  const seq = actionSequence(h);
  const texture = textureOf(h.board);
  const villains: OpponentInfo[] = h.active.filter(x => x.seat !== seat).map(x => {
    const profile = profileAt(x.seat);
    const style = profile?.style ?? undefined;
    const actions = seq.filter(a => a.seat === x.seat);
    const stats = statsById.get(x.id);
    const range = inferRange({
      actions, board: h.board, bb, style, stats, position: positionOf(h, x.seat),
      effectiveStart: Math.min(p.stack + p.committed, x.stack + x.committed),
    });
    return {
      seat: x.seat, name: x.name, isBot: x.isBot, style, difficulty: profile?.difficulty ?? undefined,
      inHand: true, folded: false, allIn: x.allIn, stack: x.stack, streetBet: x.streetBet,
      committed: x.committed, actions, range, statsText: describeStats(stats), rangeText: rangeWidthText(range),
      // 少量观察向中性值收缩，避免一次弃牌就改变整桌策略。
      foldRate: stats ? tendency(stats.foldsToBet, stats.facedBet) : 0.4,
      aggression: stats ? tendency(stats.betsPost, stats.betsPost + stats.callsPost) : 0.4,
      stealRate: stats ? tendency(stats.steals, stats.stealChances) : 0.4,
      missedBarrelRate: stats ? tendency(stats.missedBarrels, stats.turnChances, 0.5) : 0.5,
      riverBetRate: stats ? tendency(stats.riverBets, stats.riverChances) : 0.4,
    };
  });

  const pre = seq.filter(a => a.street === 'preflop');
  const street = h.street === 'showdown' ? 'river' : h.street;
  const previous = { preflop: null, flop: 'preflop', turn: 'flop', river: 'turn' }[street];
  const lastBettor = seq.findLast(a => a.street === previous && isAggressive(a));
  const checkedTo = seq.some(a => a.street === street && a.action === 'check' && a.seat !== seat);
  const position = positionOf(h, seat);
  return {
    hole: [...p.cards], board: [...h.board], street, pot, pots, toCall, potOdds, effectiveStack,
    currentBet: h.currentBet, minRaiseTo: legal.minRaiseTo, maxRaiseTo: legal.maxRaiseTo,
    canCheck: legal.canCheck, canBet: legal.canBet, canRaise: legal.canRaise,
    stack: p.stack, committed: p.committed, opponents: h.players.length - 1,
    opponentsInHand: villains.length, position, isHeadsUp: h.players.length === 2,
    history: seq.map(a => `${a.street} #${a.seat} ${a.action} ${a.streetTotal}`).join('; '),
    handLabel: handLabel(...p.cards), bb, handStartStack: p.stack + p.committed,
    spr: effectiveStack / Math.max(1, pot),
    preflopRaises: pre.filter(isAggressive).length,
    preflopLimpers: pre.filter(a => a.action === 'call' && a.facing <= bb).length,
    initiative: lastBettor?.seat === seat, checkedTo, nuts: riverNuts(p.cards, h.board),
    aggressorSeat: seq.findLast(a => a.street === street && isAggressive(a))?.seat,
    previousAggressorSeat: lastBettor?.seat,
    villains, wetness: texture.wet, boardPaired: texture.paired,
  };
}
