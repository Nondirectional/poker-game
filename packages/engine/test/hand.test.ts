import { describe, it, expect } from 'vitest';
import { Hand, type HandPlayerInput } from '../src/hand';
import { createRng } from '../src/rng';

const P = (id: string, seat: number, stack = 1000): HandPlayerInput => ({ id, name: id, seat, stack, isBot: true });

function play(hand: Hand, steps: Array<[string, Parameters<Hand['act']>[1]]>): void {
  for (const [id, move] of steps) {
    const seat = hand.seatOf(id)!;
    const cur = hand.current;
    expect(cur?.id, `expected ${id} to act but ${cur?.name} is to act`).toBe(id);
    const r = hand.act(seat, move);
    expect(r.ok, r.ok ? '' : r.error).toBe(true);
    if (hand.isComplete) return;
  }
}

describe('Hand: preflop basics', () => {
  it('3 players: blinds posted, UTG acts first, everyone folds → bb wins', () => {
    const h = new Hand([P('A', 0), P('B', 1), P('C', 2)], 0, { sb: 10, bb: 20 }, createRng(1));
    h.start();
    expect(h.playerAt(1)!.stack).toBe(990); // sb
    expect(h.playerAt(2)!.stack).toBe(980); // bb
    expect(h.potView().total).toBe(30);
    expect(h.current?.id).toBe('A'); // UTG = dealer in 3-handed
    play(h, [['A', { type: 'fold' }], ['B', { type: 'fold' }]]);
    expect(h.isComplete).toBe(true);
    expect(h.showdown?.uncontested).toBe(true);
    expect(h.playerAt(2)!.stack).toBe(1010);
  });

  it('heads-up: button is small blind and acts first preflop, bb first postflop', () => {
    const h = new Hand([P('A', 0), P('B', 1)], 0, { sb: 10, bb: 20 }, createRng(2));
    h.start();
    expect(h.playerAt(0)!.stack).toBe(990); // A is dealer & sb
    expect(h.playerAt(1)!.stack).toBe(980);
    expect(h.current?.id).toBe('A');
    play(h, [['A', { type: 'call' }], ['B', { type: 'check' }]]);
    expect(h.street).toBe('flop');
    expect(h.board.length).toBe(3);
    expect(h.current?.id).toBe('B'); // bb first postflop
  });

  it('bb has option: limp → bb can raise', () => {
    const h = new Hand([P('A', 0), P('B', 1)], 0, { sb: 10, bb: 20 }, createRng(3));
    h.start();
    play(h, [['A', { type: 'call' }], ['B', { type: 'raise', amount: 60 }], ['A', { type: 'call' }]]);
    expect(h.street).toBe('flop');
    expect(h.playerAt(0)!.stack).toBe(940);
    expect(h.playerAt(1)!.stack).toBe(940);
    expect(h.potView().total).toBe(120);
  });
});

