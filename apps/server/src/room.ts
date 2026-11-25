import { pickFreeSeat } from '@poker/protocol';
import type { GameState, PlayerMove, RoomPlayer, RoomState, ServerMsg, ShowdownInfo, BotStyle, BotDifficulty, Seat, RebuyRule, Street, ActionType } from '@poker/protocol';
import { Hand, createRng, describeHand, handLabel, type HandPlayer } from '@poker/engine';
import { config } from './config';
import { saveHand, upsertPlayer } from './db';
import { addBuyin, recordHandResults } from './auth';
import { decide, randomTableTalk, textureOf, type DecisionContext, type BotPersona, type OpponentInfo } from './bot';
import {
  applyHand,
  describeStats,
  inferRange,
  rangeWidthText,
  type HandActionRow,
  type HandResultRow,
  type ObservedAction,
  type OpponentStats,
} from './opponents';
import { sanitizeSay, shouldUseLlm } from './llm';
import { UserFacingError } from './errors';

type Send = (msg: ServerMsg) => void;

interface Occupant {
  player: RoomPlayer;
  /** null = 机器人或已断线 */
  send: Send | null;
  /** 已登录账号的 user id；游客 / 机器人为 null */
  userId: string | null;
  /** 本手开始时的筹码（用于计算本手盈亏并累计到账号） */
  handStart: number | null;
}

type Legal = ReturnType<Hand['legalMoves']>;

const BOT_NAMES: Record<BotStyle, string[]> = {
  tag: ['稳健老王', '冷静的Anna', 'Lions'],
  lag: ['小钢炮', '风一样的Tom', '逆风飞扬'],
  'calling-station': ['老好人', '跟注侠', '佛系大叔'],
  maniac: ['疯子阿豪', '梭哈狂魔', '烈焰Jimmy'],
};
const BOT_AVATARS = ['🤖', '🦈', '🦁', '🦊', '🐯', '🐼', '🦉', '🐢', '🎩', '🃏', '😈', '👾'];
const STYLE_CN: Record<BotStyle, string> = { tag: '紧凶', lag: '松凶', 'calling-station': '跟注站', maniac: '疯子' };
const DIFF_CN: Record<BotDifficulty, string> = { easy: '易', normal: '中', hard: '难' };

export function randomCode(len = 6): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = crypto.getRandomValues(new Uint32Array(len));
  let s = '';
  for (let i = 0; i < len; i++) s += alphabet[buf[i]! % alphabet.length];
  return s;
}

function rotate<T>(arr: T[], k: number): T[] {
  if (arr.length === 0) return arr;
  const i = ((k % arr.length) + arr.length) % arr.length;
  return [...arr.slice(i), ...arr.slice(0, i)];
}

export function isLegal(move: PlayerMove, legal: Legal): boolean {
  switch (move?.type) {
    case 'fold':
      return !legal.canCheck;
    case 'check':
      return legal.canCheck;
    case 'call':
      return legal.canCall;
    case 'bet':
      return legal.canBet && isFinite(move.amount) && move.amount >= legal.minRaiseTo && move.amount <= legal.maxRaiseTo;
    case 'raise':
      return legal.canRaise && isFinite(move.amount) && move.amount >= legal.minRaiseTo && move.amount <= legal.maxRaiseTo;
    case 'allin':
      return legal.allInAmount > 0;
    default:
      return false;
  }
}

/** 给人类玩家的动作校验：返回具体原因，便于客户端提示 */
export function illegalReason(move: PlayerMove, legal: Legal): string | null {
  if (!move || typeof move.type !== 'string') return '动作格式错误';
  switch (move.type) {
    case 'fold':
      return legal.canCheck ? '可以免费过牌，确定要弃牌？（请用过牌）' : null;
    case 'check':
      return legal.canCheck ? null : '当前无法过牌，需跟注';
    case 'call':
      return legal.canCall ? null : '无需跟注';
    case 'bet':
    case 'raise': {
      if (typeof move.amount !== 'number' || !isFinite(move.amount)) return '下注金额无效';
      if (move.type === 'bet' ? !legal.canBet : !legal.canRaise) return '当前不能加注';
      if (move.amount < legal.minRaiseTo) return `至少加注到 ${legal.minRaiseTo}`;
      if (move.amount > legal.maxRaiseTo) return '筹码不足';
      return null;
    }
    case 'allin':
      return legal.allInAmount > 0 ? null : '当前不能全下';
    default:
      return '未知动作';
  }
}

export function fallbackMove(legal: Legal): PlayerMove {
  if (legal.canCheck) return { type: 'check' };
  if (legal.canCall) return { type: 'call' };
  return { type: 'fold' };
}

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

export class Room {
  readonly id: string;
  readonly code: string;
  private occupants: (Occupant | null)[] = Array.from({ length: config.maxSeats }, () => null);
  private standing: Occupant[] = [];
  private hostId: string | null = null;
  private hand: Hand | null = null;
  private handNumber = 0;
  private sb = 10;
  private bb = 20;
  private actionTimer: NodeJS.Timeout | null = null;
  private botTimer: NodeJS.Timeout | null = null;
  private autoStartTimer: NodeJS.Timeout | null = null;
  private turnDeadline = 0;
  private gen = 0;
  private lastResult: ShowdownInfo | null = null;
  private actionLog: Array<{ handNumber: number; seat: number; name: string; action: PlayerMove['type']; amount: number }> = [];
  private handHistory: string[] = [];
  /** 对手画像（按 playerId），跨手累计，用于范围推断与剥削 */
  private readonly opponents = new Map<string, OpponentStats>();

