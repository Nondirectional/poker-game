import { useEffect, useMemo, useState } from 'react';
import type { GameState, PlayerMove, Seat } from '@poker/protocol';
import { BOT_STYLE_LABEL, SEAT_ANGLES, pickFreeSeat, type BotStyle, type BotDifficulty } from '@poker/protocol';
import { CardRow } from './Cards';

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

  const [pot, mainPot, sidePots] = useMemo(() => {
    const total = state.pots.total;
    const main = state.pots.main;
    return [total, main, state.pots.side] as const;
  }, [state.pots]);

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

      <div className="table-wrap">
        <div className="table-felt">
          <div className="table-rim" />
          <div className="table-inner">
            <div className="board">
              {state.board.length === 0 ? (
                <div className="board-placeholder">{state.street === 'preflop' ? '等待翻牌…' : ''}</div>
              ) : (
                <CardRow cards={state.board} />
              )}
            </div>
            <div className="pot-area">
              <div className="pot-chips" />
              <div className="pot-text">
                底池 <b>{pot}</b>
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
          const ry = 43;
          const x = 50 + rx * Math.cos(angle);
          const sy = Math.sin(angle);
          // 下半圈（30°/70°/110°）：锚点在手牌下沿，整块向上生长，不侵入底部操作区；
          // 上半圈与两侧（-10° 及以上）：锚点在头像上沿，向下生长
          const bottom = sy >= 0.3;
          // 上半圈略向上提（顶部座位块向下长约 160px，不能压到中央公共牌）
          const y = bottom ? 50 + ry * sy * 0.92 : 50 + ry * sy * 0.99 + 1.5;
          return <SeatView key={i} seat={s} x={x} y={y} bottom={bottom} onSit={onSit} canSit={!me?.inHand} onAddBot={onAddBot} canAddBot={i === botSeat} />;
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
              <div className="my-cards">
                <div className="label">你的手牌</div>
                {me.cards && <CardRow cards={me.cards} small />}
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
              {me.timeLeft !== null && <div className="timer">剩余 {me.timeLeft}s</div>}
            </>
          )}
          {!myTurn && me?.inHand && (
            <div className="my-cards idle">
              <div className="label">你的手牌</div>
              {me.cards && <CardRow cards={me.cards} small />}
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

function SeatView({ seat, x, y, bottom, onSit, canSit, onAddBot, canAddBot }: { seat: Seat; x: number; y: number; bottom: boolean; onSit: (s: number) => void; canSit: boolean; onAddBot: (s: number) => void; canAddBot: boolean }) {
  const cards = seat.cards ?? seat.revealedCards;
  const showHidden = seat.inHand && !seat.folded && !cards && !seat.isYou;
  const empty = !seat.playerId;
  return (
    <div
      className={`seat ${bottom ? 'lower' : 'upper'} ${seat.isTurn ? 'turn' : ''} ${seat.folded ? 'folded' : ''} ${seat.isYou ? 'me' : ''} ${empty ? 'empty' : ''}`}
      style={{ left: `${x}%`, top: `${y}%` }}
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
          <div className="seat-avatar">
            <span>{seat.avatar}</span>
            {seat.isSb && <i className="blind-tag">SB</i>}
            {seat.isBb && <i className="blind-tag">BB</i>}
          </div>
          {seat.allIn && <div className="allin-tag">ALL-IN</div>}
          <div className="seat-name">
            {seat.name}
            {seat.wonAmount ? <span className="won">+{seat.wonAmount}</span> : null}
          </div>
          <div className="seat-stack">
            {seat.stack}
            {seat.streetBet > 0 && <span className="bet">下注 {seat.streetBet}</span>}
          </div>
          {(cards || showHidden) && (
            <div className="seat-cards">
              {cards ? <CardRow cards={cards} small /> : <div className="card-row"><div className="card small back"><div className="card-back" /></div><div className="card small back"><div className="card-back" /></div></div>}
            </div>
          )}
          {seat.lastAction && <div className="seat-action">{seat.lastAction}</div>}
        </>
      )}
    </div>
  );
}
