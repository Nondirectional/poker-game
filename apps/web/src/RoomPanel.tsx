import { useEffect, useState } from 'react';
import { BOT_STYLE_LABEL, BOT_DIFFICULTY_LABEL, type BotStyle, type BotDifficulty, type RoomState } from '@poker/protocol';

interface Props {
  room: RoomState;
  me: string;
  lan: string[];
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

const STYLE_DESC: Record<BotStyle, string> = {
  tag: '只玩好牌，下注果断',
  lag: '范围很宽，持续施压',
  'calling-station': '爱跟注，很少加注',
  maniac: '频繁下注加注，波动大',
};

const DIFF_DESC: Record<BotDifficulty, string> = {
  easy: '思考浅、偶尔失误',
  normal: '常规水平',
  hard: '深度思考，会针对你调整',
};

const BLIND_PRESETS: Array<[number, number]> = [
  [1, 2],
  [5, 10],
  [10, 20],
  [25, 50],
  [50, 100],
];

function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  // 非安全上下文（局域网 http）没有 clipboard API，退回 textarea
  return new Promise((resolve, reject) => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      resolve();
    } catch (e) {
      reject(e);
    }
  });
}

export function RoomPanel({ room, me, lan, onSit, onStandUp, onAddBot, onRemoveBot, onStart, onSetBlinds, onLeave }: Props) {
  const [style, setStyle] = useState<BotStyle>('tag');
  const [diff, setDiff] = useState<BotDifficulty>('normal');
  const [sb, setSb] = useState(String(room.blinds.sb));
  const [bb, setBb] = useState(String(room.blinds.bb));
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);

  useEffect(() => {
    setSb(String(room.blinds.sb));
    setBb(String(room.blinds.bb));
  }, [room.blinds.sb, room.blinds.bb]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1800);
    return () => clearTimeout(t);
  }, [copied]);

  const seated = room.players.find((p) => p.id === me && p.seat !== null && p.seat >= 0);
  const isHost = room.hostId === me;
  const alive = room.players.filter((p) => p.stack > 0);
  const bots = room.players.filter((p) => p.isBot);
  const emptySeats = Array.from({ length: room.maxSeats }, (_, i) => i).filter((i) => !room.players.some((p) => p.seat === i));
  // 通过服务器或反向代理访问时，邀请链接应保留外部域名、协议及映射端口。
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const link = local ? (lan[0] ? `http://${lan[0]}:${location.port || 80}` : '') : location.origin;
  const locked = room.handInProgress;

  const share = async (what: 'code' | 'link') => {
    const text = what === 'code' ? room.code : `${link}  房间码 ${room.code}`;
    try {
      await copyText(text);
      setCopied(what);
    } catch {
      setCopied(null);
    }
  };

  const fillSeats = () => {
    // 以当前选中的性格为起点轮换，凑出一桌不同风格的对手
    const start = STYLES.indexOf(style);
    const order = [...STYLES.slice(start), ...STYLES.slice(0, start)];
    emptySeats.slice(0, 8).forEach((seat, i) => onAddBot(seat, order[i % order.length]!, diff));
  };

  const clearBots = () => bots.forEach((p) => p.seat !== null && p.seat >= 0 && onRemoveBot(p.seat));

  const applyBlinds = (nextSb: number, nextBb: number) => {
    setSb(String(nextSb));
    setBb(String(nextBb));
    onSetBlinds(nextSb, nextBb);
  };

  return (
    <div className="room-overlay">
      <div className="room-card">
        {/* ---------- 房间头 ---------- */}
        <div className="room-head">
          <div className="room-code-box">
            <span className="room-code-label">房间码</span>
            <button className="room-code" onClick={() => void share('code')} title="点击复制房间码" type="button">
              {room.code}
              <i>{copied === 'code' ? '已复制' : '复制'}</i>
            </button>
          </div>
          <div className="room-meta">
            <span className="meta-pill">
              👥 入座 {room.players.length}/{room.maxSeats}
            </span>
            <span className="meta-pill">
              🪙 盲注 {room.blinds.sb}/{room.blinds.bb}
            </span>
            <span className="meta-pill">💵 买入 {room.startingStack}</span>
            {locked && <span className="meta-pill live">● 牌局进行中</span>}
          </div>
          <button className="ghost small room-exit" onClick={onLeave} type="button">
            离开房间
          </button>
        </div>

        {/* ---------- 分享 ---------- */}
        <div className="share-row">
          <span className="share-label">邀请朋友</span>
          <code className="share-link">{link || '局域网地址未知'}</code>
          <button className="mini" onClick={() => void share('link')} disabled={!link} type="button">
            {copied === 'link' ? '已复制 ✓' : '复制邀请'}
          </button>
          <span className="share-hint">朋友打开链接 → 输入房间码 {room.code} 即可同桌</span>
        </div>

        {/* ---------- 座位 ---------- */}
        <div className="seats-grid">
          {Array.from({ length: room.maxSeats }, (_, i) => {
            const p = room.players.find((x) => x.seat === i);
            const mine = p?.id === me;
            return (
              <div key={i} className={`seat-slot ${p ? 'taken' : 'empty'} ${mine ? 'mine' : ''}`}>
                <span className="slot-no">{i + 1}</span>
                {p ? (
                  <>
                    <div className="slot-main">
                      <span className="slot-avatar">{p.avatar}</span>
                      <div className="slot-id">
                        <div className="slot-name">
                          {p.name}
                          {mine && <span className="tag me">你</span>}
                          {!p.isBot && p.ready && <span className="tag ready">已准备</span>}
                          {!p.isBot && room.hostId === p.id && <span className="tag host">房主</span>}
                          {!p.isBot && !p.connected && <span className="tag off">离线</span>}
                        </div>
                        <div className="slot-sub">
                          {p.isBot ? `机器人 · ${BOT_STYLE_LABEL[p.style ?? 'tag']} · ${BOT_DIFFICULTY_LABEL[p.difficulty ?? 'normal']}` : '真人玩家'}
                        </div>
                      </div>
                      <span className="slot-stack">{p.stack.toLocaleString('en-US')}</span>
                    </div>
                    <div className="slot-actions">
                      {p.isBot && isHost && !locked && (
                        <button className="mini ghost" onClick={() => onRemoveBot(i)} type="button">
                          移除
                        </button>
                      )}
                      {mine && !locked && (
                        <button className="mini ghost" onClick={onStandUp} type="button">
                          站起
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="slot-empty">
                    <span className="empty-text">空座</span>
                    <div className="empty-btns">
                      <button className="mini" onClick={() => onSit(i)} disabled={!!seated} type="button">
                        入座
                      </button>
                      {isHost && (
                        <button
                          className="mini add-bot"
                          onClick={() => onAddBot(i, style, diff)}
                          type="button"
                          title={`添加 ${BOT_STYLE_LABEL[style]} / ${BOT_DIFFICULTY_LABEL[diff]} 机器人`}
                        >
                          + AI
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* ---------- 房主设置 ---------- */}
        {isHost ? (
          <div className="host-panel">
            <div className="host-row">
              <span className="host-label">AI 性格</span>
              <div className="chips">
                {STYLES.map((s) => (
                  <button key={s} className={`chip ${style === s ? 'sel' : ''}`} onClick={() => setStyle(s)} type="button" title={STYLE_DESC[s]}>
                    {BOT_STYLE_LABEL[s]}
                  </button>
                ))}
              </div>
            </div>
            <div className="host-row">
              <span className="host-label">难度</span>
              <div className="chips">
                {DIFFS.map((d) => (
                  <button key={d} className={`chip ${diff === d ? 'sel' : ''}`} onClick={() => setDiff(d)} type="button" title={DIFF_DESC[d]}>
                    {BOT_DIFFICULTY_LABEL[d]}
                  </button>
                ))}
              </div>
              <span className="chip-desc">
                {STYLE_DESC[style]} · {DIFF_DESC[diff]}
              </span>
            </div>
            <div className="host-row">
              <span className="host-label">快捷</span>
              <button className="mini" onClick={fillSeats} disabled={emptySeats.length === 0} type="button">
                {emptySeats.length > 0 ? `填满空位（${emptySeats.length}）` : '座位已满'}
              </button>
              <button className="mini ghost" onClick={clearBots} disabled={locked || bots.length === 0} type="button">
                清空 AI
              </button>
            </div>
            <div className="host-row">
              <span className="host-label">盲注</span>
              <div className="chips">
                {BLIND_PRESETS.map(([s, b]) => (
                  <button
                    key={`${s}/${b}`}
                    className={`chip ${room.blinds.sb === s && room.blinds.bb === b ? 'sel' : ''}`}
                    onClick={() => applyBlinds(s, b)}
                    disabled={locked}
                    type="button"
                  >
                    {s}/{b}
                  </button>
                ))}
              </div>
              <input className="num" value={sb} onChange={(e) => setSb(e.target.value.replace(/\D/g, ''))} disabled={locked} />
              <span className="dim">/</span>
              <input className="num" value={bb} onChange={(e) => setBb(e.target.value.replace(/\D/g, ''))} disabled={locked} />
              <button className="mini" onClick={() => onSetBlinds(Number(sb), Number(bb))} disabled={locked} type="button">
                应用
              </button>
            </div>
          </div>
        ) : (
          <div className="host-panel readonly">
            <span className="dim">当前盲注 {room.blinds.sb}/{room.blinds.bb}，买入 {room.startingStack}。房主可调整盲注与添加 AI。</span>
          </div>
        )}

        {/* ---------- 主操作 ---------- */}
        <div className="room-actions">
          {!seated ? (
            <button className="primary lg" onClick={() => onSit(-1)} disabled={emptySeats.length === 0} type="button">
              {emptySeats.length === 0 ? '座位已满' : `入座 · 买入 ${room.startingStack}`}
            </button>
          ) : alive.length >= 2 ? (
            <button className="primary lg" onClick={onStart} type="button">
              准备 / 开始下一手
            </button>
          ) : (
            <button className="primary lg" onClick={fillSeats} type="button">
              添加 AI 对手
            </button>
          )}
          <span className="room-note">
            入座的真人都点「准备」才开始下一手 · 朋友随时可入座，下一手一起玩 · 房间码 {room.code}
          </span>
        </div>
      </div>
    </div>
  );
}
