import { useEffect, useMemo, useRef, useState } from 'react';
import type { Card, GameState, PlayerMove, Seat } from '@poker/protocol';
import { BOT_STYLE_LABEL, SEAT_ANGLES, pickFreeSeat, type BotStyle, type BotDifficulty } from '@poker/protocol';
import { CardRow } from './Cards';
import { flyChips, useCountUp, useHandEvents, type HandEvents } from './useHandAnim';

interface Props {
  state: GameState;
  chat: { fromName: string; text: string; isSystem?: boolean }[];
  log: string[];
  onAct: (move: PlayerMove) => void;
  onChat: (text: string) => void;
  onReady: () => void;
  onLeave: () => void;
  onRebuy: () => void;
  onOpenRoom: () => void;
  onSit: (seat: number) => void;
  onAddBot: (seat: number) => void;
  onAddBotStyle: (style: BotStyle, difficulty: BotDifficulty) => void;
  canAddBot: boolean;
}

/** 9 个座位沿椭圆分布（角度从顶部顺时针），与服务端自动选座共用同一张表 */
const ANGLES = SEAT_ANGLES;
/** 采用横向布局的座位索引（左右两侧各两个） */
const SIDE_SEATS = [2, 3, 6, 7];

export function Table({ state, chat, log, onAct, onChat, onReady, onLeave, onRebuy, onOpenRoom, onSit, onAddBot, onAddBotStyle, canAddBot }: Props) {
  const me = state.seats.find((s) => s.isYou);
  // "+ 机器人"只显示在推荐的空位上（与已占座位角度差最大），避免相邻座位块互相遮挡
  const botSeat = canAddBot && state.handNumber === 0 ? pickFreeSeat((i) => !!state.seats.find((s) => s.index === i)?.playerId, state.seats.length) : -1;
  const myTurn = !!me?.isTurn;
  const toCall = me ? Math.max(0, state.currentBet - me.streetBet) : 0;
  const maxTo = me ? me.streetBet + me.stack : 0;
  const minTo = state.currentBet === 0 ? Math.max(state.blinds.bb, state.minRaise) : Math.min(maxTo, state.currentBet + state.minRaise);
  const canRaise = !!me && me.stack > toCall;
  const [raiseTo, setRaiseTo] = useState(minTo);
  useEffect(() => setRaiseTo(minTo), [minTo, state.street, state.handNumber]);

  const [chatText, setChatText] = useState('');
  const [showRoom, setShowRoom] = useState(false);

  const seats = state.seats;
  const seatedCount = seats.filter((s) => s.inHand || (s.playerId && !s.folded)).length;

  const streetName = { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌', showdown: '摊牌' }[state.street];

  const act = (move: PlayerMove) => onAct(move);

  // 底池数字滚动
  const potShown = useCountUp(state.pots.total);
  const sidePots = state.pots.side;
  const mainPot = state.pots.main;

  /* ---------- 动画事件 ---------- */
  const events = useHandEvents(state);
  const wrapRef = useRef<HTMLDivElement>(null);
  const potRef = useRef<HTMLDivElement>(null);
  const avatarRefs = useRef<(HTMLDivElement | null)[]>([]);
  // 每个座位最后一次出现"下注 N"胶囊时的位置（街切换时 .bet 已卸载，仍能从原位起飞）
  const betPosRef = useRef<({ x: number; y: number } | null)[]>([]);
  const [potBump, setPotBump] = useState(0);

  useEffect(() => {
    const wrap = wrapRef.current;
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
        <div className="top-actions">
          <button className="ghost small" onClick={() => setShowRoom(true)} type="button">
            房间信息
          </button>
          <button className="ghost small" onClick={onLeave} type="button">
            离开
          </button>
        </div>
      </div>

      <div className="table-wrap" ref={wrapRef}>
        <div className="table-felt">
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
          const angle = (ANGLES[i] ?? 0) * (Math.PI / 180);
          // 椭圆参数：半径按百分比
          const rx = 42;
          const ry = 44;
          const x = 50 + rx * Math.cos(angle);
          const sy = Math.sin(angle);
          // 三种座位块形态：
          //  - 竖向·下半圈（70°/114°）：锚点在手牌下沿，整块向上生长，不侵入底部操作区
          //  - 竖向·上半圈（-90°/-52°/232°）：锚点在头像上沿，向下生长
          //  - 横向·两侧（-12°/26°/154°/194°）：头像 | 名字筹码 | 手牌 并排，块高只有 ~60px，
          //    以锚点为中心居中。9 人满员时上半圈与下半圈在两侧只隔 ~140px，竖向块（各 ~170px）必然重叠，横向块才放得下
          const side = SIDE_SEATS.includes(i);
          const bottom = !side && sy >= 0.3;
          // 上半圈略向上提（顶部座位块向下长约 160px，不能压到中央公共牌）
          const y = bottom ? 50 + ry * sy * 0.92 : side ? 50 + ry * sy * (sy > 0 ? 0.86 : 1.0) : 50 + ry * sy * 0.99 + 1.5;
          return (
            <SeatView
              key={i}
              seat={s}
              x={x}
              y={y}
              bottom={bottom}
              side={side ? (Math.cos(angle) > 0 ? 'right' : 'left') : null}
              onSit={onSit}
              canSit={!me?.inHand}
              onAddBot={onAddBot}
              canAddBot={i === botSeat}
              dealing={dealing}
              justFolded={events.foldSeats.includes(i)}
              eventsId={events.id}
              street={state.street}
              betRef={(el) => {
                if (el) {
                  const r = el.getBoundingClientRect();
                  const w = wrapRef.current?.getBoundingClientRect();
                  if (w) betPosRef.current[i] = { x: r.left + r.width / 2 - w.left, y: r.top + r.height / 2 - w.top };
                }
              }}
              avatarRef={(el) => (avatarRefs.current[i] = el)}
            />
          );
        })}
      </div>

      <div className="bottom">
        <div className="chat">
          <div className="chat-list">
            {chat.slice(-8).map((c, i) => (
              <div key={i} className="chat-line">
                <b>{c.fromName}</b> {c.text}
              </div>
            ))}
            {chat.length === 0 && <div className="chat-line dim">牌桌聊天…</div>}
          </div>
          <form
            className="chat-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (chatText.trim()) {
                onChat(chatText);
                setChatText('');
              }
            }}
          >
            <input value={chatText} onChange={(e) => setChatText(e.target.value)} maxLength={120} placeholder="说点什么…" />
            <button type="submit" className="mini">
              发送
            </button>
          </form>
        </div>

        <div className={`action-panel ${myTurn ? 'active' : ''}`}>
          {!me?.inHand && me?.playerId && (
            <div className="waiting">
              {me.stack <= 0 ? (
                <>
                  <span>筹码已用尽</span>
                  <button className="primary" onClick={onRebuy} type="button">
                    重新买入
                  </button>
                </>
              ) : (
                <button className="primary" onClick={onReady} type="button">
                  准备 / 开始下一手
                </button>
              )}
            </div>
          )}
          {myTurn && me && (
            <>
              <div className="my-cards" key={`turn-${state.handNumber}`}>
                <div className="label">你的手牌</div>
                {me.cards && <CardRow cards={me.cards} small dealing={dealing} />}
              </div>
              <div className="buttons">
                {toCall > 0 && !me.allIn && (
                  <button className="btn fold" onClick={() => act({ type: 'fold' })} type="button">
                    弃牌
                  </button>
                )}
                {toCall === 0 && (
                  <button className="btn check" onClick={() => act({ type: 'check' })} type="button">
                    过牌
                  </button>
                )}
                {toCall > 0 && (
                  <button className="btn call" onClick={() => act({ type: 'call' })} type="button">
                    跟注 {Math.min(toCall, me.stack)}
                  </button>
                )}
                {canRaise && (
                  <>
                    {state.currentBet === 0 ? (
                      <button className="btn raise" onClick={() => act({ type: 'bet', amount: raiseTo })} type="button">
                        下注 {raiseTo}
                      </button>
                    ) : (
                      <button className="btn raise" onClick={() => act({ type: 'raise', amount: raiseTo })} type="button">
                        加注到 {raiseTo}
                      </button>
                    )}
                    <button className="btn allin" onClick={() => act({ type: 'allin' })} type="button">
                      全下 {maxTo}
                    </button>
                  </>
                )}
              </div>
              {canRaise && (
                <div className="slider">
                  <span>{minTo}</span>
                  <input type="range" min={minTo} max={maxTo} step={state.blinds.bb} value={Math.min(raiseTo, maxTo)} onChange={(e) => setRaiseTo(Number(e.target.value))} />
                  <span>{maxTo}</span>
                  <div className="quick">
                    <button className="mini" onClick={() => setRaiseTo(Math.min(maxTo, Math.round(state.pots.total * 0.5)))} type="button">
                      ½ 池
                    </button>
                    <button className="mini" onClick={() => setRaiseTo(Math.min(maxTo, state.pots.total))} type="button">
                      满池
                    </button>
                    <button className="mini" onClick={() => setRaiseTo(maxTo)} type="button">
                      全下
                    </button>
                  </div>
                </div>
              )}
              {me.timeLeft !== null && <div className={`timer ${me.timeLeft <= 10 ? 'urgent' : ''}`}>剩余 {me.timeLeft}s</div>}
            </>
          )}
          {!myTurn && me?.inHand && (
            <div className="my-cards idle" key={`idle-${state.handNumber}`}>
              <div className="label">你的手牌</div>
              {me.cards && <CardRow cards={me.cards} small dealing={dealing} />}
              <div className="waiting-text">
                {state.actionSeat !== null && seats[state.actionSeat] ? `等待 ${seats[state.actionSeat]!.name} 行动…` : ''}
              </div>
            </div>
          )}
        </div>
      </div>

      {showRoom && (
        <div className="modal-back" onClick={() => setShowRoom(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>牌局记录</h3>
            {canAddBot && state.handNumber === 0 && (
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
  bottom: boolean;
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
  /** 横向布局及方向 */
  side: 'left' | 'right' | null;
  street: string;
  betRef: (el: HTMLSpanElement | null) => void;
  avatarRef: (el: HTMLDivElement | null) => void;
}

function SeatView({ seat, x, y, bottom, side, onSit, canSit, onAddBot, canAddBot, dealing, justFolded, eventsId, street, betRef, avatarRef }: SeatViewProps) {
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
      className={`seat ${side ? `side ${side}` : bottom ? 'lower' : 'upper'} ${seat.isTurn ? 'turn' : ''} ${seat.folded ? 'folded' : ''} ${seat.isYou ? 'me' : ''} ${empty ? 'empty' : ''} ${seat.wonAmount ? 'winner' : ''}`}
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
          <div className="seat-avatar" ref={avatarRef}>
            <span>{seat.avatar}</span>
            {seat.isSb && <i className="blind-tag">SB</i>}
            {seat.isBb && <i className="blind-tag">BB</i>}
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
                <CardRow key={`${seat.index}-${revealKey}-${cards[0]}`} cards={cards} small reveal={revealKey > 0 && !!seat.revealedCards} dealing={dealing && !seat.revealedCards} overlap={!!side} />
              ) : (
                <CardRow cards={hiddenPair} small hidden dealing={dealing} overlap={!!side} />
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

const hiddenPair: [Card, Card] = ['As', 'As'];
