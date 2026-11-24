import { useState } from 'react';
import { BOT_STYLE_LABEL, BOT_DIFFICULTY_LABEL, type BotStyle, type BotDifficulty, type RoomState } from '@poker/protocol';

interface Props {
  room: RoomState;
  me: string;
  onSit: (seat: number) => void;
  onStandUp: () => void;
  onAddBot: (seat: number, style: BotStyle, difficulty: BotDifficulty) => void;
  onRemoveBot: (seat: number) => void;
  onStart: () => void;
  onSetBlinds: (sb: number, bb: number) => void;
  onLeave: () => void;
}

const STYLES = Object.keys(BOT_STYLE_LABEL) as BotStyle[];
const DIFFS = Object.keys(BOT_DIFFICULTY_LABEL) as BotDifficulty[];

export function RoomPanel({ room, me, onSit, onStandUp, onAddBot, onRemoveBot, onStart, onSetBlinds, onLeave }: Props) {
  const [style, setStyle] = useState<BotStyle>('tag');
  const [diff, setDiff] = useState<BotDifficulty>('normal');
  const [sb, setSb] = useState(String(room.blinds.sb));
  const [bb, setBb] = useState(String(room.blinds.bb));
  const seated = room.players.find((p) => p.id === me && p.seat !== null && p.seat >= 0);
  const isHost = room.hostId === me;
  const alive = room.players.filter((p) => p.stack > 0);

  return (
    <div className="room-overlay">
      <div className="room-card">
        <div className="room-head">
          <h2>房间 {room.code}</h2>
          <div className="room-meta">
            <span>{room.players.length} / {room.maxSeats} 人</span>
            <span>盲注 {room.blinds.sb}/{room.blinds.bb}</span>
            <span>起始筹码 {room.startingStack}</span>
          </div>
        </div>

        <div className="seats-grid">
          {Array.from({ length: room.maxSeats }, (_, i) => {
            const p = room.players.find((x) => x.seat === i);
            return (
              <div key={i} className={`seat-slot ${p ? 'taken' : ''} ${p?.id === me ? 'mine' : ''}`}>
                {p ? (
                  <>
                    <div className="seat-avatar">{p.avatar}</div>
                    <div className="seat-name">
                      {p.name}
                      {p.isBot && <span className="tag">机器人 · {BOT_STYLE_LABEL[p.style ?? 'tag']} · {BOT_DIFFICULTY_LABEL[p.difficulty ?? 'normal']}</span>}
                      {!p.isBot && room.hostId === p.id && <span className="tag host">房主</span>}
                    </div>
                    <div className="seat-stack">{p.stack}</div>
                    {p.isBot ? (
                      isHost && !room.handInProgress && (
                        <button className="mini danger" onClick={() => onRemoveBot(i)} type="button">
                          移除
                        </button>
                      )
                    ) : p.id === me ? (
                      !room.handInProgress && (
                        <button className="mini" onClick={onStandUp} type="button">
                          站起
                        </button>
                      )
                    ) : (
                      !p.connected && <span className="tag off">离线</span>
                    )}
                  </>
                ) : (
                  <div className="seat-empty">
                    <button className="mini" onClick={() => onSit(i)} disabled={!!seated || room.handInProgress} type="button">
                      入座
                    </button>
                    {isHost && !room.handInProgress && (
                      <button
                        className="mini"
                        onClick={() => onAddBot(i, style, diff)}
                        type="button"
                        title={`添加 ${BOT_STYLE_LABEL[style]} / ${BOT_DIFFICULTY_LABEL[diff]} 机器人`}
                      >
                        + 机器人
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {isHost && (
          <div className="bot-config">
            <div className="row">
              <span>机器人性格</span>
              {STYLES.map((s) => (
                <button key={s} className={`chip ${style === s ? 'sel' : ''}`} onClick={() => setStyle(s)} type="button">
                  {BOT_STYLE_LABEL[s]}
                </button>
              ))}
            </div>
            <div className="row">
              <span>难度</span>
              {DIFFS.map((d) => (
                <button key={d} className={`chip ${diff === d ? 'sel' : ''}`} onClick={() => setDiff(d)} type="button">
                  {BOT_DIFFICULTY_LABEL[d]}
                </button>
              ))}
            </div>
            <div className="row">
              <span>盲注</span>
              <input className="num" value={sb} onChange={(e) => setSb(e.target.value)} />
              <span>/</span>
              <input className="num" value={bb} onChange={(e) => setBb(e.target.value)} />
              <button className="mini" onClick={() => onSetBlinds(Number(sb), Number(bb))} type="button">
                应用
              </button>
            </div>
          </div>
        )}

        <div className="room-actions">
          {!seated && (
            <button className="primary" onClick={() => onSit(-1)} disabled={room.handInProgress} type="button">
              入座
            </button>
          )}
          {seated && alive.length >= 2 && (
            <button className="primary" onClick={onStart} disabled={room.handInProgress} type="button">
              开始牌局
            </button>
          )}
          <button className="ghost" onClick={onLeave} type="button">
            离开房间
          </button>
        </div>
        <p className="hint">有机器人时入座后会自动开始牌局；朋友输入房间码 {room.code} 即可加入。</p>
      </div>
    </div>
  );
}