  constructor(id: string, code: string, private readonly onRemove: (room: Room) => void) {
    this.id = id;
    this.code = code;
  }

  // ---------------------------------------------------------------------
  // 查询
  // ---------------------------------------------------------------------

  get host(): string | null {
    return this.hostId;
  }

  get blinds(): { sb: number; bb: number } {
    return { sb: this.sb, bb: this.bb };
  }

  get inProgress(): boolean {
    return this.hand !== null && !this.hand.isComplete;
  }

  players(): RoomPlayer[] {
    return this.occupantList().map((o) => o.player);
  }

  /** 所有人类玩家（含站立者） */
  humans(): Occupant[] {
    return [...this.occupantList(), ...this.standing].filter((o) => !o.player.isBot);
  }

  private occupantList(): Occupant[] {
    return this.occupants.filter((o): o is Occupant => o !== null);
  }

  private alive(): Occupant[] {
    return this.occupantList().filter((o) => o.player.stack > 0);
  }

  seatOf(playerId: string): number {
    return this.occupants.findIndex((o) => o?.player.id === playerId);
  }

  private findOccupant(playerId: string): Occupant | undefined {
    return this.occupantList().find((o) => o.player.id === playerId) ?? this.standing.find((o) => o.player.id === playerId);
  }

  roomState(): RoomState {
    return {
      id: this.id,
      code: this.code,
      players: this.players(),
      maxSeats: config.maxSeats,
      blinds: { sb: this.sb, bb: this.bb },
      startingStack: config.startingStack,
      handInProgress: this.inProgress,
      hostId: this.hostId,
      rebuy: this.rebuyRule(),
    };
  }

  /** 重新买入规则：最小 = 1 个大盲；最大 = max(起始筹码×5, 起始筹码)，并受环境变量 REBUY_MIN/REBUY_MAX 约束 */
  rebuyRule(): RebuyRule {
    const autoMin = Math.max(1, this.bb);
    const autoMax = Math.max(this.bb * 2, config.startingStack * 5);
    let min = config.rebuyMin > 0 ? config.rebuyMin : autoMin;
    let max = config.rebuyMax > 0 ? config.rebuyMax : autoMax;
    min = Math.max(1, Math.min(min, max));
    return { default: config.startingStack, min, max, allowedDuringHand: true };
  }

  /** 生成面向 viewerId 的个性化 GameState（其他人的手牌隐藏） */
  /** 尚未开过牌时，用房间里的座位信息构造一个"空闲态"视图，让前端能渲染牌桌和座位 */
  private idleState(viewerId: string | null): GameState {
    const seats: Seat[] = [];
    for (let i = 0; i < config.maxSeats; i++) {
      const o = this.occupants[i];
      seats.push({
        index: i,
        playerId: o?.player.id ?? null,
        name: o?.player.name ?? null,
        isBot: o?.player.isBot ?? false,
        isHuman: o ? !o.player.isBot : false,
        isYou: !!o && o.player.id === viewerId,
        avatar: o?.player.avatar ?? null,
        stack: o?.player.stack ?? 0,
        committed: 0,
        streetBet: 0,
        folded: false,
        allIn: false,
        inHand: false,
        cards: null,
        revealedCards: null,
        lastAction: null,
        lastActionStreet: null,
        isDealer: false,
        isSb: false,
        isBb: false,
        wonAmount: 0,
        isTurn: false,
        timeLeft: null,
      });
    }
    return {
      handNumber: 0,
      street: 'preflop',
      board: [],
      dealerIndex: -1,
      sbIndex: null,
      bbIndex: null,
      blinds: { sb: this.sb, bb: this.bb },
      currentBet: 0,
      minRaise: this.bb,
      actionSeat: null,
      pots: { total: 0, main: 0, side: [] },
      seats,
      lastAction: null,
      showdown: null,
    };
  }

