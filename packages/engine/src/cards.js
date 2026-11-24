/** 牌的表示："As" "Td" "2c"。rank 2..14（T=10 J=11 Q=12 K=13 A=14），suit s h d c */
export const SUITS = ['s', 'h', 'd', 'c'];
export const RANK_CHARS = '23456789TJQKA';
export const RANK_LABEL = {
    2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
    10: 'T', 11: 'J', 12: 'Q', 13: 'K', 14: 'A',
};
/** 牌 → 0..51 的索引：rank*4 + suit */
export function cardIndex(c) {
    const r = RANK_CHARS.indexOf(c[0]);
    const s = SUITS.indexOf(c[1]);
    if (r < 0 || s < 0)
        throw new Error(`invalid card: ${c}`);
    return r * 4 + s;
}
export function cardRank(c) {
    return RANK_CHARS.indexOf(c[0]) + 2;
}
export function cardSuit(c) {
    return c[1];
}
export function indexToCard(i) {
    return RANK_CHARS[Math.floor(i / 4)] + SUITS[i % 4];
}
export const FULL_DECK = Array.from({ length: 52 }, (_, i) => indexToCard(i));
export function isCard(c) {
    if (typeof c !== 'string' || c.length !== 2)
        return false;
    return RANK_CHARS.includes(c[0]) && SUITS.includes(c[1]);
}
//# sourceMappingURL=cards.js.map