import type { GameState, PlayerMove, RoomState, Seat, ShowdownInfo } from '@poker/protocol';
import type { Hand } from '@poker/engine';

export function describeAction(type: PlayerMove['type'], amount: number): string {
  switch (type) {
    case 'fold':
      return '弃牌';
    case 'check':
      return '过牌';
    case 'call':
      return amount > 0 ? `跟注 ${amount}` : '跟注';
    case 'bet':
      return `下注 ${amount}`;
    case 'raise':
      return `加注到 ${amount}`;
    case 'allin':
      return `全下 ${amount}`;
  }
}

/**
 * 身份与座位分别匹配。上一手结束后座位可能已换人，公开信息只取引擎的亮牌记录。
 */
export function gameView(
  room: RoomState, hand: Hand | null, showdown: ShowdownInfo | null,
  viewerId: string | null, turnDeadline: number,
): GameState {
  const live = !!hand && !hand.isComplete;
  const current = live ? hand.current : null;
  const seats = Array.from({ length: room.maxSeats }, (_, index): Seat => {
    const player = room.players.find(p => p.seat === index);
    const participant = hand?.playerAt(index);
    const hp = participant && participant.id === player?.id ? participant : null;
    const result = hp && showdown?.results.find(r => r.playerId === hp.id);
    const isYou = player?.id === viewerId;
    const isTurn = !!current && hp === current;
    const action = hp?.lastAction;
    return {
      index,
      playerId: player?.id ?? null,
      name: player?.name ?? null,
      isBot: player?.isBot ?? false,
      isHuman: !!player && !player.isBot,
      isYou,
      avatar: player?.avatar ?? null,
      stack: live && hp ? hp.stack : player?.stack ?? 0,
      committed: hp?.committed ?? 0,
      streetBet: hp?.streetBet ?? 0,
      folded: hp?.folded ?? false,
      allIn: live && !!hp?.allIn,
      inHand: live && !!hp,
      cards: hp && hp.id === viewerId ? [...hp.cards] : null,
      revealedCards: result?.cards ?? null,
      lastAction: action ? describeAction(action.action, action.action === 'call' ? action.amount : action.streetTotal) : null,
      lastActionStreet: action?.street ?? null,
      isDealer: !!hp && hand?.dealerSeat === index,
      isSb: !!hp && hand?.smallBlindSeat === index,
      isBb: !!hp && hand?.bigBlindSeat === index,
      wonAmount: result?.won ?? 0,
      isTurn,
      timeLeft: isTurn ? Math.max(0, Math.ceil((turnDeadline - Date.now()) / 1000)) : null,
    };
  });
  const last = hand?.actions.at(-1);
  const lastSeat = last && hand?.seatOf(last.playerId);
  return {
    handNumber: hand?.handNumber ?? 0,
    street: hand?.street ?? 'preflop',
    board: hand ? [...hand.board] : [],
    dealerIndex: hand?.dealerSeat ?? -1,
    sbIndex: hand?.smallBlindSeat ?? null,
    bbIndex: hand?.bigBlindSeat ?? null,
    blinds: room.blinds,
    currentBet: hand?.currentBet ?? 0,
    minRaise: hand?.minRaise ?? room.blinds.bb,
    legal: hand && current && current.id === viewerId ? hand.legalMoves(current.seat) : null,
    actionSeat: current?.seat ?? null,
    pots: hand?.potView() ?? { total: 0, main: 0, side: [] },
    seats,
    lastAction: last && lastSeat != null ? { ...last, seat: lastSeat } : null,
    showdown,
  };
}