  gameState(viewerId: string | null): GameState | null {
    const h = this.hand;
    if (!h) return this.idleState(viewerId);
    const live = !h.isComplete;
    const seats: Seat[] = [];
    for (let i = 0; i < config.maxSeats; i++) {
      const o = this.occupants[i];
      const hp: HandPlayer | undefined = h.playerAt(i);
      const isYou = o !== null && o !== undefined && o.player.id === viewerId;
      let cards: [string, string] | null = null;
      let revealed: [string, string] | null = null;
      if (hp) {
        if (isYou) cards = [hp.cards[0]!, hp.cards[1]!];
        const showAll = !live && !hp.folded;
        if (showAll) revealed = [hp.cards[0]!, hp.cards[1]!];
      }
      seats.push({
        index: i,
        playerId: o?.player.id ?? null,
        name: o?.player.name ?? null,
        isBot: o?.player.isBot ?? false,
        isHuman: o ? !o.player.isBot : false,
        isYou,
        avatar: o?.player.avatar ?? null,
        // 牌局进行中显示本手内的实时筹码；摊牌后 hp.stack 是旧值，显示房间余额（可能已补码）
        stack: hp ? (live ? hp.stack : o?.player.stack ?? hp.stack) : (o?.player.stack ?? 0),
        committed: hp?.committed ?? 0,
        streetBet: hp?.streetBet ?? 0,
        folded: hp ? hp.folded : false,
        // 手牌结束后所有玩家都不再"在局"：前端据此显示"准备/补码"而不是继续等待；ALL-IN 标签也只在牌局进行中有意义
        allIn: live ? (hp?.allIn ?? false) : false,
        inHand: live && hp !== undefined,
        cards,
        revealedCards: revealed,
        lastAction: null,
        lastActionStreet: null,
        isDealer: h.dealerSeat === i,
        isSb: h.smallBlindSeat === i,
        isBb: h.bigBlindSeat === i,
        wonAmount: 0,
        isTurn: false,
        timeLeft: null,
      });
    }
    for (const hp of h.players) {
      if (hp.lastAction) {
        seats[hp.seat]!.lastAction = describeAction(hp.lastAction.action, hp.lastAction.action === 'bet' || hp.lastAction.action === 'raise' ? hp.lastAction.streetTotal : hp.lastAction.amount);
        seats[hp.seat]!.lastActionStreet = hp.lastAction.street;
      }
    }
    if (this.lastResult) {
      for (const r of this.lastResult.results) if (seats[r.seat]) seats[r.seat]!.wonAmount = r.won;
    }
    const cur = h.current;
    let actionSeat: number | null = null;
    if (cur && live) {
      actionSeat = h.seatOf(cur.id);
      const s = actionSeat !== null ? seats[actionSeat] : undefined;
      if (s) {
        s.isTurn = true;
        s.timeLeft = this.turnDeadline > 0 ? Math.max(0, Math.ceil((this.turnDeadline - Date.now()) / 1000)) : null;
      }
    }
    const last = h.actions.at(-1);
    const lastSeat = last ? h.seatOf(last.playerId) : null;
    return {
      handNumber: this.handNumber,
      street: h.street,
      board: [...h.board],
      dealerIndex: h.dealerSeat,
      sbIndex: h.smallBlindSeat,
      bbIndex: h.bigBlindSeat,
      blinds: { sb: this.sb, bb: this.bb },
      currentBet: h.currentBet,
      minRaise: h.minRaise,
      actionSeat,
      pots: h.potView(),
      seats,
      lastAction: last && lastSeat !== null ? { ...last, seat: lastSeat } : null,
      showdown: this.lastResult,
    };
  }

  // ---------------------------------------------------------------------
  // 加入 / 离开 / 座位
  // ---------------------------------------------------------------------

  join(playerId: string, name: string, avatar: string): RoomPlayer {
    const existing = this.findOccupant(playerId);
    if (existing) return existing.player;
    if (this.occupantList().length + this.standing.length >= config.maxSeats) throw new UserFacingError('房间已满');
    const p: RoomPlayer = { id: playerId, name, avatar, seat: -1, stack: 0, connected: true, isBot: false, style: null, difficulty: null, ready: false };
    this.standing.push({ player: p, send: null, userId: null, handStart: null });
    if (!this.hostId) this.hostId = playerId;
    return p;
  }

  /** 登录后更新座位上的昵称/头像 */
  renamePlayer(playerId: string, name: string, avatar: string): void {
    const o = this.findOccupant(playerId);
    if (!o) return;
    o.player.name = name;
    o.player.avatar = avatar;
    upsertPlayer(o.player.id, name, avatar);
    this.broadcastRoom();
    if (this.hand && !this.hand.isComplete) this.pushState();
  }

  /** 每手结算完成后的回调（用于推送排行榜） */
  onSettle: (() => void) | null = null;

  /** 绑定已登录账号：后续战绩、盈亏都累计到该账号 */
  bindUser(playerId: string, userId: string | null): void {
    const o = this.findOccupant(playerId);
    if (o) o.userId = userId;
  }

  /** 当前座位上绑定了账号的真人（用于推送排行榜） */
  boundUsers(): Array<{ occupant: Occupant; userId: string }> {
    return this.humans()
      .filter((o): o is Occupant => o.userId !== null)
      .map((o) => ({ occupant: o, userId: o.userId! }));
  }

  attach(playerId: string, send: Send): void {
    const o = this.findOccupant(playerId);
    if (!o) throw new UserFacingError('不在房间中');
    o.send = send;
    o.player.connected = true;
  }

  detach(playerId: string): void {
    const o = this.findOccupant(playerId);
    if (o) {
      o.send = null;
      o.player.connected = false;
      // 若正轮到该玩家行动，把等待时间缩短为断线自动行动时长
      const seat = this.seatOf(playerId);
      const h = this.hand;
      if (seat >= 0 && h && !h.isComplete && h.actionSeat === seat) {
        this.turnDeadline = Math.min(this.turnDeadline, Date.now() + config.disconnectedActionSec * 1000);
        if (this.actionTimer) clearTimeout(this.actionTimer);
        const s = seat;
        this.actionTimer = setTimeout(() => this.onTimeout(s), Math.max(0, this.turnDeadline - Date.now()));
      }
      this.broadcastRoom();
      this.reevaluateAutoStart();
    }
    this.maybeCleanup();
  }

  /** 自动选座（见 protocol.pickFreeSeat）：让玩家在椭圆上尽量分散 */
  private pickFreeSeat(): number {
    return pickFreeSeat((i) => !!this.occupants[i], config.maxSeats);
  }

