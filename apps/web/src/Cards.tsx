import type { Card } from '@poker/protocol';

const RED = new Set(['h', 'd']);
const SUIT_GLYPH: Record<string, string> = { s: '♠', h: '♥', d: '♦', c: '♣' };

/**
 * 单方向牌面：只有左上角一个"点数 + 花色"角标，中央是大花色；
 * 右下角不再放倒置角标，避免被看成两张不同的牌。
 */
export function CardFace({ card, small, hidden }: { card: Card; small?: boolean; hidden?: boolean }) {
  const rank = card.slice(0, -1);
  const suit = card.slice(-1);
  const red = RED.has(suit);
  return (
    <div className={`card ${red ? 'red' : 'black'} ${small ? 'small' : ''} ${hidden ? 'back' : ''}`} data-card={hidden ? undefined : card}>
      {hidden ? (
        <div className="card-back" />
      ) : (
        <>
          <div className="corner tl">
            <span className="rank">{rank}</span>
            <span className="suit">{SUIT_GLYPH[suit]}</span>
          </div>
          <div className="pip">{SUIT_GLYPH[suit]}</div>
        </>
      )}
    </div>
  );
}

export function CardRow({ cards, small }: { cards: readonly (Card | null)[]; small?: boolean }) {
  return (
    <div className="card-row">
      {cards.map((c, i) => (c ? <CardFace key={i} card={c} small={small} /> : <CardFace key={i} card="As" hidden small={small} />))}
    </div>
  );
}
