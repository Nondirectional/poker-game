import { FULL_DECK } from './cards';
import { evalBest } from './handrank';
const STREETS = ['preflop', 'flop', 'turn', 'river'];
/**
 * 单手牌的状态机。纯逻辑，无 IO；由服务端驱动：
 *   const hand = new Hand(players, dealerSeat, blinds, rng)
 *   hand.start() → 发牌 + 盲注
 *   while (!hand.isComplete) hand.act(seat, move)
 */
export class Hand {
    players;
    dealerSeat;
    blinds;
    rng;
    handNumber;
    street = 'preflop';
    board = [];
    currentBet = 0;
    minRaise;
    actionSeat = null;
    pots = [];
    events = [];
    showdown = null;
    complete = false;
    actions = [];
    /** 本街已经行动过且有资格行动的玩家集合（用于判断是否结束） */
    actedThisStreet = new Set();
    deck = [];
    lastAggressorSeat = null;
    lastFullRaiseSeat = null;
    bbSeat = null;
    sbSeat = null;
    constructor(players, dealerSeat, blinds, rng, handNumber = 1) {
        if (players.length < 2)
            throw new Error('need at least 2 players');
        this.players = players.map((p) => ({
            ...p,
            cards: ['', ''],
            committed: 0,
            streetBet: 0,
            folded: false,
            allIn: false,
            acted: false,
            inHand: true,
            lastAction: null,
        }));
        this.dealerSeat = dealerSeat;
        this.blinds = { sb: Math.round(blinds.sb), bb: Math.round(blinds.bb) };
        this.minRaise = this.blinds.bb;
        this.rng = rng;
        this.handNumber = handNumber;
    }
    // ---- 查询 ----
    get active() {
        return this.players.filter((p) => p.inHand && !p.folded);
    }
    get canAct() {
        return this.players.filter((p) => p.inHand && !p.folded && !p.allIn);
    }
    get isComplete() {
        return this.complete;
    }
    seatOf(id) {
        const p = this.players.find((x) => x.id === id);
        return p ? p.seat : null;
    }
    playerAt(seat) {
        return this.players.find((p) => p.seat === seat);
    }
    /** 当前需要行动的玩家 */
    get current() {
        if (this.actionSeat === null)
            return null;
        return this.playerAt(this.actionSeat) ?? null;
    }
    /** 某玩家跟注所需金额（0 表示可 check） */
    toCall(seat) {
        const p = this.playerAt(seat);
        if (!p)
            return 0;
        return Math.max(0, this.currentBet - p.streetBet);
    }
    /** 某玩家最小加注到的本街总额 */
    minRaiseTo(seat) {
        const p = this.playerAt(seat);
        if (!p)
            return 0;
        const maxTotal = p.streetBet + p.stack;
        return Math.min(this.currentBet + this.minRaise, maxTotal);
    }
    /** 合法动作列表（用于 UI 按钮启用/禁用） */
    legalMoves(seat) {
        const p = this.playerAt(seat);
        if (!p || this.actionSeat !== seat || this.complete) {
            return { canCheck: false, canCall: false, callAmount: 0, canBet: false, canRaise: false, minRaiseTo: 0, maxRaiseTo: 0, allInAmount: 0 };
        }
        const call = this.toCall(seat);
        const maxTotal = p.streetBet + p.stack;
        const minTo = Math.min(this.currentBet + this.minRaise, maxTotal);
        return {
            canCheck: call === 0,
            canCall: call > 0,
            callAmount: Math.min(call, p.stack),
            canBet: this.currentBet === 0 && p.stack > 0,
            canRaise: this.currentBet > 0 && maxTotal > this.currentBet,
            minRaiseTo: minTo,
            maxRaiseTo: maxTotal,
            allInAmount: maxTotal,
        };
    }
    // ---- 流程 ----
    start() {
        this.deck = this.rng.shuffle(FULL_DECK);
        // 盲注位：heads-up 时按钮是小盲
        // 用座位列表中的“下一个有筹码的玩家”
        const order = this.seatingOrder();
        const di = order.indexOf(this.dealerSeat);
        const sbIdx = order[(di + 1) % order.length];
        const bbIdx = order[(di + 2) % order.length];
        const headsUp = this.players.length === 2;
        this.sbSeat = headsUp ? this.dealerSeat : sbIdx;
        this.bbSeat = headsUp ? sbIdx : bbIdx;
        // 发牌
        let k = 0;
        for (const p of this.players) {
            p.cards = [this.deck[k++], this.deck[k++]];
        }
        // 盲注
        this.postBlind(this.sbSeat, this.blinds.sb, 'sb');
        this.postBlind(this.bbSeat, this.blinds.bb, 'bb');
        this.currentBet = this.blinds.bb;
        this.minRaise = this.blinds.bb;
        this.collectPot();
        this.events.push({ type: 'street', message: `第 ${this.handNumber} 手开始，盲注 ${this.blinds.sb}/${this.blinds.bb}` });
        // preflop 行动从大盲下家开始
        this.actionSeat = this.nextToActPreflop();
        this.actedThisStreet.clear();
    }
    seatingOrder() {
        // 所有玩家（含短码）按座位顺序，从庄家开始
        const seats = this.players.map((p) => p.seat).sort((a, b) => a - b);
        return seats;
    }
    postBlind(seat, amount, kind) {
        const p = this.playerAt(seat);
        const pay = Math.min(amount, p.stack);
        p.stack -= pay;
        p.committed += pay;
        p.streetBet = pay;
        if (p.stack === 0)
            p.allIn = true;
        void kind;
    }
    nextToActPreflop() {
        // 从大盲下家开始，找第一个可以行动的玩家
        const start = this.afterSeat(this.bbSeat);
        let s = start;
        for (let i = 0; i < this.players.length; i++) {
            const p = this.playerAt(s);
            if (p.inHand && !p.folded && !p.allIn)
                return s;
            s = this.afterSeat(s);
        }
        return null;
    }
    afterSeat(seat) {
        const seats = this.seatingOrder();
        const i = seats.indexOf(seat);
        return seats[(i + 1) % seats.length];
    }
    /** 执行动作。seat 必须是当前行动位。 */
    act(seat, move) {
        if (this.complete)
            return { ok: false, error: '手牌已结束' };
        if (this.actionSeat !== seat)
            return { ok: false, error: '还没轮到你' };
        const p = this.playerAt(seat);
        if (!p.inHand || p.folded)
            return { ok: false, error: '你已弃牌' };
        const legal = this.legalMoves(seat);
        const call = this.toCall(seat);
        const maxTotal = p.streetBet + p.stack;
        let actionType;
        let pay = 0;
        // 本街下注总额；bet/raise 时会被覆盖为目标值
        let newStreetBet = p.streetBet;
        switch (move.type) {
            case 'fold':
                actionType = 'fold';
                p.folded = true;
                break;
            case 'check':
                if (!legal.canCheck)
                    return { ok: false, error: '当前无法过牌，需跟注' };
                actionType = 'check';
                break;
            case 'call':
                if (call === 0)
                    return { ok: false, error: '无需跟注，可过牌' };
                pay = Math.min(call, p.stack);
                actionType = pay === p.stack ? 'allin' : 'call';
                break;
            case 'bet': {
                if (this.currentBet !== 0)
                    return { ok: false, error: '当前已有下注，需加注' };
                const total = Math.round(move.amount);
                if (total < Math.min(this.minRaise, maxTotal))
                    return { ok: false, error: `下注至少 ${this.minRaise}` };
                if (total > maxTotal)
                    return { ok: false, error: '筹码不足' };
                pay = total - p.streetBet;
                actionType = total === maxTotal ? 'allin' : 'bet';
                newStreetBet = total;
                break;
            }
            case 'raise': {
                if (this.currentBet === 0)
                    return { ok: false, error: '当前无下注，请选择下注' };
                const total = Math.round(move.amount);
                if (total <= this.currentBet)
                    return { ok: false, error: '加注额必须高于当前注' };
                if (total < legal.minRaiseTo && total < maxTotal)
                    return { ok: false, error: `加注至少到 ${legal.minRaiseTo}` };
                if (total > maxTotal)
                    return { ok: false, error: '筹码不足' };
                pay = total - p.streetBet;
                actionType = total === maxTotal ? 'allin' : 'raise';
                // 完整加注才更新 minRaise；不足额 all-in 不重新开放行动
                const raiseSize = total - this.currentBet;
                if (raiseSize >= this.minRaise) {
                    this.minRaise = raiseSize;
                    this.lastFullRaiseSeat = seat;
                    this.lastAggressorSeat = seat;
                }
                newStreetBet = total;
                break;
            }
            case 'allin': {
                if (p.stack <= 0)
                    return { ok: false, error: '没有筹码' };
                pay = p.stack;
                newStreetBet = p.streetBet + pay;
                if (newStreetBet > this.currentBet) {
                    const raiseSize = newStreetBet - this.currentBet;
                    if (this.currentBet === 0) {
                        actionType = 'allin';
                    }
                    else if (raiseSize >= this.minRaise) {
                        this.minRaise = raiseSize;
                        this.lastFullRaiseSeat = seat;
                        this.lastAggressorSeat = seat;
                    }
                    actionType = 'allin';
                }
                else {
                    actionType = 'allin';
                }
                break;
            }
        }
        // 统一：最终本街总额 = 原街注 + 实付（bet/raise 的 newStreetBet 与之相等）
        newStreetBet = p.streetBet + pay;
        p.stack -= pay;
        p.committed += pay;
        p.streetBet = newStreetBet;
        if (p.stack === 0)
            p.allIn = true;
        if (newStreetBet > this.currentBet)
            this.currentBet = newStreetBet;
        p.acted = true;
        this.actedThisStreet.add(seat);
        const action = { playerId: p.id, action: actionType, amount: pay, streetTotal: p.streetBet };
        p.lastAction = action;
        this.actions.push(action);
        this.events.push({ type: 'action', message: this.describeAction(p, action, call) });
        this.collectPot();
        this.advance();
        return { ok: true };
    }
    describeAction(p, a, toCall) {
        switch (a.action) {
            case 'fold':
                return `${p.name} 弃牌`;
            case 'check':
                return `${p.name} 过牌`;
            case 'call':
                return `${p.name} 跟注 ${a.amount}`;
            case 'bet':
                return `${p.name} 下注 ${a.amount}`;
            case 'raise':
                return `${p.name} 加注到 ${a.streetTotal}`;
            case 'allin':
                return `${p.name} 全下 ${a.streetTotal}`;
        }
    }
    collectPot() {
        // 标准分层算法：按每个玩家本手总投入切层；弃牌者的钱按层归入，并并入“最近的有资格者的层”
        const contributors = this.players.filter((p) => p.committed > 0);
        if (contributors.length === 0) {
            this.pots = [];
            return;
        }
        const levels = Array.from(new Set(contributors.map((p) => p.committed))).sort((a, b) => a - b);
        const raw = [];
        let prev = 0;
        for (const lvl of levels) {
            let amount = 0;
            const eligible = [];
            for (const p of contributors) {
                const contrib = Math.max(0, Math.min(p.committed, lvl) - prev);
                if (contrib > 0) {
                    amount += contrib;
                    if (!p.folded)
                        eligible.push(p.id);
                }
            }
            if (amount > 0)
                raw.push({ amount, eligible });
            prev = lvl;
        }
        // 自底向上：无资格者的层（只有弃牌者贡献）把金额并入上一层
        // 自顶向下：把金额并入“下一个有资格者的层”（更接近主池，资格者范围 ⊇）
        const pots = [];
        for (let i = 0; i < raw.length; i++) {
            const pot = raw[i];
            if (pot.eligible.length === 0) {
                // 找下一个有资格者的层
                let j = i + 1;
                while (j < raw.length && raw[j].eligible.length === 0)
                    j++;
                if (j < raw.length)
                    raw[j].amount += pot.amount;
                else if (pots.length > 0)
                    pots[pots.length - 1].amount += pot.amount;
                else
                    pots.push(pot); // 极端：无人有资格（不可能，alive>=1）
                continue;
            }
            pots.push(pot);
        }
        // 合并资格集合相同的相邻层
        const merged = [];
        for (const pot of pots) {
            const last = merged[merged.length - 1];
            if (last && sameSet(last.eligible, pot.eligible))
                last.amount += pot.amount;
            else
                merged.push({ amount: pot.amount, eligible: [...pot.eligible] });
        }
        this.pots = merged;
    }
    potView() {
        const total = this.pots.reduce((s, p) => s + p.amount, 0);
        return { total, main: this.pots[0]?.amount ?? 0, side: this.pots.slice(1).map((p) => p.amount) };
    }
    /** 推进：下注轮结束则进入下一街或摊牌 */
    advance() {
        const alive = this.players.filter((p) => !p.folded);
        if (alive.length === 1) {
            this.finishUncontested(alive[0]);
            return;
        }
        const canAct = this.players.filter((p) => !p.folded && !p.allIn);
        // 若无人能行动或只剩一人能行动且其已匹配当前注，则直接发完牌摊牌
        if (canAct.length === 0) {
            this.runOutBoard();
            this.showdownNow();
            return;
        }
        if (canAct.length === 1) {
            const solo = canAct[0];
            const matched = solo.streetBet >= this.currentBet && this.actedThisStreet.has(solo.seat);
            if (matched) {
                this.runOutBoard();
                this.showdownNow();
                return;
            }
        }
        if (this.streetBettingDone()) {
            this.nextStreet();
        }
        else {
            this.actionSeat = this.nextToAct();
        }
    }
    streetBettingDone() {
        // 所有未弃牌且未 all-in 的玩家都已行动且投注匹配
        const canAct = this.players.filter((p) => !p.folded && !p.allIn);
        if (canAct.length === 0)
            return true;
        for (const p of canAct) {
            if (!this.actedThisStreet.has(p.seat))
                return false;
            if (p.streetBet < this.currentBet)
                return false;
        }
        return true;
    }
    nextToAct() {
        let s = this.afterSeat(this.actionSeat);
        for (let i = 0; i < this.players.length; i++) {
            const p = this.playerAt(s);
            if (!p.folded && !p.allIn && (!this.actedThisStreet.has(s) || p.streetBet < this.currentBet))
                return s;
            s = this.afterSeat(s);
        }
        return null;
    }
    nextStreet() {
        for (const p of this.players) {
            p.streetBet = 0;
            p.acted = false;
        }
        this.currentBet = 0;
        this.minRaise = this.blinds.bb;
        this.actedThisStreet.clear();
        this.lastFullRaiseSeat = null;
        this.lastAggressorSeat = null;
        const idx = STREETS.indexOf(this.street);
        if (idx === STREETS.length - 1) {
            this.showdownNow();
            return;
        }
        this.street = STREETS[idx + 1];
        this.deck.shift(); // 烧牌
        if (this.street === 'flop') {
            this.board.push(this.deck.shift(), this.deck.shift(), this.deck.shift());
        }
        else {
            this.board.push(this.deck.shift());
        }
        this.events.push({ type: 'street', message: this.street === 'flop' ? `翻牌：${this.board.join(' ')}` : this.street === 'turn' ? `转牌：${this.board[3]}` : `河牌：${this.board[4]}` });
        // 翻牌后从庄家下家（小盲）开始行动
        this.actionSeat = this.firstToActPostflop();
    }
    firstToActPostflop() {
        let s = this.afterSeat(this.dealerSeat);
        for (let i = 0; i < this.players.length; i++) {
            const p = this.playerAt(s);
            if (!p.folded && !p.allIn)
                return s;
            s = this.afterSeat(s);
        }
        return null;
    }
    runOutBoard() {
        while (this.board.length < 5) {
            this.deck.shift();
            if (this.board.length === 0)
                this.board.push(this.deck.shift(), this.deck.shift(), this.deck.shift());
            else
                this.board.push(this.deck.shift());
        }
        this.street = 'river';
    }
    finishUncontested(winner) {
        const total = this.pots.reduce((s, p) => s + p.amount, 0) + this.uncollected();
        winner.stack += total;
        this.pots = [];
        this.street = 'showdown';
        this.actionSeat = null;
        this.showdown = {
            entries: this.players.map((p) => ({
                playerId: p.id, seat: p.seat, name: p.name, isBot: p.isBot, cards: null, detail: null,
                won: p.id === winner.id ? total : 0,
            })),
            uncontested: true,
            winnerId: winner.id,
            pots: [],
        };
        this.complete = true;
        this.events.push({ type: 'hand_end', message: `${winner.name} 赢得底池 ${total}` });
    }
    /** 已投入但尚未计入 pots 的筹码（collectPot 之后的残留，通常为 0） */
    uncollected() {
        const potted = this.pots.reduce((s, p) => s + p.amount, 0);
        const committed = this.players.reduce((s, p) => s + p.committed, 0);
        return Math.max(0, committed - potted);
    }
    showdownNow() {
        this.collectPot();
        this.street = 'showdown';
        this.actionSeat = null;
        const contenders = this.players.filter((p) => !p.folded);
        const details = new Map();
        for (const p of contenders) {
            details.set(p.id, evalBest([...p.cards, ...this.board]));
        }
        const won = new Map();
        // 逐池结算：从最后一级（边池）到主池，平分时余数给最靠近庄家左侧的
        for (let i = this.pots.length - 1; i >= 0; i--) {
            const pot = this.pots[i];
            const eligible = pot.eligible.map((id) => contenders.find((c) => c.id === id)).filter(Boolean);
            if (eligible.length === 0)
                continue;
            let best = -1;
            for (const p of eligible)
                best = Math.max(best, details.get(p.id).value);
            const winners = eligible.filter((p) => details.get(p.id).value === best);
            const share = Math.floor(pot.amount / winners.length);
            let rem = pot.amount - share * winners.length;
            // 余数按距庄家顺序（小盲优先）分配
            const ordered = [...winners].sort((a, b) => this.seatDistanceFromSb(a.seat) - this.seatDistanceFromSb(b.seat));
            for (const w of ordered) {
                const extra = rem > 0 ? 1 : 0;
                rem -= extra;
                won.set(w.id, (won.get(w.id) ?? 0) + share + extra);
                w.stack += share + extra;
            }
        }
        this.showdown = {
            entries: this.players.map((p) => ({
                playerId: p.id, seat: p.seat, name: p.name, isBot: p.isBot,
                cards: p.folded ? null : p.cards,
                detail: details.get(p.id) ?? null,
                won: won.get(p.id) ?? 0,
            })),
            uncontested: false,
            winnerId: null,
            pots: this.pots.map((p) => ({ amount: p.amount, eligible: [...p.eligible] })),
        };
        this.pots = [];
        this.complete = true;
        const winners = this.showdown.entries.filter((e) => e.won > 0).map((e) => `${e.name}(${e.won})`).join('、');
        this.events.push({ type: 'hand_end', message: `摊牌：${winners} 获胜` });
    }
    seatDistanceFromSb(seat) {
        const sb = this.sbSeat ?? this.dealerSeat;
        const seats = this.seatingOrder();
        return (seats.indexOf(seat) - seats.indexOf(sb) + seats.length) % seats.length;
    }
}
function sameSet(a, b) {
    if (a.length !== b.length)
        return false;
    const sb = new Set(b);
    return a.every((x) => sb.has(x));
}
//# sourceMappingURL=hand.js.map