  sit(playerId: string, seat: number): number {
    if (this.inProgress) throw new UserFacingError('手牌进行中，请稍后再入座');
    const o = this.findOccupant(playerId);
    if (!o) throw new UserFacingError('不在房间中');
    if (this.seatOf(playerId) >= 0) throw new UserFacingError('已经入座');
    if (seat < 0) {
      seat = this.pickFreeSeat();
      if (seat < 0) throw new UserFacingError('没有空座位');
    }
    if (seat >= config.maxSeats) throw new UserFacingError('座位不存在');
    if (this.occupants[seat]) throw new UserFacingError('座位已有人');
    this.standing = this.standing.filter((x) => x !== o);
    o.player.seat = seat;
    o.player.stack = config.startingStack;
    this.occupants[seat] = o;
    upsertPlayer(o.player.id, o.player.name, o.player.avatar);
    if (o.userId) addBuyin(o.userId, config.startingStack);
    this.broadcastRoom();
    this.maybeAutoStart();
    return seat;
  }

  /** 站起（离开座位，筹码保留在 RoomPlayer 上但不再参与） */
  standUp(playerId: string): void {
    const seat = this.seatOf(playerId);
    if (seat < 0) return;
    const o = this.occupants[seat]!;
    if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束');
    this.occupants[seat] = null;
    o.player.seat = -1;
    o.player.stack = 0;
    this.standing.push(o);
    this.reassignHostIfNeeded();
    this.broadcastRoom();
    this.reevaluateAutoStart();
  }

  /** 离开房间 */
  leave(playerId: string): void {
    const seat = this.seatOf(playerId);
    if (seat >= 0) {
      if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束，暂不能离桌');
      this.occupants[seat] = null;
    }
    this.standing = this.standing.filter((o) => o.player.id !== playerId);
    if (this.hostId === playerId) this.hostId = this.occupantList()[0]?.player.id ?? this.standing[0]?.player.id ?? null;
    this.broadcastRoom();
    this.reevaluateAutoStart();
    this.maybeCleanup();
  }

  /**
   * 重新买入（补码）：给已入座玩家补充筹码。
   * - 只能在本手未参与时补码（输光后 hand 结束、或本手从未入局）；筹码立即计入 stack，下一手生效
   * - 金额默认 config.startingStack，可自定义，范围 [rule.min, rule.max]
   * - 补码到 stack 不得超过 rule.max（防止无限堆筹码）
   */
  rebuy(playerId: string, amount?: number): void {
    const seat = this.seatOf(playerId);
    if (seat < 0) throw new UserFacingError('请先入座');
    if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束');
    const rule = this.rebuyRule();
    const o = this.occupants[seat]!;
    if (o.player.stack >= rule.max) throw new UserFacingError(`筹码已达到上限 ${rule.max}`);
    let n: number;
    if (amount === undefined || amount === null || amount <= 0) {
      n = rule.default;
    } else {
      n = Math.round(amount);
      if (!Number.isFinite(n)) throw new UserFacingError('买入金额无效');
      if (n < rule.min) throw new UserFacingError(`至少买入 ${rule.min}`);
    }
    // 超过上限的部分自动截断，而不是报错：玩家想买 5000 但上限 6000、当前 2000 → 买 4000
    n = Math.min(n, rule.max - o.player.stack);
    if (n < rule.min) throw new UserFacingError(`筹码已接近上限，至少买入 ${rule.min}`);
    o.player.stack += n;
    if (o.userId) addBuyin(o.userId, n);
    this.broadcast({ type: 'chat', from: 'system', fromName: '', text: `${o.player.name} 重新买入 ${n}，当前 ${o.player.stack}` });
    this.broadcastRoom();
    // hand 已结束时 hp.stack 是旧值，前端座位显示以 game_state 为准，必须重新推送
    this.pushState();
    this.maybeAutoStart();
  }

  addBot(seat: number, style: BotStyle, difficulty: BotDifficulty): RoomPlayer {
    if (this.inProgress) throw new UserFacingError('手牌进行中');
    if (seat < 0) {
      seat = this.pickFreeSeat();
      if (seat < 0) throw new UserFacingError('没有空座位');
    }
    if (seat >= config.maxSeats) throw new UserFacingError('座位不存在');
    if (this.occupants[seat]) throw new UserFacingError('座位已有人');
    const id = 'bot_' + randomCode(8);
    const names = BOT_NAMES[style];
    const usedNames = new Set(this.players().map((o) => o.name));
    const usedAvatars = new Set(this.players().map((o) => o.avatar));
    const freeNames = names.filter((n) => !usedNames.has(n));
    const freeAvatars = BOT_AVATARS.filter((a) => !usedAvatars.has(a));
    // 同性格的名字池只有 3 个，座位多时用「名字 2」「名字 3」兜底，避免重名
    const pickName = (): string => {
      if (freeNames.length) return freeNames[Math.floor(Math.random() * freeNames.length)]!;
      for (let round = 2; round < 40; round++) {
        const cand = names.map((n) => `${n} ${round}`).filter((n) => !usedNames.has(n));
        if (cand.length) return cand[Math.floor(Math.random() * cand.length)]!;
      }
      return `${names[0] ?? '机器人'} ${randomCode(2)}`;
    };
    const p: RoomPlayer = {
      id,
      name: pickName(),
      avatar: (freeAvatars.length ? freeAvatars : BOT_AVATARS)[Math.floor(Math.random() * (freeAvatars.length || BOT_AVATARS.length))]!,
      seat,
      stack: config.startingStack,
      connected: true,
      isBot: true,
      style,
      difficulty,
      ready: true,
    };
    this.occupants[seat] = { player: p, send: null, userId: null, handStart: null };
    this.broadcastRoom();
    this.maybeAutoStart();
    return p;
  }

