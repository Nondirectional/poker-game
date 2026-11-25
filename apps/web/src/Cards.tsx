import type { Card } from '@poker/protocol';

const RED = new Set(['h', 'd']);
const SUIT_GLYPH: Record<string, string> = { s: '♠', h: '♥', d: '♦', c: '♣' };
/** 牌面显示用点数：内部用 T 表示 10，显示时写成 10（扑克 online 牌手更习惯看 10） */
const rankLabel = (rank: string): string => (rank === 'T' ? '10' : rank);

/**
 * 单方向牌面：只有左上角一个"点数 + 花色"角标，中央是大花色；
 * 右下角不再放倒置角标，避免被看成两张不同的牌。
 */
export function CardFace({ card, small, hidden, className, style }: { card: Card; small?: boolean; hidden?: boolean; className?: string; style?: React.CSSProperties }) {
  const rank = card.slice(0, -1);
  const suit = card.slice(-1);
  const red = RED.has(suit);
  return (
    <div className={`card ${red ? 'red' : 'black'} ${small ? 'small' : ''} ${hidden ? 'back' : ''} ${className ?? ''}`} style={style} data-card={hidden ? undefined : card}>
      {hidden ? (
        <div className="card-back" />
      ) : (
        <>
          <div className="corner tl">
            <span className="rank">{rankLabel(rank)}</span>
            <span className="suit">{SUIT_GLYPH[suit]}</span>
          </div>
          <div className="pip">{SUIT_GLYPH[suit]}</div>
        </>
      )}
    </div>
  );
}

interface RowProps {
  cards: readonly (Card | null)[];
  small?: boolean;
  /** 放大尺寸（用于玩家自己的手牌，花色更清晰） */
  large?: boolean;
  /** 全部以牌背显示 */
  hidden?: boolean;
  /** 新一手发牌：播放入场动画（机器人牌背淡入，自己的牌飞入） */
  dealing?: boolean;
  /** 本帧新增的公共牌（需要翻入），其它牌保持静止 */
  animIn?: readonly Card[];
  /** 摊牌翻牌动画 */
  reveal?: boolean;
  /** 两张牌部分重叠（横向座位块空间紧张时使用） */
  overlap?: boolean;
}

export function CardRow({ cards, small, large, hidden, dealing, animIn, reveal, overlap }: RowProps) {
  const animSet = animIn ? new Set(animIn) : null;
  return (
    <div className={`card-row ${large ? 'lg' : ''} ${overlap ? 'overlap' : ''}`}>
      {cards.map((c, i) => {
        const card = c ?? 'As';
        let cls = '';
        let style: React.CSSProperties | undefined;
        if (animSet && animSet.has(card)) {
          // 新翻的公共牌：按其在新增列表中的次序依次翻入
          const order = [...animSet].indexOf(card);
          cls = 'anim-flip-in';
          style = { '--delay': `${order * 110}ms` } as React.CSSProperties;
        } else if (reveal) {
          cls = 'anim-reveal';
          style = { '--delay': `${i * 120}ms` } as React.CSSProperties;
        } else if (dealing) {
          cls = hidden ? 'anim-back-in' : 'anim-deal-in';
          style = { '--delay': `${i * 70}ms` } as React.CSSProperties;
        }
        return <CardFace key={c ? `c-${card}` : `h-${i}`} card={card} small={small} hidden={hidden} className={cls} style={style} />;
      })}
    </div>
  );
}
