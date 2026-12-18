import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Card, GameState, PlayerMove, RebuyRule, Seat } from '@poker/protocol';
import { BOT_STYLE_LABEL, SEAT_ANGLES, pickFreeSeat, type BotStyle, type BotDifficulty } from '@poker/protocol';
import { CardRow } from './Cards';
import { BetControls } from './BetControls';
import { bubbleSpace } from './chat-layout';
import { InviteLink, RoomCode } from './RoomInvite';
import { flyChips, useCountUp, useHandEvents, type HandEvents } from './useHandAnim';
import { Leaderboard } from './Leaderboard';
import type { AuthState } from './AuthPanel';
import type { LeaderboardEntry } from '@poker/protocol';

interface Props {
  state: GameState;
  roomCode: string;
  inviteLink: string;
  chat: { fromName: string; text: string; isSystem?: boolean }[];
  /** 头像上方的气泡按玩家 ID 显示最近一句。 */
  bubbles: Record<string, { text: string; id: number }>;
  log: string[];
  onAct: (move: PlayerMove) => void;
  onChat: (text: string) => void;
  onReady: () => void;
  /** 我是否已点「准备」；未开始前由 room_state 驱动 */
  meReady: boolean;
  /** 还没点「准备」的入座在线真人名字（不含自己） */
  waitingFor: string[];
  onLeave: () => void;
  onRebuy: (amount?: number) => void;
  onSit: (seat: number) => void;
  onAddBot: (seat: number) => void;
  onAddBotStyle: (style: BotStyle, difficulty: BotDifficulty) => void;
  canAddBot: boolean;
  /** 补码规则（来自 room_state）；未加入房间信息时为 null */
  rebuyRule: RebuyRule | null;
  /** 登录态；null 表示游客 */
  auth: AuthState | null;
  onLogout: () => void;
  leaderboard: LeaderboardEntry[] | null;
  leaderboardTotal: number;
}

/** 9 个座位沿椭圆分布（角度从顶部顺时针），与服务端自动选座共用同一张表 */
const ANGLES = SEAT_ANGLES;

// 座位块（约 190×58，scale .95 后 181×55）的一半，用于把桌面从 wrap 四周内缩，保证座位不被裁切
const FELT_HALF_W = 97;
// 上沿为两行聊天气泡和箭头留出空间。发言时不移动牌桌或座位。
const FELT_TOP = 82;
const FELT_BOTTOM = 40;
/* 座位锚点向桌心收的比例：上下沿座位的名字/下注标签不会被牌桌区域裁掉 */
const ANCHOR_INSET_Y = 0.88;

/**
 * 跑道形（圆角矩形，两端半圆）桌面上按"等弧长"定位座位。
 * @param phase 弧长相位（弧度）：-π/2 = 顶部中点，顺时针增长，一圈 2π
 * @param ratio 桌面宽高比（wrap 的 w/h）；决定两端半圆的圆心位置
 * @returns 相对桌面 wrap 的百分比坐标 (x, y) 与是否在右半边
 *
 * 以桌面包围盒 (0..W, 0..H) 建模，R = H/2：
 *   顶部直边：从 (R,0) 到 (W-R,0)         长度 W-2R
 *   右侧半圆：圆心 (W-R, R)，从 -90° 到 90°  弧长 πR
 *   底部直边：从 (W-R,H) 到 (R,H)          长度 W-2R
 *   左侧半圆：圆心 (R, R)，从 90° 到 270°   弧长 πR
 * 总周长 L = 2(W-2R) + 2πR。相位从顶部中点起顺时针。
 */
