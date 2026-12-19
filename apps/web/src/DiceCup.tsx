import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { MAX_DICE, motionVector, newDie, resizeDice, rollDice, shakeDetector, type Die } from './dice';
import cup from './cup.svg';
import './dice.css';

const PIPS = [[], [4], [2, 6], [2, 4, 6], [0, 2, 6, 8], [0, 2, 4, 6, 8], [0, 2, 3, 5, 6, 8]];
const ROWS = [[], [1], [2], [2, 1], [2, 2], [3, 2], [3, 3], [2, 3, 2], [3, 2, 3], [3, 3, 3]];
type Phase = 'closed' | 'open' | 'closing' | 'shaking';
type Motion = 'off' | 'requesting' | 'on' | 'denied' | 'unavailable';

function DieFace({ die, index, onToggle }: { die: Die; index: number; onToggle: () => void }) {
  return (
    <button type="button" className="die-face" data-value={die.value} onClick={onToggle}
      aria-label={`第 ${index + 1} 颗，${die.value} 点`} aria-pressed={die.locked}>
      {PIPS[die.value]!.map(p => (
        <i key={p} style={{ gridRow: Math.floor(p / 3) + 1, gridColumn: p % 3 + 1 }} />
      ))}
      {die.locked && (
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M6 9V6a4 4 0 0 1 8 0v3" stroke="currentColor" strokeWidth="2.3" fill="none" />
          <rect x="3" y="8" width="14" height="10" rx="2" fill="currentColor" />
        </svg>
      )}
    </button>
  );
}

