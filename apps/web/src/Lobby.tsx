import { useEffect, useRef, useState } from 'react';
import { AVATARS } from './net';
import { AuthPanel, type AuthState } from './AuthPanel';
import { Leaderboard } from './Leaderboard';
import type { LeaderboardEntry } from '@poker/protocol';

interface Props {
  onDone: (name: string, avatar: string, mode: 'create' | 'join', code?: string) => void;
  error: string | null;
  connecting: boolean;
  auth: AuthState | null;
  authError: string | null;
  authBusy: boolean;
  onLogin: (username: string, password: string) => void;
  onLogout: () => void;
  onProfileChange: (patch: { nick?: string; avatar?: string }) => void;
  leaderboard: LeaderboardEntry[] | null;
  leaderboardTotal: number;
}

export function Lobby({ onDone, error, connecting, auth, authError, authBusy, onLogin, onLogout, onProfileChange, leaderboard, leaderboardTotal }: Props) {
  const [name, setName] = useState(localStorage.getItem('poker.name') ?? '');
  const [avatar, setAvatar] = useState(localStorage.getItem('poker.avatar') ?? '🃏');
  const [code, setCode] = useState('');
  const [mode, setMode] = useState<'create' | 'join'>('create');
  const [showLb, setShowLb] = useState(false);
  // 已登录时的昵称草稿：失焦才提交，避免每敲一个字就发一次 WS
  const [nickEdit, setNickEdit] = useState(auth?.nick ?? '');
  useEffect(() => setNickEdit(auth?.nick ?? ''), [auth?.nick]);
  const nickTimer = useRef<number | null>(null);
  useEffect(() => () => { if (nickTimer.current !== null) window.clearTimeout(nickTimer.current); }, []);

  /** 提交昵称修改（Enter / 失焦 / 停止输入 800ms 三处触发） */
  const commitNick = (raw: string) => {
    if (nickTimer.current !== null) {
      window.clearTimeout(nickTimer.current);
      nickTimer.current = null;
    }
    if (!auth) return;
    const v = raw.trim().slice(0, 12);
    if (v && v !== auth.nick) onProfileChange({ nick: v });
    else if (!v) setNickEdit(auth.nick);
  };

  const submit = (m: 'create' | 'join') => {
    const n = auth?.nick ?? name.trim().slice(0, 12) ?? '玩家';
    const av = auth?.avatar ?? avatar;
    localStorage.setItem('poker.name', n);
    localStorage.setItem('poker.avatar', av);
    onDone(n, av, m, code.trim().toUpperCase());
  };

  return (
    <div className="lobby">
      <div className="lobby-card">
        <div className="logo">
          <span className="logo-icon">♠</span>
          <h1>德州扑克</h1>
          <p className="sub">局域网联机 · 单人对战 AI</p>
        </div>

        <AuthPanel auth={auth} error={authError} busy={authBusy} onLogin={onLogin} onLogout={onLogout} />

        <label className="field">
          <span>{auth ? '昵称（同步到账号）' : '昵称'}</span>
          <input
            value={auth ? nickEdit : name}
            onChange={(e) => {
              const v = e.target.value;
              if (!auth) return setName(v);
              setNickEdit(v);
              if (nickTimer.current !== null) window.clearTimeout(nickTimer.current);
              nickTimer.current = window.setTimeout(() => commitNick(v), 800);
            }}
            onBlur={(e) => commitNick(e.target.value)}
            maxLength={12}
            placeholder="你的昵称"
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              if (auth) commitNick(e.currentTarget.value);
              else submit(mode);
            }}
          />
        </label>

        {!auth && (
          <div className="field">
            <span>头像</span>
            <div className="avatar-grid">
              {AVATARS.map((a) => (
                <button key={a} className={`avatar ${a === avatar ? 'sel' : ''}`} onClick={() => setAvatar(a)} type="button">
                  {a}
                </button>
              ))}
            </div>
          </div>
        )}
        {auth && (
          <div className="field">
            <span>头像（点击即同步到账号）</span>
            <div className="avatar-grid">
              {AVATARS.map((a) => (
                <button key={a} className={`avatar ${a === auth.avatar ? 'sel' : ''}`} onClick={() => onProfileChange({ avatar: a })} type="button">
                  {a}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="tabs">
          <button className={mode === 'create' ? 'tab sel' : 'tab'} onClick={() => setMode('create')} type="button">
            创建房间
          </button>
          <button className={mode === 'join' ? 'tab sel' : 'tab'} onClick={() => setMode('join')} type="button">
            输入房间码
          </button>
        </div>

        {mode === 'join' && (
          <label className="field">
            <span>房间码</span>
            <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={6} placeholder="6 位房间码" className="code-input" onKeyDown={(e) => e.key === 'Enter' && submit('join')} />
          </label>
        )}

        <button className="primary" onClick={() => submit(mode)} disabled={connecting} type="button">
          {connecting ? '连接中…' : mode === 'create' ? '创建房间' : '加入房间'}
        </button>
        {error && <div className="error">{error}</div>}
        <div className="lobby-links">
          <button className="ghost small" onClick={() => setShowLb(true)} type="button">
            🏆 排行榜
          </button>
        </div>
        <p className="hint">单人玩：创建房间后添加机器人即可。朋友联机：把房间码或本机局域网地址分享给朋友。登录后战绩会记入排行榜。</p>
        {showLb && (
          <Leaderboard
            entries={leaderboard ?? []}
            total={leaderboardTotal}
            loggedIn={!!auth}
            onClose={() => setShowLb(false)}
            onLogin={() => setShowLb(false)}
          />
        )}
      </div>
    </div>
  );
}
