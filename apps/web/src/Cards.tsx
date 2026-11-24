import type { Card } from '@poker/protocol';

const RED = new Set(['h', 'd']);
const SUIT_GLYPH: Record<string, string> = { s: '♠', h: '♥', d: '♦', c: '♣' };

export function CardFace({ card, small, hidden }: { card: Card; small?: boolean; hidden?: boolean }) {
  const rank = card.slice(0, -1);
  const suit = card.slice(-1);
  const red = RED.has(suit);
  return (
    <div className={`card ${red ? 'red' : 'black'} ${small ? 'small' : ''} ${hidden ? 'back' : ''}`}>
      {hidden ? (
        <div className="card-back" />
      ) : (
        <>
          <div className="corner tl">
            <span className="rank">{rank}</span>
            <span className="suit">{SUIT_GLYPH[suit]}</span>
          </div>
          <div className="pip">{SUIT_GLYPH[suit]}</div>
          <div className="corner br">
            <span className="rank">{rank}</span>
            <span className="suit">{SUIT_GLYPH[suit]}</span>
          </div>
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
