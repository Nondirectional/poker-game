import { useState } from 'react';
import type { LeaderboardEntry } from '@poker/protocol';

interface Props {
  entries: LeaderboardEntry[];
  total: number;
  /** 未登录时显示的提示 */
  loggedIn: boolean;
  onClose: () => void;
  onLogin: () => void;
}

function fmtNet(n: number): { text: string; cls: string } {
  if (n > 0) return { text: `+${n}`, cls: 'pos' };
  if (n < 0) return { text: `${n}`, cls: 'neg' };
  return { text: '0', cls: '' };
}

/** 排行榜：按累计净盈亏排序的真实玩家 */
export function Leaderboard({ entries, total, loggedIn, onClose, onLogin }: Props) {
  const [tab, setTab] = useState<'all' | 'me'>('all');
  const me = entries.find((e) => e.isYou) ?? null;
  const shown = tab === 'me' && me ? [me] : entries;

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal leaderboard-modal" onClick={(e) => e.stopPropagation()}>
        <div className="lb-head">
          <h3>排行榜</h3>
          <div className="lb-tabs">
            <button className={tab === 'all' ? 'tab sel' : 'tab'} onClick={() => setTab('all')} type="button">
              总榜
            </button>
            <button className={tab === 'me' ? 'tab sel' : 'tab'} onClick={() => setTab('me')} type="button" disabled={!me}>
              我的排名
            </button>
          </div>
          <button className="ghost small" onClick={onClose} type="button">
            关闭
          </button>
        </div>
        <p className="lb-sub">
          共 {total} 位玩家 · 按累计净盈亏排序 · {loggedIn ? '每手结算后自动更新' : '登录后你的战绩也会记入榜单'}
          {!loggedIn && (
            <>
              {' · '}
              <a onClick={onLogin}>去登录</a>
            </>
          )}
        </p>
        <div className="lb-table">
          <div className="lb-row head">
            <span>#</span>
            <span>玩家</span>
            <span>手数</span>
            <span>胜局</span>
            <span>胜率</span>
            <span>净盈亏</span>
          </div>
          {shown.length === 0 && <div className="lb-empty">还没有玩家上榜——登录并打完第一手牌，你就是第一名。</div>}
          {shown.map((e) => {
            const net = fmtNet(e.net);
            const wr = e.hands > 0 ? Math.round((e.wins / e.hands) * 100) : 0;
            return (
              <div key={e.username} className={`lb-row ${e.isYou ? 'me' : ''} ${e.rank <= 3 ? 'top' : ''}`}>
                <span className="rank">{e.rank <= 3 ? ['🥇', '🥈', '🥉'][e.rank - 1] : e.rank}</span>
                <span className="player">
                  <i>{e.avatar}</i>
                  <b>{e.nick}</b>
                  <em>@{e.username}</em>
                </span>
                <span>{e.hands}</span>
                <span>{e.wins}</span>
                <span className="dim">{wr}%</span>
                <span className={net.cls}>{net.text}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