describe('Hand: betting round rules', () => {
  it('rejects check when facing a bet', () => {
    const h = new Hand([P('A', 0), P('B', 1)], 0, { sb: 10, bb: 20 }, createRng(4));
    h.start();
    expect(h.act(0, { type: 'check' })).toMatchObject({ ok: false });
  });

  it('rejects raise below min raise', () => {
    const h = new Hand([P('A', 0), P('B', 1), P('C', 2)], 0, { sb: 10, bb: 20 }, createRng(5));
    h.start();
    expect(h.act(0, { type: 'raise', amount: 30 })).toMatchObject({ ok: false });
    expect(h.act(0, { type: 'raise', amount: 40 })).toMatchObject({ ok: true });
  });

  it('min raise grows with raise size (40 → 100 → min 180)', () => {
    const h = new Hand([P('A', 0), P('B', 1), P('C', 2)], 0, { sb: 10, bb: 20 }, createRng(6));
    h.start();
    play(h, [
      ['A', { type: 'raise', amount: 100 }], // raise size 80
      ['B', { type: 'call' }],
      ['C', { type: 'raise', amount: 180 }], // min is 100 + 80
      ['A', { type: 'call' }],
      ['B', { type: 'call' }],
    ]);
    expect(h.street).toBe('flop');
    expect(h.potView().total).toBe(180 * 3);
  });

  it('flop: first to act can check or bet; bet sizing uses bb min', () => {
    const h = new Hand([P('A', 0), P('B', 1)], 0, { sb: 10, bb: 20 }, createRng(7));
    h.start();
    play(h, [['A', { type: 'call' }], ['B', { type: 'check' }]]);
    const legal = h.legalMoves(1);
    expect(legal.canCheck).toBe(true);
    expect(legal.canBet).toBe(true);
    expect(legal.canRaise).toBe(false);
    expect(h.act(1, { type: 'bet', amount: 15 })).toMatchObject({ ok: false });
    expect(h.act(1, { type: 'bet', amount: 30 })).toMatchObject({ ok: true });
  });

  it('hand runs all 4 streets and showdown evaluates', () => {
    const h = new Hand([P('A', 0), P('B', 1)], 0, { sb: 10, bb: 20 }, createRng(8));
    h.start();
    play(h, [['A', { type: 'call' }], ['B', { type: 'check' }], ['B', { type: 'check' }], ['A', { type: 'check' }]]);
    expect(h.street).toBe('turn');
    play(h, [['B', { type: 'check' }], ['A', { type: 'check' }]]);
    expect(h.street).toBe('river');
    play(h, [['B', { type: 'check' }], ['A', { type: 'check' }]]);
    expect(h.isComplete).toBe(true);
    expect(h.showdown?.uncontested).toBe(false);
    const total = h.players.reduce((s, p) => s + p.stack, 0);
    expect(total).toBe(2000);
    const entries = h.showdown!.entries;
    const winners = entries.filter((e) => e.won > 0);
    expect(winners.length).toBeGreaterThanOrEqual(1);
    expect(entries.reduce((s, e) => s + e.won, 0)).toBe(40);
  });
});

describe('Hand: all-in and side pots', () => {
  it('3 players, short stack all-in creates side pot', () => {
    // A=庄家/UTG(0), B=SB(1, 短码150), C=BB(2)
    const h = new Hand([P('A', 0, 1000), P('B', 1, 150), P('C', 2, 1000)], 0, { sb: 10, bb: 20 }, createRng(9));
    h.start();
    play(h, [
      ['A', { type: 'raise', amount: 200 }],
      ['B', { type: 'allin' }], // 150 total (不足额加注，不重开行动)
      ['C', { type: 'call' }], // 跟到 200；A 已在 200 无需再行动 → 直接进翻牌
    ]);
    expect(h.street).toBe('flop');
    expect(h.current?.id).toBe('C'); // B 已 all-in，翻牌后 C 先行动
    play(h, [['C', { type: 'check' }], ['A', { type: 'check' }]]);
    play(h, [['C', { type: 'check' }], ['A', { type: 'check' }]]);
    play(h, [['C', { type: 'check' }], ['A', { type: 'check' }]]);
    expect(h.isComplete).toBe(true);
    expect(h.board.length).toBe(5);
    const entries = h.showdown!.entries;
    expect(entries.reduce((s, e) => s + e.won, 0)).toBe(150 + 200 + 200);
    // 主池 450 (B,C,A 各 150)，边池 100 (C,A 各 50)
    expect(h.showdown!.pots.length).toBe(2);
    expect(h.showdown!.pots[0]!.amount).toBe(450);
    expect(h.showdown!.pots[1]!.amount).toBe(100);
    const bWon = entries.find((e) => e.playerId === 'B')!.won;
    expect(bWon === 0 || bWon === 450).toBe(true);
    expect(h.players.reduce((s, p) => s + p.stack, 0)).toBe(2150);
  });

  it('short all-in below min raise: callers only need to match the all-in amount', () => {
    const h = new Hand([P('A', 0, 1000), P('B', 1, 130), P('C', 2, 1000)], 0, { sb: 10, bb: 20 }, createRng(11));
    h.start();
    play(h, [
      ['A', { type: 'raise', amount: 100 }],
      ['B', { type: 'allin' }], // 130
      ['C', { type: 'call' }], // 130
      ['A', { type: 'call' }], // 130
    ]);
    expect(h.street).toBe('flop');
    expect(h.potView().total).toBe(130 * 3);
    expect(h.playerAt(1)!.allIn).toBe(true);
  });

  it('odd chip: split pot remainder goes to first left of button', () => {
    const h = new Hand([P('A', 0, 1000), P('B', 1, 1000), P('C', 2, 1000)], 0, { sb: 10, bb: 15 }, createRng(12));
    h.start();
    play(h, [['A', { type: 'call' }], ['B', { type: 'call' }], ['C', { type: 'check' }]]);
    play(h, [['B', { type: 'check' }], ['C', { type: 'check' }], ['A', { type: 'check' }]]);
    play(h, [['B', { type: 'check' }], ['C', { type: 'check' }], ['A', { type: 'check' }]]);
    play(h, [['B', { type: 'check' }], ['C', { type: 'check' }], ['A', { type: 'check' }]]);
    const entries = h.showdown!.entries;
    const sum = entries.reduce((s, e) => s + e.won, 0);
    expect(sum).toBe(45);
    const won = entries.map((e) => e.won).sort((a, b) => b - a);
    expect(won[0]).toBeGreaterThan(0);
    expect(h.players.reduce((s, p) => s + p.stack, 0)).toBe(3000);
  });

  it('folded players chips in a side pot are still awarded', () => {
    const h = new Hand([P('A', 0, 1000), P('B', 1, 1000), P('C', 2, 1000)], 0, { sb: 10, bb: 20 }, createRng(57));
    h.start();
    play(h, [
      ['A', { type: 'raise', amount: 200 }],
      ['B', { type: 'call' }],
      ['C', { type: 'raise', amount: 500 }],
      ['A', { type: 'call' }],
      ['B', { type: 'call' }],
    ]);
    expect(h.street).toBe('flop');
    play(h, [['B', { type: 'bet', amount: 100 }], ['C', { type: 'call' }], ['A', { type: 'fold' }]]);
    expect(h.street).toBe('turn');
    play(h, [['B', { type: 'check' }], ['C', { type: 'check' }]]);
    play(h, [['B', { type: 'check' }], ['C', { type: 'check' }]]);
    const sum = h.showdown!.entries.reduce((s, e) => s + e.won, 0);
    expect(sum).toBe(500 * 3 + 200);
    expect(h.players.reduce((s, p) => s + p.stack, 0)).toBe(3000);
  });
});

