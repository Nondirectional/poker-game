import { useEffect, useState } from 'react';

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
  /** 折叠态只显示一行；用于大厅 */
  compact?: boolean;
}

/**
 * 极简账号面板：
 * - 未登录：用户名 + 密码 两个输入框，一个按钮（用户名不存在自动注册）
 * - 已登录：显示昵称/战绩，可登出
 */
export function AuthPanel({ auth, error, busy, onLogin, onLogout, compact }: Props) {
  const [username, setUsername] = useState(localStorage.getItem('poker.username') ?? '');
  const [password, setPassword] = useState('');
  const [showForm, setShowForm] = useState(!auth);

  useEffect(() => setShowForm(!auth), [auth]);

  if (auth) {
    return (
      <div className="auth-box logged">
        <div className="auth-row">
          <span className="auth-avatar">{auth.avatar}</span>
          <div className="auth-info">
            <div className="auth-nick">
              {auth.nick} <span className="auth-user">@{auth.username}</span>
            </div>
            <div className="auth-stats">
              <span>{auth.hands} 手</span>
              <span>{auth.wins} 胜</span>
              <span className={auth.net > 0 ? 'pos' : auth.net < 0 ? 'neg' : ''}>
                {auth.net > 0 ? '+' : ''}
                {auth.net}
              </span>
            </div>
          </div>
          {!compact && (
            <button className="mini" onClick={onLogout} type="button" disabled={busy}>
              登出
            </button>
          )}
        </div>
        {compact && (
          <button className="mini auth-out" onClick={onLogout} type="button" disabled={busy}>
            切换账号
          </button>
        )}
      </div>
    );
  }

  if (!showForm) {
    return (
      <div className="auth-box">
        <button className="ghost small" onClick={() => setShowForm(true)} type="button">
          登录 / 注册（记录战绩与排行榜）
        </button>
      </div>
    );
  }

  const submit = () => {
    const u = username.trim();
    if (!u || !password) return;
    localStorage.setItem('poker.username', u);
    onLogin(u, password);
  };

  return (
    <div className="auth-box">
      <div className="auth-title">登录 / 注册</div>
      <div className="auth-grid">
        <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="用户名（2–16 位）" maxLength={16} autoComplete="username" onKeyDown={(e) => e.key === 'Enter' && submit()} />
        <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" placeholder="密码（至少 3 位）" maxLength={64} autoComplete="current-password" onKeyDown={(e) => e.key === 'Enter' && submit()} />
      </div>
      <div className="auth-actions">
        <button className="primary" onClick={submit} disabled={busy || !username.trim() || !password} type="button">
          {busy ? '登录中…' : '登录 / 注册'}
        </button>
        <span className="dim auth-tip">用户名不存在会自动注册。不登录也能以游客身份游玩，只是不计入排行榜。</span>
      </div>
    </div>
  );
}