  removeBot(seat: number): void {
    const o = this.occupants[seat];
    if (!o || !o.player.isBot) return;
    if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束');
    this.occupants[seat] = null;
    this.broadcastRoom();
    this.reevaluateAutoStart();
  }

  setBlinds(playerId: string, sb: number, bb: number): void {
    if (this.hostId !== playerId) throw new UserFacingError('只有房主可以设置盲注');
    if (this.inProgress) throw new UserFacingError('手牌进行中');
    if (!Number.isInteger(sb) || !Number.isInteger(bb) || sb <= 0 || bb <= 0 || sb > bb) throw new UserFacingError('盲注无效');
    this.sb = sb;
    this.bb = bb;
    this.broadcastRoom();
  }

  /** 房主（或单人）开始一手 */
  startHand(playerId: string): void {
    if (this.inProgress) return;
    if (this.hostId && this.hostId !== playerId) throw new UserFacingError('只有房主可以开始');
    this.beginHand();
  }

  chat(playerId: string, text: string): void {
    const o = this.findOccupant(playerId);
    if (!o) return;
    const t = text.trim().slice(0, 200);
    if (!t) return;
    this.broadcast({ type: 'chat', from: playerId, fromName: o.player.name, text: t });
  }

  private reassignHostIfNeeded(): void {
    const cur = this.hostId ? this.findOccupant(this.hostId) : null;
    if (cur && !cur.player.isBot) return;
    this.hostId = this.humans()[0]?.player.id ?? null;
  }

  // ---------------------------------------------------------------------
  // 手牌流程
  // ---------------------------------------------------------------------

  /** 是否满足自动开局：≥2 名有筹码玩家，且至少一个在线真人 + 一个机器人 */
  private canAutoStart(): boolean {
    const alive = this.alive();
    const hasHuman = alive.some((o) => !o.player.isBot && o.send !== null);
    const hasBot = alive.some((o) => o.player.isBot);
    return alive.length >= 2 && hasHuman && hasBot;
  }

  private maybeAutoStart(delayMs = 1500): void {
    if (this.inProgress || this.autoStartTimer) return;
    if (!this.canAutoStart()) return;
    this.autoStartTimer = setTimeout(() => {
      this.autoStartTimer = null;
      // 定时器挂起期间房间可能变化（真人站起/离开、机器人被移除），触发时再校验一次
      if (!this.inProgress && this.canAutoStart()) {
        try {
          this.beginHand();
        } catch (e) {
          console.warn('[room] 自动开局失败:', (e as Error).message);
        }
      }
    }, delayMs);
  }

  /** 房间成员变化后重新评估：不满足条件就取消挂起的自动开局 */
  private reevaluateAutoStart(): void {
    if (this.autoStartTimer && !this.canAutoStart()) {
      clearTimeout(this.autoStartTimer);
      this.autoStartTimer = null;
    }
  }

  private beginHand(): void {
    const alive = this.alive();
    if (alive.length < 2) throw new UserFacingError('至少需要 2 名有筹码的玩家');
    this.clearTimers();
    this.gen++;
    this.handNumber++;
    this.lastResult = null;
    this.handHistory = [];
    const seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    for (const o of alive) o.handStart = o.player.stack;
    const inputs = alive.map((o) => ({ id: o.player.id, name: o.player.name, stack: o.player.stack, seat: this.seatOf(o.player.id), isBot: o.player.isBot }));
    const dealerSeat = this.pickDealer(inputs.map((i) => i.seat));
    this.hand = new Hand(inputs, dealerSeat, { sb: this.sb, bb: this.bb }, createRng(seed), this.handNumber);
    this.hand.start();
    this.seed = seed;
    this.scheduleNext();
  }

  private seed = 0;

  private pickDealer(seats: number[]): number {
    if (this.handNumber === 1 || seats.length < 2) return seats[Math.floor(Math.random() * seats.length)]!;
    const prev = this.hand ? this.hand.dealerSeat : -1;
    const idx = seats.indexOf(prev);
    return seats[(idx + 1) % seats.length]!;
  }

  private pushState(): void {
    for (const o of this.occupantList()) if (o.send) o.send({ type: 'game_state', state: this.gameState(o.player.id)! });
    for (const s of this.standing) if (s.send) s.send({ type: 'game_state', state: this.gameState(s.player.id)! });
  }

  private broadcast(msg: ServerMsg): void {
    for (const o of this.occupantList()) if (o.send) o.send(msg);
    for (const s of this.standing) if (s.send) s.send(msg);
  }

  private broadcastRoom(): void {
    this.broadcast({ type: 'room_state', room: this.roomState() });
    if (!this.hand) this.pushState();
  }