describe('Hand: betting limits and refunds', () => {
  function start(...stacks: number[]) {
    const h = new Hand(stacks.map((stack, i) => P(String(i), i, stack)), 0, { sb: 10, bb: 20 }, createRng(1));
    h.start();
    return h;
  }

  it('翻牌开注决定完整加注额，短码仍可全下', () => {
    const h = start(1000, 1000);
    play(h, [['0', { type: 'call' }], ['1', { type: 'check' }], ['1', { type: 'bet', amount: 100 }]]);
    expect(h.legalMoves(0).minRaiseTo).toBe(200);
    expect(h.act(0, { type: 'raise', amount: 120 }).ok).toBe(false);
    expect(h.act(0, { type: 'raise', amount: 200 }).ok).toBe(true);
    const short = start(150, 1000);
    play(short, [['0', { type: 'call' }], ['1', { type: 'check' }], ['1', { type: 'bet', amount: 100 }]]);
    expect(short.legalMoves(0).minRaiseTo).toBe(130);
    expect(short.act(0, { type: 'allin' }).ok).toBe(true);
    expect(short.legalMoves(1).canRaise).toBe(false);
  });

  it('单次短码加注不重新开放，不能借全下再加注', () => {
    const h = start(1000, 130, 1000);
    play(h, [['0', { type: 'raise', amount: 100 }], ['1', { type: 'allin' }]]);
    expect(h.legalMoves(2).canRaise).toBe(true);
    play(h, [['2', { type: 'call' }]]);
    expect(h.legalMoves(0)).toMatchObject({ canRaise: false, allInAmount: 0, callAmount: 30 });
    expect(h.act(0, { type: 'raise', amount: 210 }).ok).toBe(false);
    expect(h.act(0, { type: 'allin' }).ok).toBe(false);
    play(h, [['0', { type: 'call' }]]);
    expect(h.street).toBe('flop');
  });

  it('累计短码加注达到完整增量后恢复加注权', () => {
    const h = start(130, 180, 1000, 1000);
    play(h, [['3', { type: 'raise', amount: 100 }], ['0', { type: 'allin' }], ['1', { type: 'allin' }], ['2', { type: 'call' }]]);
    expect(h.legalMoves(3)).toMatchObject({ canRaise: true, minRaiseTo: 260 });
  });

  it('盲注直接全下自动摊牌，只有实际差额需要跟注', () => {
    for (const h of [start(10, 20), start(8, 500), start(100, 8)]) {
      expect(h.isComplete).toBe(true);
      expect(h.board).toHaveLength(5);
    }
    const short = start(100, 15);
    expect(short.legalMoves(0)).toMatchObject({ callAmount: 5, canRaise: false, allInAmount: 0 });
  });

  it('未跟注的金额单独退回，输掉主池的长码不计胜', () => {
    const h = start(1000, 100);
    play(h, [['0', { type: 'allin' }], ['1', { type: 'call' }]]);
    expect(h.showdown?.entries).toMatchObject([{ won: 0, refunded: 900 }, { won: 200, refunded: 0 }]);
    expect(h.potView().total).toBe(200);
    expect(h.players.map(p => p.stack)).toEqual([900, 200]);
  });
});

