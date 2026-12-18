import { pickFreeSeat } from '@poker/protocol';
import type { GameState, PlayerMove, RoomPlayer, RoomState, ServerMsg, ShowdownInfo, BotStyle, BotDifficulty, RebuyRule, Street, ActionType } from '@poker/protocol';
import { Hand, createRng, handLabel, illegalReason } from '@poker/engine';
import { describeAction, gameView } from './game-view';
import { config } from './config';
import { saveHand, transaction, upsertPlayer } from './db';
import { addBuyin, recordHandResults } from './auth';
import { decide, textureOf, type DecisionContext, type BotPersona, type OpponentInfo } from './bot';
import {
  applyHand,
  describeStats,
  inferRange,
  isAggressive,
  rangeWidthText,
  type HandActionRow,
  type HandResultRow,
  type ObservedAction,
  type OpponentStats,
} from './opponents';
import { shouldUseLlm } from './llm';
import { UserFacingError } from './errors';

type Send = (msg: ServerMsg) => void;

interface Occupant {
  player: RoomPlayer;
  /** 仅通过 joined 私发，绝不放入公共的 RoomPlayer */
  resumeKey: string | null;
  handUserId: string | null;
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

export function fallbackMove(legal: Legal): PlayerMove {
  if (legal.canCheck) return { type: 'check' };
  if (legal.canCall) return { type: 'call' };
  return { type: 'fold' };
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
  /** 一手结束后「所有人已准备」时延迟几秒开下一手，让玩家看清摊牌结果 */
  private nextHandTimer: NodeJS.Timeout | null = null;
  private turnDeadline = 0;
  private fullTurnDeadline = 0;
  private botTurn: AbortController | null = null;
  private lastResult: ShowdownInfo | null = null;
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
    return this.occupantList().filter((o) => o.player.stack > 0 && (o.player.isBot || o.send !== null));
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

  gameState(viewerId: string | null): GameState {
    return gameView(this.roomState(), this.hand, this.lastResult, viewerId, this.turnDeadline);
  }

  // ---------------------------------------------------------------------
  // 加入 / 离开 / 座位
  // ---------------------------------------------------------------------

  join(playerId: string, name: string, avatar: string): RoomPlayer {
    const existing = this.findOccupant(playerId);
    if (existing) return existing.player;
    if (this.occupantList().length + this.standing.length >= config.maxSeats) throw new UserFacingError('房间已满');
    const p: RoomPlayer = { id: playerId, name, avatar, seat: -1, stack: 0, connected: true, isBot: false, style: null, difficulty: null, ready: false };
    this.standing.push({ player: p, resumeKey: randomCode(32), handUserId: null, send: null, userId: null, handStart: null });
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
    this.pushState();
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

  resumeKeyFor(playerId: string): string {
    const key = this.findOccupant(playerId)?.resumeKey;
    if (!key) throw new UserFacingError('无法恢复座位');
    return key;
  }

  canResume(playerId: string, key: string, userId: string | null): boolean {
    const o = this.findOccupant(playerId);
    return !!o?.resumeKey && key === o.resumeKey && o.userId === userId;
  }

  attach(playerId: string, send: Send): void {
    const o = this.findOccupant(playerId);
    if (!o) throw new UserFacingError('不在房间中');
    if (o.player.isBot) throw new UserFacingError('无法恢复座位');
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    this.cleanupTimer = null;
    o.send = send;
    o.player.connected = true;
    if (this.hand?.current?.id === playerId) this.setTurnTimer(this.hand.current.seat, true);
    this.roomChanged();
  }

  detach(playerId: string): void {
    const o = this.findOccupant(playerId);
    if (o) {
      o.send = null;
      o.player.connected = false;
      o.player.ready = false;
      if (this.hand?.current?.id === playerId) this.setTurnTimer(this.hand.current.seat, false);
      this.roomChanged();
    }
    this.maybeCleanup();
  }

  /** 自动选座（见 protocol.pickFreeSeat）：让玩家在椭圆上尽量分散 */
  private pickFreeSeat(): number {
    return pickFreeSeat((i) => !!this.occupants[i], config.maxSeats);
  }

  sit(playerId: string, seat: number): number {
    // 手牌进行中也允许入座：先坐下看这一手，下一手自动发牌给你
    const o = this.findOccupant(playerId);
    if (!o) throw new UserFacingError('不在房间中');
    if (this.seatOf(playerId) >= 0) throw new UserFacingError('已经入座');
    if (!Number.isInteger(seat)) throw new UserFacingError('座位无效');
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
    this.roomChanged();
    return seat;
  }

  /** 站起后退出座位，再次入座时重新买入。 */
  standUp(playerId: string): void {
    const seat = this.seatOf(playerId);
    if (seat < 0) return;
    const o = this.occupants[seat]!;
    if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束');
    this.occupants[seat] = null;
    o.player.seat = -1;
    o.player.ready = false;
    o.player.stack = 0;
    this.standing.push(o);
    this.reassignHostIfNeeded();
    this.roomChanged();
  }

  /** 离开房间 */
  leave(playerId: string): void {
    const seat = this.seatOf(playerId);
    if (seat >= 0) {
      if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束，暂不能离桌');
      this.occupants[seat] = null;
    }
    this.standing = this.standing.filter((o) => o.player.id !== playerId);
    this.reassignHostIfNeeded();
    this.roomChanged();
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
    this.notice(`${o.player.name} 重新买入 ${n}，当前 ${o.player.stack}`);
    this.roomChanged();
  }

  addBot(seat: number, style: BotStyle, difficulty: BotDifficulty): RoomPlayer {
    // 手牌进行中也允许添加：机器人在下一手加入
    if (!Number.isInteger(seat)) throw new UserFacingError('座位无效');
    if (seat < 0) {
      seat = this.pickFreeSeat();
      if (seat < 0) throw new UserFacingError('没有空座位');
    }
    if (seat >= config.maxSeats) throw new UserFacingError('座位不存在');
    if (this.occupants[seat]) throw new UserFacingError('座位已有人');
    const id = 'bot_' + randomCode(8);
    if (typeof style !== 'string' || typeof difficulty !== 'string'
        || !Object.hasOwn(BOT_NAMES, style) || !Object.hasOwn(DIFF_CN, difficulty)) throw new UserFacingError('机器人设置无效');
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
    this.occupants[seat] = { player: p, resumeKey: null, handUserId: null, send: null, userId: null, handStart: null };
    this.roomChanged();
    return p;
  }

  removeBot(seat: number): void {
    const o = this.occupants[seat];
    if (!o || !o.player.isBot) return;
    if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束');
    this.occupants[seat] = null;
    this.roomChanged();
  }

  setBlinds(playerId: string, sb: number, bb: number): void {
    if (this.hostId !== playerId) throw new UserFacingError('只有房主可以设置盲注');
    if (this.inProgress) throw new UserFacingError('手牌进行中');
    if (!Number.isSafeInteger(sb) || !Number.isSafeInteger(bb) || sb <= 0 || bb <= 0 || sb > bb) throw new UserFacingError('盲注无效');
    this.sb = sb;
    this.bb = bb;
    this.roomChanged();
  }

  /** 真人「准备 / 开始下一手」：不自动开局，等所有入座的在线真人都点了准备才发下一手 */
  ready(playerId: string): void {
    const seat = this.seatOf(playerId);
    if (seat < 0) throw new UserFacingError('请先入座');
    const o = this.occupants[seat]!;
    if (o.player.isBot) return;
    // 还在这手牌里的玩家不能提前准备（中途入座看牌的可以）
    if (this.inProgress && this.hand!.playerAt(seat)) throw new UserFacingError('本手牌尚未结束');
    if (o.player.stack <= 0) throw new UserFacingError('请先补码');
    o.player.ready = true;
    this.roomChanged();
  }

  private roomChanged(): void {
    if (this.tryStartWhenReady()) return;
    this.broadcastRoom();
    this.pushState();
  }

  /** 只有已连接、已入座且有筹码的真人需要准备。 */
  private tryStartWhenReady(): boolean {
    if (this.inProgress || this.nextHandTimer) return false;
    const alive = this.alive();
    const humans = alive.filter(o => !o.player.isBot);
    if (alive.length < 2 || !humans.length || humans.some(o => !o.player.ready)) return false;
    this.beginHand(alive);
    return true;
  }

  /** 系统提示（补码等）：进牌局记录，不进聊天框——聊天框只允许真人发言 */
  private notice(text: string): void {
    this.broadcast({ type: 'action_log', handNumber: this.handNumber, seat: -1, name: '', action: 'allin', amount: 0, text: `📣 ${text}` });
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
    this.hostId = this.humans().find(o => o.send)?.player.id ?? this.humans()[0]?.player.id ?? null;
  }

  // ---------------------------------------------------------------------
  // 手牌流程
  // ---------------------------------------------------------------------

  private beginHand(alive: Occupant[]): void {
    this.clearTimers();
    // 准备标记只在开局前有效，这一手结束后需要重新点「准备」
    for (const o of this.occupantList()) if (!o.player.isBot) o.player.ready = false;
    this.handNumber++;
    this.lastResult = null;
    this.handHistory = [];
    const seed = crypto.getRandomValues(new Uint32Array(1))[0]!;
    for (const o of alive) {
      o.handStart = o.player.stack;
      o.handUserId = o.userId;
    }
    const inputs = alive.map((o) => ({ id: o.player.id, name: o.player.name, stack: o.player.stack, seat: this.seatOf(o.player.id), isBot: o.player.isBot }));
    const dealerSeat = this.pickDealer(inputs.map((i) => i.seat));
    this.hand = new Hand(inputs, dealerSeat, { sb: this.sb, bb: this.bb }, createRng(seed), this.handNumber);
    this.hand.start();
    this.seed = seed;
    if (this.hand.isComplete) return this.finishHand();
    this.broadcastRoom();
    this.scheduleNext();
  }

  private seed = 0;

  private pickDealer(seats: number[]): number {
    if (this.handNumber === 1 || seats.length < 2) return seats[Math.floor(Math.random() * seats.length)]!;
    const prev = this.hand ? this.hand.dealerSeat : -1;
    return seats.find(s => s > prev) ?? seats[0]!;
  }

  private pushState(): void {
    const room = this.roomState();
    for (const o of this.humans()) {
      o.send?.({ type: 'game_state', state: gameView(room, this.hand, this.lastResult, o.player.id, this.turnDeadline) });
    }
  }

  private broadcast(msg: ServerMsg): void {
    for (const o of this.occupantList()) if (o.send) o.send(msg);
    for (const s of this.standing) if (s.send) s.send(msg);
  }

  private broadcastRoom(): void {
    this.broadcast({ type: 'room_state', room: this.roomState() });
  }

  /** 暂时断线缩短等待，恢复后沿用原始截止时间，刷新页面不会续时。 */
  private setTurnTimer(seat: number, connected: boolean): void {
    if (this.actionTimer) clearTimeout(this.actionTimer);
    this.turnDeadline = connected
      ? this.fullTurnDeadline
      : Math.min(this.fullTurnDeadline, Date.now() + config.disconnectedActionSec * 1000);
    this.actionTimer = setTimeout(() => this.onTimeout(seat), Math.max(0, this.turnDeadline - Date.now()));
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
    this.fullTurnDeadline = Date.now() + config.actionTimeoutSec * 1000;
    this.setTurnTimer(seat, o.player.isBot || o.send !== null);
    if (o.player.isBot) {
      this.botTurn = new AbortController();
      const { signal } = this.botTurn;
      // 用 LLM 时本身就有真实思考耗时，只需极短的"坐姿延迟"；纯规则时才加拟人停顿
      const think = shouldUseLlm(o.player.difficulty ?? 'normal')
        ? 150 + Math.random() * 250
        : config.botThinkMinMs + Math.random() * (config.botThinkMaxMs - config.botThinkMinMs);
      this.botTimer = setTimeout(() => {
        void this.runBot(seat, signal).catch((error) => {
          if (signal.aborted) return;
          console.warn('[bot] 决策失败，使用默认动作', error);
          this.onTimeout(seat);
        });
      }, think);
    }
    this.pushState();
  }

  private clearTurnTimers(): void {
    this.botTurn?.abort();
    this.botTurn = null;
    if (this.actionTimer) clearTimeout(this.actionTimer);
    this.actionTimer = null;
    if (this.botTimer) clearTimeout(this.botTimer);
    this.botTimer = null;
  }

  private clearTimers(): void {
    this.clearTurnTimers();
    if (this.nextHandTimer) clearTimeout(this.nextHandTimer);
    this.nextHandTimer = null;
  }

  private onTimeout(seat: number): void {
    const h = this.hand;
    if (!h || h.isComplete) return;
    const cur = h.current;
    if (!cur || h.seatOf(cur.id) !== seat) return;
    this.applyMove(seat, fallbackMove(h.legalMoves(seat)));
  }

  private async runBot(seat: number, signal: AbortSignal): Promise<void> {
    const h = this.hand;
    if (!h || h.isComplete || signal.aborted) return;
    const cur = h.current;
    if (!cur || h.seatOf(cur.id) !== seat) return;
    const persona: BotPersona = { style: cur.isBot ? this.occupants[seat]?.player.style ?? 'tag' : 'tag', difficulty: this.occupants[seat]?.player.difficulty ?? 'normal' };
    const { decision, thinkMs } = await decide(this.decisionContext(seat), persona, signal);
    if (config.logBots) {
      const mv = decision.move.type === 'bet' || decision.move.type === 'raise' ? `${decision.move.type} ${decision.move.amount}` : decision.move.type;
      console.log(`[bot] ${cur.name}(${persona.style}/${persona.difficulty}) ${decision.source} eq=${(decision.equity * 100).toFixed(0)}% -> ${mv} ${thinkMs}ms`);
    }
    if (signal.aborted || this.hand !== h || h.isComplete) return;
    const cur2 = h.current;
    if (!cur2 || h.seatOf(cur2.id) !== seat) return;
    const legal = h.legalMoves(seat);
    this.applyMove(seat, illegalReason(decision.move, legal) ? fallbackMove(legal) : decision.move);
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
    const preflopRaises = preflopActs.filter(isAggressive).length;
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
    this.applyMove(seat, move);
  }

  private applyMove(seat: number, move: PlayerMove): void {
    const h = this.hand!;
    const p = h.playerAt(seat)!;
    const res = h.act(seat, move);
    if (!res.ok) throw new UserFacingError(res.error);
    const { action, amount, streetTotal } = p.lastAction!;
    const text = describeAction(action, action === 'call' ? amount : streetTotal);
    this.handHistory.push(`${p.name}: ${text}`);
    this.broadcast({ type: 'action_log', handNumber: this.handNumber, seat, name: p.name, action, amount, text });
    if (h.isComplete) this.finishHand();
    else this.scheduleNext();
  }

  private finishHand(): void {
    const h = this.hand!;
    this.clearTimers();
    this.turnDeadline = this.fullTurnDeadline = 0;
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
          refunded: e.refunded,
        }))
      : [];
    const winnerSeat = h.showdown ? (h.showdown.uncontested ? h.showdown.entries.find((e) => e.won > 0)?.seat ?? null : null) : null;
    this.lastResult = { results, uncontested: h.showdown?.uncontested ?? false, winnerSeat };
    // 已登录真人：累计手数 / 胜场 / 本手盈亏到账号（盈亏 = 结束筹码 - 开始筹码，与补码无关，因为补码只发生在未参与本手时）
    const settled: Array<{ userId: string; won: boolean; net: number }> = [];
    const netBySeat = new Map<number, number>();
    const seats = h.players.map(hp => {
      const o = this.occupants[hp.seat]!;
      return {
        seat: hp.seat, playerId: hp.id, name: hp.name, isBot: hp.isBot,
        startStack: o.handStart, stack: hp.stack, isDealer: hp.seat === h.dealerSeat,
        style: o.player.style, difficulty: o.player.difficulty,
      };
    });
    for (const hp of h.players) {
      const o = this.occupants[hp.seat];
      if (!o) continue;
      o.player.stack = hp.stack;
      const net = o.handStart !== null ? hp.stack - o.handStart : 0;
      netBySeat.set(hp.seat, net);
      if (o.handUserId && o.handStart !== null) {
        settled.push({ userId: o.handUserId, won: results.some((r) => r.seat === hp.seat && r.won > 0), net });
      }
      o.handStart = null;
      o.handUserId = null;
    }
    try {
      transaction(() => {
        saveHand({
          roomCode: this.code,
          handNumber: h.handNumber,
          seed: this.seed,
          board: h.board,
          blinds: h.blinds,
          seats,
          actions: h.actions.map(a => ({ ...a, seat: h.seatOf(a.playerId) })),
          showdown: { pots: h.showdown?.pots, entries: results, uncontested: h.showdown?.uncontested },
        });
        if (settled.length) recordHandResults(settled);
      });
    } catch (error) {
      console.error('[room] 牌谱与战绩写入失败', error);
      this.notice('本手牌谱和战绩未能保存');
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
          wentToShowdown: !!h.showdown && !h.showdown.uncontested && !hp.folded,
          won: results.find((r) => r.seat === hp.seat)?.won ?? 0,
          net: netBySeat.get(hp.seat) ?? 0,
        };
      });
      applyHand(this.opponents, rows, resultRows);
    } catch (e) {
      console.warn('[room] 更新对手画像失败:', (e as Error).message);
    }
    this.botsRebuy();
    this.pushState();
    this.broadcastRoom();
    if (this.onSettle) {
      try {
        this.onSettle();
      } catch (e) {
        console.warn('[room] 结算回调失败:', (e as Error).message);
      }
    }
    // 摊牌后多停留几秒让玩家看清结果；期间所有真人点了「准备」就自动开下一手
    if (this.nextHandTimer) clearTimeout(this.nextHandTimer);
    this.nextHandTimer = setTimeout(() => {
      this.nextHandTimer = null;
      this.tryStartWhenReady();
    }, 6000);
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
      this.notice(`${o.player.name} 筹码不足，自动补码 ${n}，当前 ${o.player.stack}`);
    }
  }

  maybeCleanup(): void {
    if (this.humans().every((o) => o.send === null)) {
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
