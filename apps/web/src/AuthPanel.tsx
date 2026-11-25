import { useEffect, useRef, useState } from 'react';

export interface AuthState {
  token: string;
  username: string;
  nick: string;
  avatar: string;
  hands: number;
  wins: number;
  net: number;
  buyin: number;
}

const KEY = 'poker.auth';

export function loadAuth(): AuthState | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const a = JSON.parse(raw) as Partial<AuthState>;
    if (!a.token || !a.username) return null;
    return a as AuthState;
  } catch {
    return null;
  }
}

export function saveAuth(a: AuthState | null): void {
  if (a) localStorage.setItem(KEY, JSON.stringify(a));
  else localStorage.removeItem(KEY);
}

interface Props {
  auth: AuthState | null;
  error: string | null;
  busy: boolean;
  onLogin: (username: string, password: string) => void;
  onLogout: () => void;
  /** 折叠态只显示一行；用于牌桌 */
  compact?: boolean;
}

const USERNAME_RE = /^[\w\u4e00-\u9fa5]{2,16}$/;

function checkUsername(v: string): string | null {
  if (!v) return '请输入用户名';
  if (!USERNAME_RE.test(v)) return '用户名需 2–16 位，可用字母、数字、下划线或中文';
  return null;
}

function checkPassword(v: string): string | null {
  if (!v) return '请输入密码';
  if (v.length < 3) return '密码至少 3 位';
  return null;
}

function fmtNet(n: number): string {
  return `${n > 0 ? '+' : ''}${n}`;
}

/**
 * 账号面板：登录 / 注册两种模式，前端先做一次校验再提交。
 * 已登录时展示账号与累计战绩。
 */
export function AuthPanel({ auth, error, busy, onLogin, onLogout, compact }: Props) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState(localStorage.getItem('poker.username') ?? '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [tried, setTried] = useState(false);
  const [caps, setCaps] = useState(false);
  const pwRef = useRef<HTMLInputElement | null>(null);

  // 登出后回到表单态
  useEffect(() => {
    if (!auth) {
      setPassword('');
      setConfirm('');
      setTried(false);
    }
  }, [auth]);

  if (auth) {
    const rate = auth.hands > 0 ? Math.round((auth.wins / auth.hands) * 100) : 0;
    return (
      <div className={`account ${compact ? 'compact' : ''}`}>
        <div className="acc-main">
          <span className="acc-avatar">{auth.avatar}</span>
          <div className="acc-id">
            <div className="acc-nick">{auth.nick}</div>
            <div className="acc-user">@{auth.username}</div>
          </div>
          <button className="mini ghost acc-out" onClick={onLogout} type="button" disabled={busy} title="退出登录">
            {compact ? '切换' : '登出'}
          </button>
        </div>
        <div className="acc-stats">
          <div className="stat">
            <b>{auth.hands}</b>
            <span>手数</span>
          </div>
          <div className="stat">
            <b>{auth.wins > 0 ? `${rate}%` : '—'}</b>
            <span>胜率</span>
          </div>
          <div className={`stat ${auth.net > 0 ? 'pos' : auth.net < 0 ? 'neg' : ''}`}>
            <b>{fmtNet(auth.net)}</b>
            <span>净盈亏</span>
          </div>
        </div>
      </div>
    );
  }

  const userErr = tried ? checkUsername(username.trim()) : null;
  const pwErr = tried ? checkPassword(password) : null;
  const confirmErr = tried && mode === 'register' && password !== confirm ? '两次输入的密码不一致' : null;
  const canSubmit = !busy && username.trim().length > 0 && password.length > 0 && (mode === 'login' || password === confirm);

  const submit = () => {
    setTried(true);
    if (checkUsername(username.trim()) || checkPassword(password) || (mode === 'register' && password !== confirm)) return;
    localStorage.setItem('poker.username', username.trim());
    onLogin(username.trim(), password);
  };

  const switchMode = (m: 'login' | 'register') => {
    setMode(m);
    setTried(false);
    setConfirm('');
  };

  return (
    <div className="auth-form">
      <div className="seg">
        <button className={`seg-btn ${mode === 'login' ? 'sel' : ''}`} onClick={() => switchMode('login')} type="button">
          登录
        </button>
        <button className={`seg-btn ${mode === 'register' ? 'sel' : ''}`} onClick={() => switchMode('register')} type="button">
          注册
        </button>
      </div>

      <label className={`input-wrap ${userErr ? 'bad' : ''}`}>
        <span className="input-icon">👤</span>
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="用户名"
          maxLength={16}
          autoComplete="username"
          spellCheck={false}
          onKeyDown={(e) => e.key === 'Enter' && (mode === 'register' ? pwRef.current?.focus() : submit())}
        />
      </label>
      {userErr && <div className="field-err">{userErr}</div>}

      <label className={`input-wrap ${pwErr ? 'bad' : ''}`}>
        <span className="input-icon">🔒</span>
        <input
          ref={pwRef}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          type={showPw ? 'text' : 'password'}
          placeholder={mode === 'register' ? '设置密码（至少 3 位）' : '密码'}
          maxLength={64}
          autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
          onKeyDown={(e) => {
            setCaps(e.getModifierState?.('CapsLock') ?? false);
            if (e.key !== 'Enter') return;
            if (mode === 'register') document.getElementById('auth-confirm')?.focus();
            else submit();
          }}
          onBlur={() => setCaps(false)}
        />
        <button className="pw-eye" onClick={() => setShowPw((v) => !v)} type="button" tabIndex={-1} title={showPw ? '隐藏密码' : '显示密码'}>
          {showPw ? '🙈' : '👁'}
        </button>
      </label>
      {pwErr && <div className="field-err">{pwErr}</div>}
      {caps && <div className="field-tip">大写锁定已开启</div>}

      {mode === 'register' && (
        <>
          <label className={`input-wrap ${confirmErr ? 'bad' : ''}`}>
            <span className="input-icon">🔒</span>
            <input
              id="auth-confirm"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              type={showPw ? 'text' : 'password'}
              placeholder="再输入一次密码"
              maxLength={64}
              autoComplete="new-password"
              onKeyDown={(e) => e.key === 'Enter' && submit()}
            />
          </label>
          {confirmErr && <div className="field-err">{confirmErr}</div>}
        </>
      )}

      {error && (
        <div className="auth-err">
          <span>⚠</span>
          {error}
          {mode === 'register' && /用户名或密码错误/.test(error) && <em>该用户名可能已被注册，可改用「登录」或换一个用户名</em>}
        </div>
      )}

      <button className="primary auth-submit" onClick={submit} disabled={!canSubmit} type="button">
        {busy ? '处理中…' : mode === 'login' ? '登录' : '创建账号'}
      </button>
      <p className="auth-tip">首次来？直接「注册」即可，用户名 + 密码，无需邮箱。</p>
      <p className="auth-tip dim">不登录也能以游客身份游玩，只是战绩不会计入排行榜。</p>
    </div>
  );
}
