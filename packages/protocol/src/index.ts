/**
 * 协议：客户端 ↔ 服务端 共享的类型。
 * 前端只依赖这个包 + 引擎的纯函数，不接触任何 IO。
 */

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';

/** 牌，例如 "As" "Td" "2c" */
export type Card = string;

export type BotStyle = 'tag' | 'lag' | 'calling-station' | 'maniac';

export type BotDifficulty = 'easy' | 'normal' | 'hard';

export const BOT_STYLE_LABEL: Record<BotStyle, string> = {
  tag: '稳健紧凶',
  lag: '灵活松凶',
  'calling-station': '跟注站',
  maniac: '疯子',
};

export const BOT_DIFFICULTY_LABEL: Record<BotDifficulty, string> = {
  easy: '简单',
  normal: '一般',
  hard: '困难',
};

export type PlayerId = string;

export type ActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

/** 玩家可以选择的动作；bet/raise 的 amount 为“本街下注总额” */
export type PlayerMove =
  | { type: 'fold' }
  | { type: 'check' }
  | { type: 'call' }
  | { type: 'bet'; amount: number }
  | { type: 'raise'; amount: number }
  | { type: 'allin' };

export interface PlayerAction {
  playerId: PlayerId;
  action: ActionType;
  /** 本次动作投入的筹码量 */
  amount: number;
  /** 动作后该玩家在本街的累计下注 */
  streetTotal: number;
  /** 动作发生在哪条街 */
  street: Street;
}

export interface Seat {
  index: number;
  playerId: PlayerId | null;
  name: string | null;
  isBot: boolean;
  isHuman: boolean;
  isYou: boolean;
  avatar: string | null;
  stack: number;
  /** 本手已投入的筹码总量（含盲注） */
  committed: number;
  /** 当前街已下注额 */
  streetBet: number;
  folded: boolean;
  allIn: boolean;
  inHand: boolean;
  /** 仅自己可见 */
  cards: [Card, Card] | null;
  /** 摊牌时公开 */
  revealedCards: [Card, Card] | null;
  /** 上一次动作的可读文本，例如 "加注到 60" */
  lastAction: string | null;
  /** 上一次动作发生在哪条街；前端只显示当前街的标签 */
  lastActionStreet: Street | null;
  isDealer: boolean;
  isSb: boolean;
  isBb: boolean;
  /** 摊牌后该玩家赢得的筹码 */
  wonAmount: number | null;
  isTurn: boolean;
  /** 轮到该玩家行动时的剩余秒数 */
  timeLeft: number | null;
}

export interface Pots {
  total: number;
  main: number;
  side: number[];
}

export interface ShowdownResult {
  seat: number;
  playerId: string;
  name: string;
  isBot: boolean;
  cards: [Card, Card] | null;
  handName: string;
  best5: Card[];
  won: number;
  /** 无人跟注的部分原路退回，不计胜场 */
  refunded: number;
}

export interface ShowdownInfo {
  results: ShowdownResult[];
  /** 所有人弃牌、只剩一人时为 true */
  uncontested: boolean;
  winnerSeat: number | null;
}

export interface LegalMoves {
  canCheck: boolean;
  canCall: boolean;
  callAmount: number;
  canBet: boolean;
  canRaise: boolean;
  minRaiseTo: number;
  maxRaiseTo: number;
  /** 可全下时的本街总额，不可全下为 0 */
  allInAmount: number;
}

export interface GameState {
  /** 只发给当前行动者 */
  legal: LegalMoves | null;
  handNumber: number;
  street: Street;
  board: Card[];
  dealerIndex: number;
  sbIndex: number | null;
  bbIndex: number | null;
  blinds: { sb: number; bb: number };
  currentBet: number;
  minRaise: number;
  actionSeat: number | null;
  pots: Pots;
  seats: Seat[];
  lastAction: (PlayerAction & { seat: number }) | null;
  showdown: ShowdownInfo | null;
}

// ---- 客户端 → 服务端 ----

export interface CreateRoomMsg {
  type: 'create_room';
  name: string;
  avatar: string;
}

export interface JoinRoomMsg {
  type: 'join_room';
  code: string;
  name: string;
  avatar: string;
}

/** 9 个座位沿椭圆分布的角度（从顶部顺时针，度），前端排版与自动选座共用 */
export const SEAT_ANGLES = [-90, -52, -12, 26, 70, 114, 154, 194, 232] as const;

/** 两个座位在椭圆上的角度间隔（度，0–180） */
export function seatAngleGap(a: number, b: number): number {
  const n = SEAT_ANGLES.length;
  const ang = (i: number): number => SEAT_ANGLES[((i % n) + n) % n] ?? 0;
  return Math.abs(((ang(a) - ang(b) + 540) % 360) - 180);
}

/**
 * 自动选座：给定已占座位集合，返回推荐的空位——
 * 无人时坐 0 号位（顶部）；否则选"与最近已占座位角度差最大"的空位，让玩家在椭圆上尽量分散，
 * 避免相邻座位块互相遮挡。没有空位返回 -1。
 */
export function pickFreeSeat(isTaken: (seat: number) => boolean, seatCount: number = SEAT_ANGLES.length): number {
  const taken: number[] = [];
  for (let i = 0; i < seatCount; i++) if (isTaken(i)) taken.push(i);
  if (taken.length === 0) return seatCount > 0 ? 0 : -1;
  let best = -1;
  let bestGap = -1;
  for (let i = 0; i < seatCount; i++) {
    if (isTaken(i)) continue;
    const gap = Math.min(...taken.map((t) => seatAngleGap(i, t)));
    if (gap > bestGap) {
      bestGap = gap;
      best = i;
    }
  }
  return best;
}