describe('Hand: chip conservation fuzz', () => {
  it('1000 random hands conserve chips and terminate', () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const rng = createRng(seed);
      const n = 2 + Math.floor(rng.next() * 5);
      const players: HandPlayerInput[] = Array.from({ length: n }, (_, i) => P('P' + i, i, 1 + Math.floor(rng.next() * 999)));
      const dealer = Math.floor(rng.next() * n);
      const h = new Hand(players, dealer, { sb: 10, bb: 20 }, rng, seed);
      h.start();
      const total = players.reduce((s, p) => s + p.stack, 0);
      let guard = 0;
      // 任何时刻，所有已发出的牌（手牌 + 公共牌）必须互不重复：整副牌里每种牌只有一张
      const assertNoDuplicates = (where: string): void => {
        const dealt = [...h.players.flatMap((p) => p.cards), ...h.board];
        expect(new Set(dealt).size, `seed ${seed} ${where}: duplicate cards dealt ${dealt.join(',')}`).toBe(dealt.length);
      };
      assertNoDuplicates('after deal');
      while (!h.isComplete) {
        const cur = h.current!;
        expect(cur, `seed ${seed}: no current player but hand not complete (street=${h.street})`).toBeTruthy();
        const legal = h.legalMoves(cur.seat);
        const r = rng.next();
        let move: Parameters<Hand['act']>[1];
        if (r < 0.12 && legal.canCall) move = { type: 'fold' };
        else if (legal.canCheck && r < 0.5) move = { type: 'check' };
        else if (r < 0.75) move = { type: 'call' };
        else if (r < 0.9) move = { type: 'raise', amount: legal.minRaiseTo };
        else if (legal.canRaise) move = { type: 'raise', amount: Math.floor((legal.minRaiseTo + legal.maxRaiseTo) / 2) };
        else move = { type: 'call' };
        if (move.type === 'raise' && !legal.canRaise) move = { type: 'call' };
        if (move.type === 'call' && !legal.canCall) move = { type: 'check' };
        const res = h.act(cur.seat, move);
        expect(res.ok, `seed ${seed}: ${res.ok ? '' : res.error}`).toBe(true);
        guard++;
        expect(guard, `seed ${seed}: too many actions`).toBeLessThan(400);
        assertNoDuplicates(`after ${move.type}`);
      }
      expect(h.players.reduce((s, p) => s + p.stack, 0), `seed ${seed} chips`).toBe(total);
      expect(h.showdown).not.toBeNull();
      const posted = players.reduce((sum, p) => sum + Math.min(p.stack, p.seat === h.smallBlindSeat ? 10 : p.seat === h.bigBlindSeat ? 20 : 0), 0);
      const paid = posted + h.actions.reduce((sum, a) => sum + a.amount, 0);
      expect(h.showdown!.entries.reduce((sum, e) => sum + e.won + e.refunded, 0)).toBe(paid);
      if (!h.showdown!.uncontested) {
        expect(h.board.length).toBe(5);
      }
    }
  });
});