export function seatOnRacetrack(phase: number, ratio: number): { x: number; y: number; right: boolean } {
  const W = Math.max(ratio, 1.05);
  const H = 1;
  const R = H / 2;
  const straight = W - 2 * R;
  const L = 2 * straight + 2 * Math.PI * R;
  // 相位归一化到 [0, 2π)，-π/2 为起点
  let t = (phase + Math.PI / 2) % (2 * Math.PI);
  if (t < 0) t += 2 * Math.PI;
  let s = (t / (2 * Math.PI)) * L; // 弧长
  // 归一化坐标（0..1）
  let x: number;
  let y: number;
  if (s < straight) {
    // 顶部直边（从左到右）
    x = R + s;
    y = 0;
  } else if ((s -= straight) < Math.PI * R) {
    // 右侧半圆：角度 -90° → 90°
    const a = -Math.PI / 2 + s / R;
    x = W - R + R * Math.cos(a);
    y = R + R * Math.sin(a);
  } else if ((s -= Math.PI * R) < straight) {
    // 底部直边（从右到左）
    x = W - R - s;
    y = H;
  } else {
    // 左侧半圆：角度 90° → 270°
    const a = Math.PI / 2 + (s - straight) / R;
    x = R + R * Math.cos(a);
    y = R + R * Math.sin(a);
  }
  // 转为百分比；y 按 H=1 缩放，x 按 W 缩放
  return { x: (x / W) * 100, y: y * 100, right: x >= W / 2 };
}

/**
 * 补码面板：筹码输光后显示。
 * - 快捷金额：默认买入、½、2×
 * - 自定义输入（范围 [rule.min, rule.max - stack]）
 * - 服务端会把超过"上限 - 当前筹码"的部分截断
 */
function RebuyPanel({ me, rule, onRebuy }: { me: Seat; rule: RebuyRule | null; onRebuy: (amount?: number) => void }) {
  const maxAdd = rule ? Math.max(0, rule.max - me.stack) : Infinity;
  const min = rule?.min ?? 1;
  const def = rule?.default ?? 0;
  const [amount, setAmount] = useState<number>(def);
  useEffect(() => setAmount(def), [def]);
  // 自定义输入：空串时置 0（按钮禁用），而不是回退到默认值，避免"看起来买 3000 实际买 2000"
  const setCustom = (raw: string) => setAmount(raw.trim() === '' ? 0 : Number(raw));
  const quick = Array.from(new Set([def, Math.round(def / 2), def * 2])).filter((v) => v >= min && v <= maxAdd);
  const can = rule !== null && maxAdd >= min;
  return (
    <>
      <span className="rebuy-title">筹码已用尽</span>
      {rule && (
        <div className="rebuy-opts">
          <div className="quick">
            {quick.map((v) => (
              <button key={v} className={'mini ' + (amount === v ? 'on' : '')} onClick={() => setAmount(v)} type="button">
                {v}
              </button>
            ))}
          </div>
          <input
            className="rebuy-input"
            type="number"
            min={min}
            max={maxAdd}
            step={1}
            value={amount === 0 ? '' : amount}
            onChange={(e) => setCustom(e.target.value)}
            disabled={!can}
          />
          <button className="primary" onClick={() => onRebuy(amount)} disabled={!can || amount < min || amount > maxAdd} type="button">
            重新买入{can && amount >= min && amount <= maxAdd ? ' ' + amount : ''}
          </button>
        </div>
      )}
    </>
  );
}

