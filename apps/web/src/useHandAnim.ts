import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { GameState } from '@poker/protocol';

/** 一帧比较得出的"刚发生了什么"。id 自增以便同类型事件连续发生时也能触发 effect。 */
export interface HandEvents {
  id: number;
  /** 新的一手开始（handNumber 变化） */
  newHand: boolean;
  /** 本帧新增的公共牌，需要翻入 */
  newBoard: string[];
  /** 本帧有下注/加注（streetBet 增大）的座位 index */
  betSeats: number[];
  /** 街道切换 / 一手结束：上一街的下注收进底池，需要筹码飞入 */
  collectBets: { seat: number; amount: number }[];
  /** 本帧弃牌的座位 */
  foldSeats: number[];
  /** 刚进入摊牌 */
  showdown: boolean;
  /** 摊牌赢家：seat → 赢额（底池飞向赢家） */
  winners: { seat: number; amount: number }[];
}

const NO_EVENTS: HandEvents = { id: 0, newHand: false, newBoard: [], betSeats: [], collectBets: [], foldSeats: [], showdown: false, winners: [] };

interface SeatSnap {
  streetBet: number;
  folded: boolean;
}

interface Snap {
  handNumber: number;
  street: string;
  board: string[];
  seats: Map<number, SeatSnap>;
  showdown: boolean;
}

function snap(state: GameState): Snap {
  const seats = new Map<number, SeatSnap>();
  for (const s of state.seats) seats.set(s.index, { streetBet: s.streetBet, folded: s.folded });
  return { handNumber: state.handNumber, street: state.street, board: [...state.board], seats, showdown: !!state.showdown };
}

function diff(prev: Snap | null, next: GameState): Omit<HandEvents, 'id'> {
  const ev: Omit<HandEvents, 'id'> = { newHand: false, newBoard: [], betSeats: [], collectBets: [], foldSeats: [], showdown: false, winners: [] };
  if (!prev) return ev;

  // 新一手：只触发发牌动画，其余事件由后续帧驱动
  if (next.handNumber !== prev.handNumber) {
    ev.newHand = next.handNumber > 0;
    return ev;
  }
  if (next.handNumber === 0) return ev;

  if (next.board.length > prev.board.length) ev.newBoard = next.board.slice(prev.board.length);

  const streetChanged = next.street !== prev.street;
  for (const s of next.seats) {
    const p = prev.seats.get(s.index);
    if (!p) continue;
    if (streetChanged) {
      if (p.streetBet > 0) ev.collectBets.push({ seat: s.index, amount: p.streetBet });
    } else if (s.streetBet > p.streetBet) {
      ev.betSeats.push(s.index);
    }
    if (s.folded && !p.folded) ev.foldSeats.push(s.index);
  }

  if (next.showdown && !prev.showdown) {
    ev.showdown = true;
    for (const s of next.seats) {
      if (s.wonAmount) ev.winners.push({ seat: s.index, amount: s.wonAmount });
      if (s.streetBet > 0) ev.collectBets.push({ seat: s.index, amount: s.streetBet });
    }
  }
  return ev;
}

/**
 * 比较相邻两次 GameState，得到"本帧动画事件"。
 * useLayoutEffect 在绘制前比较并 setEvents，使依赖事件的副作用能在同一帧拿到新 DOM 坐标。
 */
export function useHandEvents(state: GameState | null): HandEvents {
  const prevRef = useRef<Snap | null>(null);
  const [events, setEvents] = useState<HandEvents>(NO_EVENTS);

  useLayoutEffect(() => {
    if (!state) {
      prevRef.current = null;
      return;
    }
    const ev = diff(prevRef.current, state);
    prevRef.current = snap(state);
    const hasAny = ev.newHand || ev.newBoard.length > 0 || ev.betSeats.length > 0 || ev.collectBets.length > 0 || ev.foldSeats.length > 0 || ev.showdown;
    if (hasAny) setEvents((old) => ({ ...ev, id: old.id + 1 }));
  }, [state]);

  return events;
}

/* ---------- FLIP：在两个 DOM 元素之间飞若干枚筹码 ---------- */

export interface Point {
  x: number;
  y: number;
}

/**
 * 在容器内从 from 飞向 to 若干枚筹码。
 * from/to 可以是 DOM 元素，或相对容器的坐标（用于元素已卸载的情况，例如街切换后已消失的"下注"胶囊）。
 */
export function flyChips(container: Element, to: Element | Point | null, from: Element | Point | null | undefined, count = 3, delayStep = 45, spread = 10): void {
  if (!from || !to) return;
  const cb = container.getBoundingClientRect();
  const centerOf = (t: Element | Point): Point => {
    if ('getBoundingClientRect' in t) {
      const b = t.getBoundingClientRect();
      return { x: b.left + b.width / 2 - cb.left, y: b.top + b.height / 2 - cb.top };
    }
    return t;
  };
  const { x: fx, y: fy } = centerOf(from);
  const { x: tx, y: ty } = centerOf(to);
  for (let i = 0; i < count; i++) {
    const chip = document.createElement('div');
    chip.className = 'chip-fly';
    const j = (i - (count - 1) / 2) * spread;
    chip.style.setProperty('--from-x', `${fx + j}px`);
    chip.style.setProperty('--from-y', `${fy + j * 0.3}px`);
    chip.style.setProperty('--to-x', `${tx + j * 0.4}px`);
    chip.style.setProperty('--to-y', `${ty}px`);
    chip.style.animationDelay = `${i * delayStep}ms`;
    chip.dataset.born = String(performance.now());
    container.appendChild(chip);
    window.setTimeout(() => chip.remove(), 950 + i * delayStep);
  }
}

/** 数字滚动：target 变化时从"当前显示值"平滑过渡到新值（被打断时从真实位置续上） */
export function useCountUp(target: number, duration = 650): number {
  const [value, setValue] = useState(target);
  const shownRef = useRef(target);
  const rafRef = useRef(0);

  useEffect(() => {
    const from = shownRef.current;
    if (from === target) return;
    const t0 = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const v = Math.round(from + (target - from) * eased);
      shownRef.current = v;
      setValue(v);
      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        shownRef.current = target;
      }
    };
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [target, duration]);

  return value;
}
