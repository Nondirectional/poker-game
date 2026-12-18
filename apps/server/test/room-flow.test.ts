import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ServerMsg } from '@poker/protocol';
import { applyHand, emptyStats } from '../src/opponents';

process.env.DB_PATH = ':memory:';
const { Room } = await import('../src/room');
const bot = await import('../src/bot');
const { db } = await import('../src/db');
const { loginOrRegister, userProfile } = await import('../src/auth');

let room: InstanceType<typeof Room>;
let code = 0;
beforeEach(() => {
  vi.useFakeTimers();
  room = new Room('test', 'FLOW' + code++, () => {});
});
afterEach(() => {
  room.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function seat(id: string, index: number, cb: (m: ServerMsg) => void = () => {}) {
  room.join(id, id, '🐶');
  room.attach(id, cb);
  room.sit(id, index);
}
function start() {
  seat('a', 0);
  seat('b', 1);
  room.ready('a');
  room.ready('b');
}

it('私牌只发给本人，无人跟注不亮牌，换座后不会继承上手信息', () => {
  start();
  const state = room.gameState(null);
  const idx = state.actionSeat!;
  const id = state.seats[idx]!.playerId!;
  expect(state.seats.every(s => !s.cards && !s.revealedCards)).toBe(true);
  expect(state.legal).toBeNull();
  expect(room.gameState(id).seats[idx]!.cards).toHaveLength(2);
  room.act(id, { type: 'fold' });
  const result = room.gameState(null);
  expect(result.showdown?.uncontested).toBe(true);
  expect(result.seats.every(s => !s.cards && !s.revealedCards)).toBe(true);
  room.standUp(id);
  seat('new', idx);
  expect(room.gameState('new').seats[idx]).toMatchObject({
    isYou: true, cards: null, revealedCards: null, folded: false, lastAction: null, committed: 0,
  });
});

it('重连恢复原行动截止时间，反复刷新不延长', () => {
  start();
  const state = room.gameState(null);
  const seat = state.actionSeat!;
  const id = state.seats[seat]!.playerId!;
  vi.advanceTimersByTime(10_000);
  room.detach(id);
  expect(room.gameState(id).seats[seat]!.timeLeft).toBe(5);
  vi.advanceTimersByTime(1000);
  room.attach(id, () => {});
  expect(room.gameState(id).seats[seat]!.timeLeft).toBe(49);
  vi.advanceTimersByTime(49000);
  expect(room.gameState(id).actionSeat).not.toBe(seat);
});

it('补足开局人数后自动检查准备状态，离线者保留座位但跳过发牌', () => {
  seat('a', 0);
  seat('b', 1);
  room.ready('a');
  room.detach('b');
  expect(room.inProgress).toBe(false);
  room.addBot(2, 'tag', 'normal');
  expect(room.inProgress).toBe(true);
  expect(room.gameState('b').seats[1]).toMatchObject({ cards: null, inHand: false, stack: 2000 });
  expect(room.gameState(null).seats[2]?.inHand).toBe(true);
});

it('中途入座可提前准备，结算展示完成后发下一手，牌谱只有参赛者', () => {
  start();
  seat('c', 2);
  room.ready('c');
  expect(room.gameState('c').seats[2]!.cards).toBeNull();
  const state = room.gameState(null);
  room.act(state.seats[state.actionSeat!]!.playerId!, { type: 'fold' });
  const row = db.prepare('SELECT seats_json, actions_json FROM hands WHERE room_code = ?').get(room.code)!;
  expect(JSON.parse(String(row.seats_json))).toHaveLength(2);
  expect(JSON.parse(String(row.actions_json))).toMatchObject([{ action: 'fold', street: 'preflop' }]);
  room.ready('a');
  room.ready('b');
  vi.advanceTimersByTime(5999);
  expect(room.inProgress).toBe(false);
  vi.advanceTimersByTime(1);
  expect(room.gameState('c').seats[2]!.cards).toHaveLength(2);
  expect(room.gameState(null).handNumber).toBe(2);
});

it('盲注直接全下时也推送摊牌结果且只结算一次', () => {
  const messages: ServerMsg[] = [];
  seat('a', 0, m => messages.push(m));
  seat('b', 1);
  room.setBlinds('a', 2000, 2000);
  room.onSettle = vi.fn();
  room.ready('a');
  room.ready('b');
  const last = messages.findLast(m => m.type === 'game_state');
  expect(last?.state.board).toHaveLength(5);
  expect(last?.state.seats[1]?.revealedCards).toHaveLength(2);
  expect(room.inProgress).toBe(false);
  vi.advanceTimersByTime(60_000);
  expect(room.onSettle).toHaveBeenCalledTimes(1);
});

it('按发牌时的登录状态归属盈亏，结算失败时战绩和牌谱一起回滚', () => {
  const account = loginOrRegister('flow_a', 'test-pass', 'a', '🐶').user.id;
  seat('a', 0);
  seat('b', 1);
  room.bindUser('a', account);
  room.ready('a');
  room.ready('b');
  room.bindUser('a', null);
  const state = room.gameState(null);
  const loser = state.seats[state.actionSeat!]!.playerId!;
  room.act(loser, { type: 'fold' });
  expect(userProfile(account)).toMatchObject({ hands: 1, net: loser === 'a' ? -10 : 10 });
  room.bindUser('a', account);
  vi.advanceTimersByTime(6000);
  room.ready('a');
  room.ready('b');
  const fail = vi.spyOn(console, 'error').mockImplementation(() => {});
  db.exec("CREATE TEMP TRIGGER fail_stat BEFORE UPDATE OF hands ON users BEGIN SELECT RAISE(ABORT, 'test'); END");
  try {
    room.act(loser === 'a' ? 'b' : 'a', { type: 'fold' });
  } finally {
    db.exec('DROP TRIGGER fail_stat');
  }
  expect(fail).toHaveBeenCalledTimes(1);
  expect(userProfile(account)?.hands).toBe(1);
  expect(db.prepare('SELECT COUNT(*) AS n FROM hands WHERE room_code = ?').get(room.code)?.n).toBe(1);
  expect(room.gameState(null).showdown).toBeTruthy();
});

it('机器人超时后自动行动，下一街同一座位拒绝上一轮迟到的决策', async () => {
  seat('a', 0);
  room.addBot(1, 'tag', 'normal');
  vi.spyOn(Math, 'random').mockReturnValue(0.9); // 机器人为小盲
  type Result = Awaited<ReturnType<typeof bot.decide>>;
  let finish!: (result: Result) => void;
  const pending = new Promise<Result>(resolve => { finish = resolve; });
  const decide = vi.spyOn(bot, 'decide').mockReturnValue(pending);
  room.ready('a');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(decide).toHaveBeenCalledOnce();
  expect(decide.mock.calls[0]?.[2]?.aborted).toBe(true);
  room.act('a', { type: 'check' });
  room.act('a', { type: 'check' });
  expect(room.gameState('a')).toMatchObject({ street: 'flop', actionSeat: 1 });
  finish({ decision: { source: 'rule', equity: 1, reasoning: null, move: { type: 'allin' } }, thinkMs: 60000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(room.gameState('a')).toMatchObject({ street: 'flop', actionSeat: 1, currentBet: 0 });
});

it('按手计算入池和翻前加注，全下跟注不计为再加注', () => {
  const table = new Map([['a', emptyStats()], ['b', emptyStats()]]);
  applyHand(table, [
    { playerId: 'a', street: 'preflop', bb: 20, facing: 20, streetTotal: 60, action: 'raise' },
    { playerId: 'b', street: 'preflop', bb: 20, facing: 60, streetTotal: 50, action: 'allin' },
    { playerId: 'a', street: 'preflop', bb: 20, facing: 160, streetTotal: 160, action: 'call' },
  ], ['a', 'b'].map(playerId => ({ playerId, sawFlop: true, wentToShowdown: true, won: 0, net: 0 })));
  expect(table.get('a')).toMatchObject({ hands: 1, vpip: 1, pfr: 1 });
  expect(table.get('b')).toMatchObject({ hands: 1, vpip: 1, pfr: 0, threeBet: 0 });
});
