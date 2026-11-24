import { useState } from 'react';
import { AVATARS } from './net';

interface Props {
  onDone: (name: string, avatar: string, mode: 'create' | 'join', code?: string) => void;
  error: string | null;
  connecting: boolean;
}

export function Lobby({ onDone, error, connecting }: Props) {
  const [name, setName] = useState(localStorage.getItem('poker.name') ?? '');
  const [avatar, setAvatar] = useState(localStorage.getItem('poker.avatar') ?? '🃏');
  const [code, setCode] = useState('');
  const [mode, setMode] = useState<'create' | 'join'>('create');

  const submit = (m: 'create' | 'join') => {
    const n = name.trim().slice(0, 12) || '玩家';
    localStorage.setItem('poker.name', n);
    localStorage.setItem('poker.avatar', avatar);
    onDone(n, avatar, m, code.trim().toUpperCase());
  };

  return (
    <div className="lobby">
      <div className="lobby-card">
        <div className="logo">
          <span className="logo-icon">♠</span>
          <h1>德州扑克</h1>
          <p className="sub">局域网联机 · 单人对战 AI</p>
        </div>

        <label className="field">
          <span>昵称</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={12} placeholder="你的昵称" onKeyDown={(e) => e.key === 'Enter' && submit(mode)} />
        </label>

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
        <p className="hint">单人玩：创建房间后添加机器人即可。朋友联机：把房间码或本机局域网地址分享给朋友。</p>
      </div>
    </div>
  );
}
