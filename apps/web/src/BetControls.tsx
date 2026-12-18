import { useEffect, useState } from 'react';
import type { GameState, PlayerMove } from '@poker/protocol';

/** 按最近一次服务端快照校时，切换后台后按实际经过时间补齐。 */
function TurnTimer({ seconds }: { seconds: number }) {
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    const end = Date.now() + seconds * 1000;
    setLeft(seconds);
    const tick = () => setLeft(Math.max(0, Math.ceil((end - Date.now()) / 1000)));
    const timer = window.setInterval(tick, 250);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [seconds]);
  return <div className={`timer ${left <= 10 ? 'urgent' : ''}`}>剩余 {left}s</div>;
}

export function BetControls({ state, onAct }: { state: GameState; onAct: (move: PlayerMove) => void }) {
  const legal = state.legal!;
  const [amount, setAmount] = useState(legal.minRaiseTo);
  const { canBet, canRaise, canCall, canCheck, callAmount, minRaiseTo, maxRaiseTo } = legal;
  const clamp = (n: number) => Math.max(minRaiseTo, Math.min(maxRaiseTo, n));
  const target = clamp(amount);
  // 加注到 = 当前最高注 + 跟注后底池 × 倍率
  const quick = (fraction: number) => setAmount(clamp(state.currentBet + Math.round((state.pots.total + callAmount) * fraction)));
  const seconds = state.seats.find(s => s.isYou)?.timeLeft;

  return (
    <>
      <div className="controls">
        <div className="buttons">
          {canCall && <button className="btn fold" onClick={() => onAct({ type: 'fold' })} type="button">弃牌</button>}
          {canCheck && <button className="btn check" onClick={() => onAct({ type: 'check' })} type="button">过牌</button>}
          {canCall && <button className="btn call" onClick={() => onAct({ type: 'call' })} type="button">跟注 {callAmount}</button>}
          {(canBet || canRaise) && (
            <button className="btn raise" onClick={() => onAct({ type: canBet ? 'bet' : 'raise', amount: target })} type="button">
              {canBet ? '下注' : '加注到'} {target}
            </button>
          )}
          {legal.allInAmount > 0 && (canBet || canRaise) && (
            <button className="btn allin" onClick={() => onAct({ type: 'allin' })} type="button">全下 {legal.allInAmount}</button>
          )}
        </div>
        {(canBet || canRaise) && minRaiseTo < maxRaiseTo && (
          <div className="slider">
            <span>{minRaiseTo}</span>
            <input aria-label="本街下注总额" type="range" min={minRaiseTo} max={maxRaiseTo} step={1}
              value={target} onChange={(e) => setAmount(Number(e.target.value))} />
            <span>{maxRaiseTo}</span>
            <div className="quick">
              <button className="mini" onClick={() => quick(0.5)} type="button">½ 池</button>
              <button className="mini" onClick={() => quick(1)} type="button">满池</button>
              <button className="mini" onClick={() => setAmount(maxRaiseTo)} type="button">全下</button>
            </div>
          </div>
        )}
      </div>
      {seconds != null && <TurnTimer seconds={seconds} />}
    </>
  );
}