  /** 当前该谁行动；若是机器人则调度其决策 */
  private scheduleNext(): void {
    this.clearTurnTimers();
    const h = this.hand;
    if (!h || h.isComplete) return;
    const cur = h.current;
    if (!cur) return;
    const seat = h.seatOf(cur.id);
    if (seat === null) return;
    const o = this.occupants[seat];
    if (!o) return;
    this.turnDeadline = Date.now() + config.actionTimeoutSec * 1000;
    if (o.player.isBot) {
      const gen = this.gen;
      // 用 LLM 时本身就有真实思考耗时，只需极短的"坐姿延迟"；纯规则时才加拟人停顿
      const think = shouldUseLlm(o.player.difficulty ?? 'normal')
        ? 150 + Math.random() * 250
        : config.botThinkMinMs + Math.random() * (config.botThinkMaxMs - config.botThinkMinMs);
      this.botTimer = setTimeout(() => void this.runBot(seat!, gen), think);
    } else if (o.send === null) {
      // 断线玩家：快速自动过牌/跟注，避免整桌等待
      this.actionTimer = setTimeout(() => this.onTimeout(seat!), config.disconnectedActionSec * 1000);
    } else {
      this.actionTimer = setTimeout(() => this.onTimeout(seat!), config.actionTimeoutSec * 1000);
    }
    this.pushState();
  }

  private clearTurnTimers(): void {
    if (this.actionTimer) clearTimeout(this.actionTimer);
    this.actionTimer = null;
    if (this.botTimer) clearTimeout(this.botTimer);
    this.botTimer = null;
  }

  private clearTimers(): void {
    this.clearTurnTimers();
    if (this.autoStartTimer) clearTimeout(this.autoStartTimer);
    this.autoStartTimer = null;
  }

  private onTimeout(seat: number): void {
    const h = this.hand;
    if (!h || h.isComplete) return;
    const cur = h.current;
    if (!cur || h.seatOf(cur.id) !== seat) return;
    this.applyMove(seat, fallbackMove(h.legalMoves(seat)), null, 'timeout');
  }

  private async runBot(seat: number, gen: number): Promise<void> {
    const h = this.hand;
    if (!h || h.isComplete || gen !== this.gen) return;
    const cur = h.current;
    if (!cur || h.seatOf(cur.id) !== seat) return;
    const persona: BotPersona = { style: cur.isBot ? this.occupants[seat]?.player.style ?? 'tag' : 'tag', difficulty: this.occupants[seat]?.player.difficulty ?? 'normal' };
    const { decision, thinkMs } = await decide(this.decisionContext(seat), persona);
    if (config.logBots) {
      const mv = decision.move.type === 'bet' || decision.move.type === 'raise' ? `${decision.move.type} ${decision.move.amount}` : decision.move.type;
      console.log(`[bot] ${cur.name}(${persona.style}/${persona.difficulty}) ${decision.source} eq=${(decision.equity * 100).toFixed(0)}% -> ${mv} ${thinkMs}ms`);
    }
    if (gen !== this.gen || this.hand !== h || h.isComplete) return;
    const cur2 = h.current;
    if (!cur2 || h.seatOf(cur2.id) !== seat) return;
    const legal = h.legalMoves(seat);
    const move = isLegal(decision.move, legal) ? decision.move : fallbackMove(legal);
    // LLM 的发言必须经过过滤：摊牌前不得出现任何可能暴露手牌的内容；被过滤掉就改用固定话术
    const safeSay = sanitizeSay(decision.say, [cur.cards[0]!, cur.cards[1]!], false) ?? randomTableTalk(persona.style, move);
    this.applyMove(seat, move, safeSay, 'bot');
  }

  /** 引擎动作记录 → 带"动作时面对的下注额"的序列 */
  private actionSeq(): Array<{ seat: number; street: Street; action: ActionType; streetTotal: number; facing: number }> {
    const h = this.hand;
    if (!h) return [];
    const streetMax: Record<string, number> = { preflop: this.bb, flop: 0, turn: 0, river: 0, showdown: 0 };
    const out: Array<{ seat: number; street: Street; action: ActionType; streetTotal: number; facing: number }> = [];
    for (const a of h.actions) {
      const facing = streetMax[a.street] ?? 0;
      out.push({ seat: h.seatOf(a.playerId) ?? -1, street: a.street, action: a.action, streetTotal: a.streetTotal, facing });
      streetMax[a.street] = Math.max(facing, a.streetTotal);
    }
    return out;
  }