export interface SitMsg {
  type: 'sit';
  seat: number;
}

export interface StandUpMsg {
  type: 'stand_up';
}

export interface ActMsg {
  type: 'act';
  move: PlayerMove;
}

export interface StartHandMsg {
  type: 'start_hand';
}

export interface AddBotMsg {
  type: 'add_bot';
  seat: number;
  style: BotStyle;
  difficulty: BotDifficulty;
}

export interface RemoveBotMsg {
  type: 'remove_bot';
  seat: number;
}

export interface SetBlindsMsg {
  type: 'set_blinds';
  sb: number;
  bb: number;
}

export interface RebuyMsg {
  type: 'rebuy';
  /** 买入金额（ chips ）。不传或 <=0 用默认买入；超过上限会被拒绝 */
  amount?: number;
}

export interface LeaveSeatMsg {
  type: 'leave_seat';
}

export interface ClientChatMsg {
  type: 'chat';
  text: string;
}

export interface ReconnectMsg {
  type: 'reconnect';
  resumeKey: string;
  code: string;
  playerId: string;
  name: string;
  avatar: string;
  /** 已登录账号的 token，用于重连后恢复登录态 */
  token?: string;
}

export interface PingMsg {
  type: 'ping';
  t: number;
}



// ---- 服务端 → 客户端 ----

export interface PongMsg {
  type: 'pong';
  t: number;
}

export interface RoomPlayer {
  id: PlayerId;
  name: string;
  avatar: string;
  seat: number | null;
  stack: number;
  connected: boolean;
  isBot: boolean;
  style: BotStyle | null;
  difficulty: BotDifficulty | null;
  ready: boolean;
}

export interface LastActionWithSeat extends PlayerAction {
  seat: number;
}

export interface RoomState {
  id: string;
  code: string;
  players: RoomPlayer[];
  maxSeats: number;
  blinds: { sb: number; bb: number };
  startingStack: number;
  handInProgress: boolean;
  hostId: PlayerId | null;
  /** 重新买入规则 */
  rebuy: RebuyRule;
}

/** 重新买入（补码）规则 */
export interface RebuyRule {
  /** 单次买入的默认金额 */
  default: number;
  /** 单次买入的最小 / 最大金额（含） */
  min: number;
  max: number;
  /** 手牌进行中是否允许补码（补码的筹码在下一手生效） */
  allowedDuringHand: boolean;
}

export interface YourIdMsg {
  type: 'your_id';
  playerId: PlayerId;
}

export interface JoinedMsg {
  type: 'joined';
  resumeKey: string;
  roomId: string;
  code: string;
  playerId: PlayerId;
}

export interface RoomStateMsg {
  type: 'room_state';
  room: RoomState;
}

export interface GameStateMsg {
  type: 'game_state';
  state: GameState;
}

export interface ChatMsg {
  type: 'chat';
  from: string;
  fromName: string;
  text: string;
}

export interface ActionLogMsg {
  type: 'action_log';
  handNumber: number;
  seat: number;
  name: string;
  action: ActionType;
  amount: number;
  text: string;
}

export interface ErrorMsg {
  type: 'error';
  message: string;
}

export type ServerMsg =
  | { type: 'reconnect_failed'; message: string }
  | YourIdMsg
  | JoinedMsg
  | RoomStateMsg
  | GameStateMsg
  | ChatMsg
  | ActionLogMsg
  | ErrorMsg
  | PongMsg
  | AuthOkMsg
  | AuthFailMsg
  | LeaderboardMsg;

// ---- 账号与排行榜 ----

/** 登录/注册（用户名不存在时自动注册）。密码为简易口令，服务端加盐哈希后存储 */
export interface LoginMsg {
  type: 'login';
  username?: string;
  password?: string;
  token?: string;
  nick?: string;
  avatar?: string;
}

/** 登出当前账号（回到游客身份） */
export interface LogoutMsg {
  type: 'logout';
}

export interface AuthOkMsg {
  type: 'auth_ok';
  token: string;
  /** 登出时为 null（token 为空串） */
  user: UserProfile | null;
}

export interface AuthFailMsg {
  type: 'auth_fail';
  message: string;
}

export interface UserProfile {
  id: string;
  username: string;
  nick: string;
  avatar: string;
  /** 累计手牌数 / 胜场（赢下任意一个池即算胜） */
  hands: number;
  wins: number;
  /** 累计净盈亏（本手盈亏逐手累加，仅真人） */
  net: number;
  /** 累计买入（每次入座 = 起始筹码，每次补码 = 补码金额） */
  buyin: number;
  createdAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  username: string;
  nick: string;
  avatar: string;
  hands: number;
  wins: number;
  net: number;
  /** 本人在榜单中的名次；未上榜为 null */
  isYou: boolean;
}

export interface LeaderboardMsg {
  type: 'leaderboard';
  entries: LeaderboardEntry[];
  /** 榜单总数 */
  total: number;
  updatedAt: number;
}

export type ClientMsg =
  | CreateRoomMsg
  | JoinRoomMsg
  | SitMsg
  | StandUpMsg
  | ActMsg
  | StartHandMsg
  | AddBotMsg
  | RemoveBotMsg
  | SetBlindsMsg
  | RebuyMsg
  | LeaveSeatMsg
  | ClientChatMsg
  | ReconnectMsg
  | LoginMsg
  | LogoutMsg
  | PingMsg;