export default function DiceCup({ onBack }: { onBack: () => void }) {
  const [dice, setDice] = useState(() => Array.from({ length: 5 }, newDie));
  const [phase, setPhase] = useState<Phase>('closed');
  const [motion, setMotion] = useState<Motion>('off');
  const [lift, setLift] = useState<number | null>(null);
  const drag = useRef<{ pointer: number; startY: number; distance: number } | null>(null);
  const moved = useRef(false);
  const locked = dice.filter(d => d.locked).length;
  const allLocked = locked === dice.length;
  const open = phase === 'open';
  const busy = phase === 'closing' || phase === 'shaking';
  const moving = busy || lift !== null;

  useEffect(() => {
    if (phase === 'closing') {
      const timer = window.setTimeout(() => setPhase('shaking'), 290);
      return () => window.clearTimeout(timer);
    }
    if (phase === 'shaking') {
      navigator.vibrate?.([28, 55, 22, 65, 30, 78, 18]);
      const timer = window.setTimeout(() => {
        setDice(rollDice);
        setPhase('closed');
      }, 680);
      return () => window.clearTimeout(timer);
    }
  }, [phase]);

  async function toggleMotion() {
    if (motion === 'on') return setMotion('off');
    if (!window.isSecureContext || !window.DeviceMotionEvent) return setMotion('unavailable');
    const api = DeviceMotionEvent as typeof DeviceMotionEvent & { requestPermission?: () => Promise<string> };
    try {
      setMotion('requesting');
      if (api.requestPermission && await api.requestPermission() !== 'granted') return setMotion('denied');
      setMotion('on');
    } catch {
      setMotion('denied');
    }
  }

  useEffect(() => {
    if (motion === 'denied' || motion === 'unavailable') {
      const timer = window.setTimeout(() => setMotion('off'), 4000);
      return () => window.clearTimeout(timer);
    }
    if (motion !== 'on') return;
    const detect = shakeDetector();
    const timeout = window.setTimeout(() => setMotion('unavailable'), 3500);
    function listen(event: DeviceMotionEvent) {
      const data = motionVector(event);
      if (!data) return;
      window.clearTimeout(timeout);
      if (!detect(data, performance.now()) || document.hidden || drag.current || allLocked) return;
      setPhase(current => current === 'closed' ? 'shaking' : current);
    }
    window.addEventListener('devicemotion', listen);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('devicemotion', listen);
    };
  }, [motion, allLocked]);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (busy || !event.isPrimary || event.button !== 0) return;
    moved.current = false;
    // 点按由骰子处理，真正开始滑动后再由整个舞台接管指针。
    (event.target as Element).setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, startY: event.clientY, distance: event.currentTarget.clientHeight * .43 };
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    const delta = d.startY - event.clientY;
    if (Math.abs(delta) < 7 && !moved.current) return;
    if (!moved.current) event.currentTarget.setPointerCapture(event.pointerId);
    moved.current = true;
    setLift(Math.min(1, Math.max(0, (open ? 1 : 0) + delta / d.distance)));
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    const delta = d.startY - event.clientY;
    if (event.type === 'pointerup' && Math.abs(delta) > Math.min(40, d.distance * .25)) {
      setPhase(delta > 0 ? 'open' : 'closed');
    }
    setLift(null);
    drag.current = null;
  }

  const rows = ROWS[dice.length]!;
  const progress = lift ?? (open ? 1 : 0);
  const hint = busy ? '摇动中…' : open ? '点骰子锁定或解锁 · 下滑盖盅'
    : motion === 'on' && !allLocked ? '晃动手机摇骰 · 上滑开盅' : '上滑开盅，查看点数';
  return (
    <main className="dice-room">
      <header>
        <button type="button" onClick={onBack}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>
          大厅
        </button>
        <h1>骰盅</h1>
        <button type="button" aria-pressed={motion === 'on'} disabled={motion === 'requesting'} onClick={toggleMotion}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="7" y="4" width="10" height="16" rx="2" />
            <path d="M11 17h2M3 8q-2 4 0 8m18-8q2 4 0 8" />
          </svg>
          体感{motion === 'on' ? '开' : '关'}
        </button>
      </header>
      <div className="dice-picker">
        <button type="button" aria-label="减少骰子" disabled={moving || dice.length === 1 || allLocked}
          onClick={() => setDice(resizeDice(dice, -1))}>−</button>
        <span aria-live="polite"><b>{dice.length}</b> 颗</span>
        <button type="button" aria-label="增加骰子" disabled={moving || dice.length === MAX_DICE}
          onClick={() => setDice(resizeDice(dice, 1))}>＋</button>
      </div>
      <div className="dice-stage" aria-label="上滑开盅，下滑盖盅"
        onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}
        onLostPointerCapture={e => { if (e.target === e.currentTarget) endDrag(e); }}
        onClickCapture={e => { if (moved.current && e.detail) e.stopPropagation(); }}>
        <div className="dice-scene" data-phase={phase} data-dragging={lift !== null}
          style={{ '--lift': progress } as CSSProperties}>
          <div className="dice-tray" />
          {progress > .15 && (
            <div className="dice-set" data-rows={rows.length} aria-hidden={!open}>
              {rows.map((count, row) => {
                const offset = rows.slice(0, row).reduce((sum, n) => sum + n, 0);
                return (
                  <div className="dice-row" key={row}>
                    {dice.slice(offset, offset + count).map((die, i) => (
                      <DieFace key={offset + i} die={die} index={offset + i} onToggle={() => {
                        if (open) setDice(dice.map(d => d === die ? { ...d, locked: !d.locked } : d));
                      }} />
                    ))}
                  </div>
                );
              })}
            </div>
          )}
          <div className="dice-cup"><img src={cup} alt="" draggable={false} /></div>
        </div>
      </div>
      <footer>
        <div className="dice-info">
          {locked > 0 && (
            <button type="button" disabled={moving}
              onClick={() => setDice(dice.map(d => ({ ...d, locked: false })))}>
              已锁 {locked} 颗 · 全部解锁
            </button>
          )}
          {motion === 'denied' || motion === 'unavailable' ? (
            <div className="dice-note" role="status">
              {motion === 'denied' ? '未获体感权限' : !window.isSecureContext ? '体感需要 HTTPS' : '未检测到运动传感器'}，请点按钮摇骰
            </div>
          ) : <div role="status">{hint}</div>}
        </div>
        <div className="dice-actions">
          <button type="button" disabled={moving} onClick={() => setPhase(open ? 'closed' : 'open')}>
            <svg viewBox="0 0 24 24" aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : '' }}>
              <path d="m6 13 6-6 6 6M6 19l6-6 6 6" />
            </svg>
            {open ? '盖盅' : '开盅'}
          </button>
          <button type="button" disabled={moving || allLocked} onClick={() => setPhase(open ? 'closing' : 'shaking')}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <g transform="rotate(-16 12 12)">
                <rect x="5" y="5" width="14" height="14" rx="3" />
                <path d="M9 9h.1m2.9 3h.1m2.9 3h.1" strokeWidth="3" />
                <path d="M2 9v6m20-6v6" />
              </g>
            </svg>
            {allLocked ? '已全锁' : '摇一摇'}
          </button>
        </div>
      </footer>
    </main>
  );
}