  private decisionContext(seat: number): DecisionContext {
    const h = this.hand!;
    const p = h.playerAt(seat)!;
    const legal = h.legalMoves(seat);
    const pot = h.potView().total;
    const toCall = legal.callAmount;
    const inHand = h.players.filter((x) => x.inHand);
    const unfolded = inHand.filter((x) => !x.folded);
    const seq = this.actionSeq();
    const texture = textureOf(h.board);
    const me = this.occupants[seat];

    const villains: OpponentInfo[] = unfolded
      .filter((x) => x.seat !== seat)
      .map((x) => {
        const oo = this.occupants[x.seat];
        const actions: ObservedAction[] = seq.filter((s) => s.seat === x.seat);
        const stats = this.opponents.get(x.id);
        const style = oo?.player.style ?? undefined;
        const range = inferRange({ actions, board: h.board, bb: this.bb, style, stats });
        return {
          seat: x.seat,
          name: x.name,
          isBot: x.isBot,
          ...(style ? { style } : {}),
          ...(oo?.player.difficulty ? { difficulty: oo.player.difficulty } : {}),
          inHand: x.inHand,
          folded: x.folded,
          allIn: x.allIn,
          stack: x.stack,
          streetBet: x.streetBet,
          committed: x.committed,
          actions,
          range,
          statsText: describeStats(stats),
          rangeText: rangeWidthText(range),
        } satisfies OpponentInfo;
      });

    const preflopActs = seq.filter((s) => s.street === 'preflop');
    const preflopRaises = preflopActs.filter((a) => a.action === 'raise' || a.action === 'bet' || a.action === 'allin').length;
    const preflopLimpers = preflopActs.filter((a) => a.action === 'call' && a.facing <= this.bb).length;
    const streetIdx = { preflop: 0, flop: 1, turn: 2, river: 3, showdown: 3 }[h.street] ?? 0;

    return {
      hole: [p.cards[0]!, p.cards[1]!],
      board: [...h.board],
      street: h.street === 'showdown' ? 'river' : h.street,
      pot,
      toCall,
      currentBet: h.currentBet,
      minRaiseTo: legal.minRaiseTo,
      maxRaiseTo: legal.maxRaiseTo,
      canCheck: legal.canCheck,
      canBet: legal.canBet,
      canRaise: legal.canRaise,
      stack: p.stack,
      committed: p.committed,
      opponents: inHand.length - 1,
      opponentsInHand: unfolded.length - 1,
      position: this.positionOf(seat),
      isHeadsUp: inHand.length === 2,
      history: this.handHistory.join('; '),
      handLabel: handLabel(p.cards[0]!, p.cards[1]!),
      opponentStyles: this.opponentStyleText(seat),
      bb: this.bb,
      handStartStack: me?.handStart ?? p.stack + p.committed,
      potOdds: toCall > 0 ? toCall / (pot + toCall) : 0,
      spr: p.stack / Math.max(1, pot),
      preflopRaises,
      preflopLimpers,
      villains,
      wetness: texture.wet,
      boardPaired: texture.paired,
      streetIndex: streetIdx,
    };
  }

  private positionOf(seat: number): string {
    const h = this.hand!;
    const seats = h.players.filter((x) => x.inHand).map((x) => x.seat).sort((a, b) => a - b);
    if (seats.length === 2) return seat === h.dealerSeat ? 'btn' : 'bb';
    if (seat === h.dealerSeat) return 'btn';
    if (seat === h.smallBlindSeat) return 'sb';
    if (seat === h.bigBlindSeat) return 'bb';
    const order = rotate(seats, seats.indexOf(h.dealerSeat));
    const idx = order.indexOf(seat);
    const n = order.length;
    if (idx <= Math.floor(n / 3)) return 'early';
    if (idx <= Math.floor((2 * n) / 3)) return 'middle';
    return 'late';
  }

  private opponentStyleText(seat: number): string {
    return this.hand!.players
      .filter((x) => x.seat !== seat && x.inHand)
      .map((x) => {
        const o = this.occupants[x.seat];
        if (o?.player.isBot) return `${x.name}(${STYLE_CN[o.player.style ?? 'tag']},${DIFF_CN[o.player.difficulty ?? 'normal']})`;
        return `${x.name}(人类)`;
      })
      .join(', ');
  }

  act(playerId: string, move: PlayerMove): void {
    const h = this.hand;
    if (!h || h.isComplete) throw new UserFacingError('当前没有进行中的手牌');
    const seat = this.seatOf(playerId);
    if (seat < 0) throw new UserFacingError('你尚未入座');
    const cur = h.current;
    if (!cur || h.seatOf(cur.id) !== seat) throw new UserFacingError('还没轮到你');
    const legal = h.legalMoves(seat);
    const reason = illegalReason(move, legal);
    if (reason) throw new UserFacingError(reason);
    this.applyMove(seat, move, null, 'human');
  }

  private applyMove(seat: number, move: PlayerMove, say: string | null, who: 'human' | 'bot' | 'timeout'): void {
    const h = this.hand!;
    const p = h.playerAt(seat)!;
    const stackBefore = p.stack;
    const committedBefore = p.committed;
    const res = h.act(seat, move);
    if (!res.ok) {
      move = fallbackMove(h.legalMoves(seat));
      h.act(seat, move);
    }
    const after = h.playerAt(seat)!;
    // 手牌在此动作后结束的话引擎已把赢额计入 stack，此时用本街下注差值算实际投入
    const paid = h.isComplete ? Math.max(0, after.committed - committedBefore) : stackBefore - after.stack;
    const text = describeAction(move.type, move.type === 'bet' || move.type === 'raise' ? move.amount : move.type === 'allin' ? after.streetBet : paid);
    this.handHistory.push(`${p.name}: ${text}`);
    this.actionLog.push({ handNumber: this.handNumber, seat, name: p.name, action: move.type, amount: paid });
    this.broadcast({ type: 'action_log', handNumber: this.handNumber, seat, name: p.name, action: move.type, amount: paid, text });
    if (say) this.broadcast({ type: 'chat', from: p.id, fromName: p.name, text: say });
    if (h.isComplete) this.finishHand();
    else this.scheduleNext();
  }