export function Table({ state, roomCode, inviteLink, chat, bubbles, log, onAct, onChat, onReady, meReady, waitingFor, onLeave, onRebuy, onSit, onAddBot, onAddBotStyle, canAddBot, rebuyRule, auth, onLogout, leaderboard, leaderboardTotal }: Props) {
  const me = state.seats.find((s) => s.isYou);
  // "+ 机器人"只显示在推荐的空位上（与已占座位角度差最大），避免相邻座位块互相遮挡
  const botSeat = canAddBot ? pickFreeSeat((i) => !!state.seats.find((s) => s.index === i)?.playerId, state.seats.length) : -1;
  const myTurn = !!me?.isTurn;
  const [showRoom, setShowRoom] = useState(false);
  const [showLb, setShowLb] = useState(false);

  const seats = state.seats;
  const seatedCount = seats.filter((s) => s.inHand || (s.playerId && !s.folded)).length;
  // 桌面 wrap 的像素尺寸（座位沿跑道形周长分布需要知道两端半圆的位置，并且要把座位块整体约束在桌面区域内）
  const [wrapSize, setWrapSize] = useState({ w: 1100, h: 520 });
  const tableWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = tableWrapRef.current;
    if (!el) return;
    const update = () => setWrapSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 桌面（跑道形）几何：由 JS 统一计算，保证座位块（以锚点为中心）永远不会越出 wrap。
  const felt = useMemo(() => {
    if (wrapSize.w <= 600) {
      // 窄屏牌桌纵向展开，公共牌位于第 3 排和第 4 排之间。
      return { w: wrapSize.w * 0.7, h: wrapSize.h * 0.8, left: wrapSize.w * 0.15, top: wrapSize.h * 0.16 };
    }
    const availW = Math.max(120, wrapSize.w - FELT_HALF_W * 2);
    const availH = Math.max(80, wrapSize.h - FELT_TOP - FELT_BOTTOM);
    // 宽高比限制在 1.9–3.0：太窄会挤，太扁（矮屏）也不至于离谱；中间区间尽量铺满可用空间
    const ratio = Math.min(3, Math.max(1.9, availW / availH));
    const h = Math.min(availH, availW / ratio);
    const w = h * ratio;
    return { w, h, left: (wrapSize.w - w) / 2, top: Math.max(FELT_TOP, (wrapSize.h - h) / 2) };
  }, [wrapSize]);

  function seatPosition(index: number) {
    if (wrapSize.w <= 600) {
      // 顶部一席，其余座位按顺时针分列两侧，中央留出公共牌和底池。
      const row = Math.min(index, ANGLES.length - index);
      const x = index === 0 ? 50 : index <= 4 ? 75 : 25;
      return { x, y: [15, 30, 45, 78, 93][row]! };
    }
    const unit = seatOnRacetrack((ANGLES[index] ?? 0) * (Math.PI / 180), felt.w / Math.max(1, felt.h));
    const anchorY = 50 + (unit.y - 50) * ANCHOR_INSET_Y;
    return {
      x: ((felt.left + (unit.x / 100) * felt.w) / Math.max(1, wrapSize.w)) * 100,
      y: ((felt.top + (anchorY / 100) * felt.h) / Math.max(1, wrapSize.h)) * 100,
    };
  }

  const compactBubble = (i: number) => wrapSize.w <= 600 && wrapSize.h < 560 && i !== 0;

  const streetName = { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌', showdown: '摊牌' }[state.street];

  // 底池数字滚动
  const potShown = useCountUp(state.pots.total);
  const sidePots = state.pots.side;
  const mainPot = state.pots.main;

  /* ---------- 动画事件 ---------- */
  const events = useHandEvents(state);
  const potRef = useRef<HTMLDivElement>(null);
  const avatarRefs = useRef<(HTMLDivElement | null)[]>([]);
  // 座位会因发牌、弃牌和屏幕尺寸变化而移动。只在有气泡时测量，先读完位置再写入样式。
  useLayoutEffect(() => {
    const wrap = tableWrapRef.current;
    if (!wrap || !Object.keys(bubbles).length) return;
    const table = wrap.getBoundingClientRect();
    const avatars = avatarRefs.current.map(el => el?.getBoundingClientRect());
    const pot = potRef.current?.getBoundingClientRect();
    const occupied = avatars.filter((rect): rect is DOMRect => !!rect);
    avatars.forEach((rect, i) => {
      const player = seats[i]?.playerId;
      const anchor = avatarRefs.current[i];
      if (!rect || !anchor || !player || !bubbles[player]) return;
      const space = bubbleSpace(rect, occupied, table, compactBubble(i), pot);
      anchor.style.setProperty('--room-left', `${space.left}px`);
      anchor.style.setProperty('--room-right', `${space.right}px`);
    });
  }, [bubbles, seats, wrapSize]);

  // 每个座位最后一次出现"下注 N"胶囊时的位置（街切换时 .bet 已卸载，仍能从原位起飞）
  const betPosRef = useRef<({ x: number; y: number } | null)[]>([]);
  const [potBump, setPotBump] = useState(0);

  useEffect(() => {
    const wrap = tableWrapRef.current;
    if (!wrap) return;
    const e = events;
    // 收注：从各座位"下注 N"最后出现的位置飞向底池
    if (e.collectBets.length > 0) {
      const pot = potRef.current;
      for (const { seat, amount } of e.collectBets) {
        const chips = Math.min(5, 1 + Math.floor(amount / Math.max(1, state.blinds.bb)));
        flyChips(wrap, pot, betPosRef.current[seat] ?? avatarRefs.current[seat], chips, 45, 6);
      }
      setPotBump((n) => n + 1);
    }
    // 摊牌：底池飞向赢家
    if (e.winners.length > 0) {
      const pot = potRef.current;
      for (const { seat, amount } of e.winners) {
        const chips = Math.min(6, 2 + Math.floor(amount / Math.max(1, state.blinds.bb * 4)));
        window.setTimeout(() => flyChips(wrap, avatarRefs.current[seat] ?? null, pot, chips, 50), 650);
      }
    }
  }, [events, state.blinds.bb]);

  useEffect(() => {
    if (potBump === 0) return;
    const el = potRef.current;
    if (!el) return;
    el.classList.remove('bump');
    // 强制重排以重启动画
    void el.offsetWidth;
    el.classList.add('bump');
  }, [potBump]);

  const dealing = events.newHand;

  return (
    <div className="table-screen">
      <div className="topbar">
        <div className="brand">♠ 德州扑克</div>
        <div className="hand-info">
          第 {state.handNumber} 手 · {streetName}
          {state.blinds.sb > 0 && <span className="dim"> · 盲注 {state.blinds.sb}/{state.blinds.bb}</span>}
        </div>
        <div className="table-invite">
          <RoomCode code={roomCode} compact />
          <InviteLink code={roomCode} link={inviteLink} compact />
        </div>
        <div className="top-actions">
          {auth && (
            <span className="auth-chip" title={`@${auth.username}`}>
              <i>{auth.avatar}</i>
              <span className="auth-name">{auth.nick}</span>
              <b className={auth.net >= 0 ? 'pos' : 'neg'}>
                {auth.net >= 0 ? '+' : ''}
                {auth.net}
              </b>
            </span>
          )}
          <button className="ghost small" onClick={() => setShowLb(true)} type="button">
            🏆 排行榜
          </button>
          <button className="ghost small" onClick={() => setShowRoom(true)} type="button">
            房间信息
          </button>
          <button
            className="ghost small"
            onClick={onLeave}
            type="button"
            disabled={!!me?.inHand && !state.showdown}
            title={me?.inHand && !state.showdown ? '本手牌尚未结束，摊牌后才能离开' : undefined}
          >
            离开
          </button>
        </div>
      </div>

      <div className="table-wrap" ref={tableWrapRef}>
        <div
          className="table-felt"
          style={{ left: felt.left, top: felt.top, width: felt.w, height: felt.h }}
        >
          <div className="table-rim" />
          <div className="table-inner">
            <div className="board">
              {state.board.length === 0 ? (
                <div className="board-placeholder">{state.street === 'preflop' ? '等待翻牌…' : ''}</div>
              ) : (
                <CardRow cards={state.board} animIn={events.newBoard} dealing={dealing} />
              )}
            </div>
            <div className="pot-area" ref={potRef}>
              <div className="pot-chips" />
              <div className="pot-text">
                底池 <b>{potShown}</b>
                {sidePots.length > 0 && <span className="dim"> · 主池 {mainPot}</span>}
                {sidePots.map((s, i) => (
                  <span key={i} className="dim">
                    {' '}
                    · 边池{i + 1} {s}
                  </span>
                ))}
              </div>
            </div>
            {seatedCount <= 1 && !state.showdown && state.handNumber > 0 && (
              <div className="table-msg">等待其他玩家入座…</div>
            )}
          </div>
        </div>

        {seats.map((s, i) => {
          const { x, y } = seatPosition(i);
          return (
            <SeatView
              key={i}
              seat={s}
              x={x}
              y={y}
              side={x >= 50 ? 'right' : 'left'}
              bubble={s.playerId ? bubbles[s.playerId] : undefined}
              compactBubble={compactBubble(i)}
              onSit={onSit}
              canSit={!me}
              onAddBot={onAddBot}
              canAddBot={i === botSeat}
              dealing={dealing}
              justFolded={events.foldSeats.includes(i)}
              eventsId={events.id}
              street={state.street}
              betRef={(el) => {
                if (el) {
                  const r = el.getBoundingClientRect();
                  const w = tableWrapRef.current?.getBoundingClientRect();
                  if (w) betPosRef.current[i] = { x: r.left + r.width / 2 - w.left, y: r.top + r.height / 2 - w.top };
                }
              }}
              avatarRef={(el) => (avatarRefs.current[i] = el)}
            />
          );
        })}
      </div>

      <div className="bottom">
        <ChatBox chat={chat} onChat={onChat} />

        <div className={`action-panel ${myTurn ? 'active' : ''}`}>
          {!me?.inHand && me?.playerId && (
            <div className="waiting">
              {me.stack <= 0 ? (
                <RebuyPanel me={me} rule={rebuyRule} onRebuy={onRebuy} />
              ) : me.stack < Math.max(rebuyRule?.min ?? 0, state.blinds.bb) ? (
                <>
                  <span>筹码偏低，建议补码</span>
                  <button className="primary" onClick={() => onRebuy()} type="button">
                    补码 {rebuyRule?.default ?? ''}
                  </button>
                </>
              ) : meReady ? (
                <span className="waiting-text">
                  已准备{waitingFor.length > 0 ? `，等待 ${waitingFor.join('、')} 点「准备」…` : '，等待其他玩家加入或准备…'}
                </span>
              ) : (
                <button className="primary" onClick={onReady} type="button">
                  准备 / 开始下一手
                </button>
              )}
            </div>
          )}
          {myTurn && me && state.legal && (
            <>
              <div className="my-cards" key={`turn-${state.handNumber}`}>
                <div className="label">你的手牌</div>
                {me.cards && <CardRow cards={me.cards} large dealing={dealing} />}
              </div>
              <BetControls key={`${state.handNumber}-${state.street}-${state.currentBet}`} state={state} onAct={onAct} />
            </>
          )}
          {!myTurn && me?.inHand && (
            <div className="my-cards idle" key={`idle-${state.handNumber}`}>
              <div className="label">你的手牌</div>
              {me.cards && <CardRow cards={me.cards} large dealing={dealing} />}
              <div className="waiting-text">
                {state.actionSeat !== null && seats[state.actionSeat] ? `等待 ${seats[state.actionSeat]!.name} 行动…` : ''}
              </div>
            </div>
          )}
        </div>
      </div>

      {showLb && (
        <Leaderboard
          entries={leaderboard ?? []}
          total={leaderboardTotal}
          loggedIn={!!auth}
          onClose={() => setShowLb(false)}
          onLogin={() => setShowLb(false)}
        />
      )}
      {showRoom && (
        <div className="modal-back" onClick={() => setShowRoom(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <RoomCode code={roomCode} />
            <InviteLink code={roomCode} link={inviteLink} />
            <h3>牌局记录</h3>
            {canAddBot && (
              <div className="modal-bots">
                <div className="dim">添加机器人：</div>
                <div className="quick">
                  {(['tag', 'lag', 'calling-station', 'maniac'] as const).map((st) => (
                    <button key={st} className="mini" onClick={() => onAddBotStyle(st, 'normal')} type="button">
                      {BOT_STYLE_LABEL[st]}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="log-list">
              {log.slice(-30).map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
            <button className="ghost" onClick={() => setShowRoom(false)} type="button">
              关闭
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- 座位 ---------- */

interface SeatViewProps {
  seat: Seat;
  x: number;
  y: number;
  onSit: (s: number) => void;
  canSit: boolean;
  onAddBot: (s: number) => void;
  canAddBot: boolean;
  /** 本帧是新发牌 */
  dealing: boolean;
  /** 本帧刚弃牌 */
  justFolded: boolean;
  /** 当前动画事件 id（用于驱动弃牌的一次性定时器） */
  eventsId: number;
  /** 横向布局方向：头像靠桌边、手牌朝桌心 */
  side: 'left' | 'right';
  /** 最近一次发言（无则 undefined） */
  bubble?: { text: string; id: number };
  compactBubble: boolean;
  street: string;
  betRef: (el: HTMLSpanElement | null) => void;
  avatarRef: (el: HTMLDivElement | null) => void;
}

function SeatView({ seat, x, y, side, onSit, canSit, onAddBot, canAddBot, dealing, justFolded, eventsId, bubble, compactBubble, street, betRef, avatarRef }: SeatViewProps) {
  const cards = seat.cards ?? seat.revealedCards;
  const showHidden = seat.inHand && !seat.folded && !cards && !seat.isYou;
  const empty = !seat.playerId;

  // 弃牌动画：本帧刚弃牌时，保留 380ms 的牌背让"滑走"动画播完再卸载
  const [foldAnim, setFoldAnim] = useState(false);
  // 用"弃牌事件 id"驱动：事件推进后 justFolded 变 false 不会触发 cleanup，定时器得以完成
  const foldEventId = justFolded ? eventsId : 0;
  useEffect(() => {
    if (!foldEventId) return;
    setFoldAnim(true);
    const t = window.setTimeout(() => setFoldAnim(false), 380);
    return () => window.clearTimeout(t);
  }, [foldEventId]);
  const showFoldCards = foldAnim && !cards;

  // 摊牌亮牌：revealedCards 从 null → 有值时播放翻牌
  const [revealKey, setRevealKey] = useState(0);
  const hadReveal = useRef(false);
  useEffect(() => {
    if (seat.revealedCards && !hadReveal.current) {
      hadReveal.current = true;
      setRevealKey((n) => n + 1);
    }
    if (!seat.revealedCards) hadReveal.current = false;
  }, [seat.revealedCards]);

  // 只显示当前街的动作标签（引擎保留上一街文本）
  const actionLabel = seat.lastAction && seat.lastActionStreet === street ? seat.lastAction : null;

  return (
    <div
      className={`seat side ${side} ${seat.isTurn ? 'turn' : ''} ${seat.folded ? 'folded' : ''} ${seat.isYou ? 'me' : ''} ${empty ? 'empty' : ''} ${seat.wonAmount ? 'winner' : ''} ${bubble ? 'speaking' : ''}`}
      style={{ left: `${x}%`, top: `${y}%` }}
      key={seat.index}
    >
      {empty ? (
        <>
          {canSit && (
            <button className="sit-btn" onClick={() => onSit(seat.index)} type="button">
              入座
            </button>
          )}
          {canAddBot && (
            <button className="sit-btn" onClick={() => onAddBot(seat.index)} type="button">
              + 机器人
            </button>
          )}
        </>
      ) : (
        <>
          {seat.isDealer && <div className="dealer-btn">D</div>}
          <div className="avatar-anchor" ref={avatarRef}>
            <div className="seat-avatar">
              <span>{seat.avatar}</span>
              {seat.isSb && <i className="blind-tag">SB</i>}
              {seat.isBb && <i className="blind-tag">BB</i>}
            </div>
            {bubble && (
              <div
                key={bubble.id}
                className={`seat-bubble${compactBubble ? ' compact' : ''}`}
                role="status"
                aria-label={`${seat.name} 发言`}
              >
                <span>{bubble.text}</span>
              </div>
            )}
          </div>
          <div className="seat-info">
            {seat.allIn && <div className="allin-tag">ALL-IN</div>}
            <div className="seat-name">
              {seat.name}
              {seat.wonAmount ? <span className="won">+{seat.wonAmount}</span> : null}
            </div>
            <div className="seat-stack">
              {seat.stack}
              {seat.streetBet > 0 && (
                <span className="bet" ref={betRef}>
                  下注 {seat.streetBet}
                </span>
              )}
            </div>
            {actionLabel && (
              <div className="seat-action" key={`${seat.index}-${actionLabel}-${street}`}>
                {actionLabel}
              </div>
            )}
          </div>
          {(cards || showHidden || showFoldCards) && (
            <div className={`seat-cards ${showFoldCards ? 'folding' : ''}`}>
              {cards ? (
                <CardRow key={`${seat.index}-${revealKey}-${cards[0]}`} cards={cards} small reveal={revealKey > 0 && !!seat.revealedCards} dealing={dealing && !seat.revealedCards} overlap />
              ) : (
                <CardRow cards={hiddenPair} small hidden dealing={dealing} overlap />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

const hiddenPair: [Card, Card] = ['As', 'As'];

type ChatMsg = { fromName: string; text: string; isSystem?: boolean };
const STICK_THRESHOLD = 24; // 距底部小于此值视为"贴底"，新消息自动跟随

/**
 * 聊天框：
 * - 用户在底部时，新消息自动滚到底
 * - 用户往上翻看历史时，新消息不抢滚动条，改为显示"↓ N 条新消息"浮标，点击才回到底部
 * - 自己发消息后总是回到底部
 */
function ChatBox({ chat, onChat }: { chat: ChatMsg[]; onChat: (text: string) => void }) {
  const listRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true); // 是否贴底（用 ref 而不是 state：滚动事件很频繁）
  const [unread, setUnread] = useState(0);
  const [text, setText] = useState('');

  const isAtBottom = () => {
    const el = listRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD;
  };
  const scrollToBottom = (smooth = false) => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };

  /**
   * 只有"用户手势"才能改变贴底状态；程序自己 scrollTo 引起的 scroll 事件直接忽略。
   * 不能在 onScroll 里单纯按位置判定：内容变化时浏览器可能补偿 scrollTop（scroll anchoring），
   * 那次被动滚动恰好落在底部阈值内，就会把正在往上翻的用户重新拽到底——即"抢滚动条"。
   */
  const programmaticTopRef = useRef(-1);
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    // 程序滚动：scrollToBottom 设定了目标位置，到达（或越过）后即视为完成，清理标记
    if (programmaticTopRef.current >= 0) {
      if (Math.abs(el.scrollTop - programmaticTopRef.current) < 2 || el.scrollTop > programmaticTopRef.current) {
        programmaticTopRef.current = -1;
      }
      return;
    }
    if (el.scrollHeight <= el.clientHeight + 1) {
      stickRef.current = true;
      setUnread(0);
      return;
    }
    if (isAtBottom()) {
      stickRef.current = true;
      setUnread(0);
    } else {
      stickRef.current = false;
    }
  };
  // 手势开始就立刻按当前位置判定一次（不等 scroll 事件），保证滚轮一动手就脱离贴底
  const onUserGesture = () => {
    if (programmaticTopRef.current >= 0) return;
    const el = listRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight + 1) return;
    if (isAtBottom()) return; // 还在底部，等真正滚动后再判定
    stickRef.current = false;
  };

  // 新消息到达：在浏览器绘制前同步滚动，避免闪一下旧位置
  useLayoutEffect(() => {
    const el = listRef.current;
    if (stickRef.current) {
      if (el) programmaticTopRef.current = Math.max(0, el.scrollHeight - el.clientHeight);
      scrollToBottom(false);
    } else {
      // 保持阅读位置：记录旧 scrollTop，布局变化后恢复（CSS 已关掉 overflow-anchor，这里是双保险）
      if (el) {
        const prev = el.scrollTop;
        requestAnimationFrame(() => {
          if (listRef.current && !stickRef.current) listRef.current.scrollTop = prev;
        });
      }
      setUnread((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat]);

  useLayoutEffect(() => {
    scrollToBottom(false);
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    onChat(t);
    setText('');
    // 自己发消息 → 回贴底；消息从服务端回显时 useLayoutEffect([chat]) 会滚到底，这里不额外安排滚动
    // （若在此处 rAF 平滑滚动，用户在手势窗口内往上翻会被拽回底部）
    stickRef.current = true;
    setUnread(0);
  };

  return (
    <div className="chat">
      <div
        className="chat-list"
        ref={listRef}
        onScroll={onScroll}
        onWheel={onUserGesture}
        onTouchStart={onUserGesture}
        onTouchMove={onUserGesture}
        onKeyDown={onUserGesture}
      >
        {chat.map((c, i) => (
          <div key={i} className="chat-line">
            {c.isSystem ? <span className="dim">{c.text}</span> : <><b>{c.fromName}</b> {c.text}</>}
          </div>
        ))}
        {chat.length === 0 && <div className="chat-line dim">还没有人说话，AI 不会发言</div>}
      </div>
      {unread > 0 && (
        <button type="button" className="chat-new" onClick={() => { stickRef.current = true; setUnread(0); scrollToBottom(true); }}>
          ↓ {unread} 条新消息
        </button>
      )}
      <form className="chat-form" onSubmit={submit}>
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={120} placeholder="和真人聊天…" />
        <button type="submit" className="mini">
          发送
        </button>
      </form>
    </div>
  );
}
