import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { AVATARS } from './net';
import { AuthPanel, type AuthState } from './AuthPanel';
import { Leaderboard } from './Leaderboard';
import type { LeaderboardEntry } from '@poker/protocol';

const DiceCup = lazy(() => import('./DiceCup'));

interface Props {
  inviteCode: string;
  onDone: (name: string, avatar: string, mode: 'create' | 'join', code?: string) => void;
  onQuickStart: (name: string, avatar: string) => void;
  error: string | null;
  connecting: boolean;
  status: 'connecting' | 'online' | 'offline';
  auth: AuthState | null;
  authError: string | null;
  authBusy: boolean;
  onLogin: (username: string, password: string) => void;
  onLogout: () => void;
  onProfileChange: (patch: { nick?: string; avatar?: string }) => void;
  leaderboard: LeaderboardEntry[] | null;
  leaderboardTotal: number;
}

export function Lobby({
  inviteCode,
  onDone,
  onQuickStart,
  error,
  connecting,
  status,
  auth,
  authError,
  authBusy,
  onLogin,
  onLogout,
  onProfileChange,
  leaderboard,
  leaderboardTotal,
}: Props) {
  const [name, setName] = useState(localStorage.getItem('poker.name') ?? '');
  const [avatar, setAvatar] = useState(localStorage.getItem('poker.avatar') ?? '🃏');
  const [code, setCode] = useState(inviteCode);
  const [mode, setMode] = useState<'create' | 'join'>(inviteCode ? 'join' : 'create');
  const invited = mode === 'join' && !!inviteCode && code === inviteCode;
  const [pickAvatar, setPickAvatar] = useState(false);
  const [showLb, setShowLb] = useState(false);
  const [showDice, setShowDice] = useState(false);
  // 已登录时的昵称草稿：停止输入 800ms / Enter / 失焦才提交，避免每敲一个字就发一次 WS
  const [nickEdit, setNickEdit] = useState(auth?.nick ?? '');
  useEffect(() => setNickEdit(auth?.nick ?? ''), [auth?.nick]);
  const nickTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (nickTimer.current !== null) window.clearTimeout(nickTimer.current);
    },
    [],
  );

  const nick = auth?.nick ?? name.trim().slice(0, 12) ?? '玩家';
  const avatarNow = auth?.avatar ?? avatar;
  const disabled = connecting || status !== 'online';

  /** 提交昵称修改 */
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

  const canSubmit = !disabled && (mode === 'create' || code.length === 6);
  const submit = () => {
    if (!canSubmit) return;
    localStorage.setItem('poker.name', nick);
    localStorage.setItem('poker.avatar', avatarNow);
    onDone(nick, avatarNow, mode, code);
  };

  const quick = () => {
    localStorage.setItem('poker.name', nick);
    localStorage.setItem('poker.avatar', avatarNow);
    onQuickStart(nick, avatarNow);
  };

  if (showDice) {
    return (
      <Suspense fallback={<div className="center-msg">正在准备骰盅…</div>}>
        <DiceCup onBack={() => setShowDice(false)} />
      </Suspense>
    );
  }

  return (
    <div className="lobby">
      <header className="lobby-top">
        <div className="brand-lg">
          <span className="brand-icon">♠</span>
          <div>
            <h1>德州扑克</h1>
            <p>局域网联机 · 单人对战 AI</p>
          </div>
        </div>
        <div className="lobby-top-right">
          <span className={`conn ${status}`}>
            <i />
            {status === 'online' ? '已连接' : status === 'connecting' ? '连接中…' : '未连接'}
          </span>
          <button className="dice-link" onClick={() => setShowDice(true)} type="button">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="currentColor">
              <rect x="2" y="2" width="20" height="20" rx="5" fill="none" stroke="currentColor" strokeWidth="2" />
              <circle cx="7.5" cy="7.5" r="1.6" /><circle cx="16.5" cy="7.5" r="1.6" />
              <circle cx="12" cy="12" r="1.6" />
              <circle cx="7.5" cy="16.5" r="1.6" /><circle cx="16.5" cy="16.5" r="1.6" />
            </svg>
            骰盅
          </button>
          <button className="ghost small" onClick={() => setShowLb(true)} type="button">
            🏆 排行榜
          </button>
        </div>
      </header>

      <div className="lobby-grid">
        {/* ---------- 左：账号与身份 ---------- */}
        <section className="panel">
          <h3 className="panel-title">
            账号 <span className="panel-sub">{auth ? '战绩已同步' : '可选，登录后计入排行榜'}</span>
          </h3>
          <AuthPanel auth={auth} error={authError} busy={authBusy} onLogin={onLogin} onLogout={onLogout} />

          <div className="identity">
            <button className="id-avatar" onClick={() => setPickAvatar((v) => !v)} type="button" title="点击更换头像">
              <span>{avatarNow}</span>
              <i>换</i>
            </button>
            <div className="id-fields">
              <label className="id-nick">
                <span>昵称</span>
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
                  placeholder="牌桌上显示的名字"
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    if (auth) commitNick(e.currentTarget.value);
                    else submit();
                  }}
                />
              </label>
              <div className="id-tip">
                {auth ? `头像与昵称会同步到账号 @${auth.username}` : '未登录时只保存在本机'}
              </div>
            </div>
          </div>

          {pickAvatar && (
            <div className="avatar-wrap">
              <div className="avatar-grid">
                {AVATARS.map((a) => (
                  <button
                    key={a}
                    className={`avatar ${a === avatarNow ? 'sel' : ''}`}
                    onClick={() => {
                      if (auth) onProfileChange({ avatar: a });
                      else setAvatar(a);
                      localStorage.setItem('poker.avatar', a);
                      setPickAvatar(false);
                    }}
                    type="button"
                  >
                    {a}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* ---------- 右：开局 ---------- */}
        <section className="panel">
          <h3 className="panel-title">
            {invited ? '好友邀请' : '开始游戏'}
            <span className="panel-sub">{invited ? '房间码已填好，确认昵称即可进入' : '单人 / 联机'}</span>
          </h3>

          {!(inviteCode && mode === 'join') && (
            <>
              <button className="quick-start" onClick={quick} disabled={disabled} type="button">
                <span className="qs-icon">⚡</span>
                <span className="qs-text">
                  <b>快速开局</b>
                  <em>创建房间并加入 3 个不同性格的 AI，立即开打</em>
                </span>
              </button>
              <div className="or"><span>或者和朋友一起</span></div>
            </>
          )}

          <div className="seg">
            <button className={`seg-btn ${mode === 'create' ? 'sel' : ''}`} onClick={() => setMode('create')} type="button">
              创建房间
            </button>
            <button className={`seg-btn ${mode === 'join' ? 'sel' : ''}`} onClick={() => setMode('join')} type="button">
              加入房间
            </button>
          </div>

          {mode === 'join' ? (
            <label className="code-field">
              <span>房间码</span>
              <input
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
                maxLength={6}
                placeholder="XXXXXX"
                className="code-input"
                autoFocus={!inviteCode}
                onKeyDown={(e) => e.key === 'Enter' && submit()}
              />
            </label>
          ) : (
            <p className="panel-note">
              开局后也能在牌桌顶部复制邀请链接，发给朋友即可同桌。
              <br />
              一个人玩就添加几个 AI 对手。
            </p>
          )}

          <button
            className="primary wide"
            onClick={submit}
            disabled={!canSubmit}
            type="button"
          >
            {connecting ? '连接中…' : mode === 'create' ? '创建房间' : '进入房间'}
          </button>

          {error && <div className="error">{error}</div>}
          <p className="hint">登录后每手牌的输赢都会累计到排行榜；游客对局不计战绩。</p>
        </section>
      </div>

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
  );
}