  private finishHand(): void {
    const h = this.hand!;
    this.clearTimers();
    this.turnDeadline = 0;
    const results: ShowdownInfo['results'] = h.showdown
      ? h.showdown.entries.map((e) => ({
          seat: e.seat,
          playerId: e.playerId,
          name: e.name,
          isBot: e.isBot,
          cards: e.cards ? [e.cards[0]!, e.cards[1]!] : null,
          handName: e.detail ? e.detail.name : '',
          best5: e.detail ? e.detail.best5 : [],
          won: e.won,
        }))
      : [];
    const winnerSeat = h.showdown ? (h.showdown.uncontested ? h.showdown.entries.find((e) => e.won > 0)?.seat ?? null : null) : null;
    this.lastResult = { results, uncontested: h.showdown?.uncontested ?? false, winnerSeat };
    // 已登录真人：累计手数 / 胜场 / 本手盈亏到账号（盈亏 = 结束筹码 - 开始筹码，与补码无关，因为补码只发生在未参与本手时）
    const settled: Array<{ userId: string; won: boolean; net: number }> = [];
    const netBySeat = new Map<number, number>();
    for (const hp of h.players) {
      const o = this.occupants[hp.seat];
      if (!o) continue;
      o.player.stack = hp.stack;
      const net = o.handStart !== null ? hp.stack - o.handStart : 0;
      netBySeat.set(hp.seat, net);
      if (o.userId && o.handStart !== null) {
        settled.push({ userId: o.userId, won: results.some((r) => r.seat === hp.seat && r.won > 0), net });
      }
      o.handStart = null;
    }
    if (settled.length) {
      try {
        recordHandResults(settled);
      } catch (e) {
        console.warn('[room] 记录账号战绩失败:', (e as Error).message);
      }
    }
    // 更新对手画像：跨手累计的入池率、加注率、翻后激进度、遇注弃牌率等
    try {
      const seq = this.actionSeq();
      const rows: HandActionRow[] = seq
        .map((a) => ({
          playerId: this.occupants[a.seat]?.player.id ?? '',
          street: a.street,
          action: a.action,
          streetTotal: a.streetTotal,
          facing: a.facing,
          bb: this.bb,
        }))
        .filter((r) => r.playerId !== '');
      const resultRows: HandResultRow[] = h.players.map((hp) => {
        const foldedPreflop = seq.some((a) => a.seat === hp.seat && a.street === 'preflop' && a.action === 'fold');
        return {
          playerId: hp.id,
          sawFlop: h.board.length > 0 && !foldedPreflop,
          wentToShowdown: !!h.showdown && !h.showdown.uncontested && h.showdown.entries.some((e) => e.playerId === hp.id),
          won: results.find((r) => r.seat === hp.seat)?.won ?? 0,
          net: netBySeat.get(hp.seat) ?? 0,
        };
      });
      applyHand(this.opponents, rows, resultRows);
    } catch (e) {
      console.warn('[room] 更新对手画像失败:', (e as Error).message);
    }
    this.botsRebuy();
    saveHand({
      roomCode: this.code,
      handNumber: this.handNumber,
      seed: this.seed,
      board: [...h.board],
      blinds: { sb: this.sb, bb: this.bb },
      seats: this.occupantList().map((o) => ({ seat: o.player.seat, playerId: o.player.id, name: o.player.name, stack: o.player.stack, isBot: o.player.isBot, style: o.player.style ?? null, difficulty: o.player.difficulty ?? null })),
      actions: this.actionLog.filter((a) => a.handNumber === this.handNumber).map((a) => ({ seat: a.seat, playerId: this.occupants[a.seat]?.player.id ?? '', action: a.action, amount: a.amount })),
      showdown: h.showdown
        ? {
            pots: h.showdown.pots.map((pt) => ({ amount: pt.amount, eligible: [...pt.eligible] })),
            entries: h.showdown.entries.map((e) => ({ playerId: e.playerId, seat: e.seat, won: e.won, handName: e.detail?.name ?? null, cards: e.cards ? [e.cards[0]!, e.cards[1]!] : null })),
          }
        : null,
    });
    this.pushState();
    this.broadcastRoom();
    if (this.onSettle) {
      try {
        this.onSettle();
      } catch (e) {
        console.warn('[room] 结算回调失败:', (e as Error).message);
      }
    }
    // 摊牌后多停留几秒让玩家看清结果，再自动开始下一手
    this.maybeAutoStart(h.showdown ? 6000 : 2500);
  }

  /**
   * 机器人自动补码：筹码不足一个大盲的机器人，在下一手开始前补回到起始筹码。
   * 机器人不会像真人那样主动点「重新买入」，不补的话几张牌之后就全员弃权、牌局无法继续。
   * 机器人的买入不计入排行榜（排行榜只统计登录的真人）。
   */
  private botsRebuy(): void {
    const target = Math.min(Math.max(config.startingStack, this.bb), this.rebuyRule().max);
    for (const o of this.occupantList()) {
      if (!o.player.isBot) continue;
      if (o.player.stack >= this.bb) continue;
      const n = target - o.player.stack;
      if (n <= 0) continue;
      o.player.stack += n;
      this.broadcast({ type: 'chat', from: 'system', fromName: '', text: `${o.player.name} 筹码不足，自动补码 ${n}，当前 ${o.player.stack}` });
    }
  }

  maybeCleanup(): void {
    if (this.humans().every((o) => o.send === null) && this.humans().length >= 0) {
      // 没有任何已连接的人类 → 延迟清理（给重连留 30 秒）
      if (this.cleanupTimer) return;
      this.cleanupTimer = setTimeout(() => {
        this.cleanupTimer = null;
        if (this.humans().every((o) => o.send === null)) this.onRemove(this);
      }, 30_000);
    }
  }

  private cleanupTimer: NodeJS.Timeout | null = null;

  /** 立即清理（服务器关闭时） */
  dispose(): void {
    this.clearTimers();
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    this.cleanupTimer = null;
  }
}
