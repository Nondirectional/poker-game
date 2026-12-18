import { useEffect, useState } from 'react';
import { copyInvite, isLocalHost } from './invite';

interface Props {
  code: string;
  link: string;
  compact?: boolean;
}

function useCopy(value: string) {
  const [result, setResult] = useState<'copied' | 'manual' | null>(null);
  useEffect(() => {
    if (result !== 'copied') return;
    const timer = window.setTimeout(() => setResult(null), 1800);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = async () => setResult(await copyInvite(value) ? 'copied' : 'manual');
  const fallback = result === 'manual' && (
    <label className="invite-manual">
      请手动复制
      <input readOnly autoFocus value={value} onFocus={e => e.target.select()} onClick={e => e.currentTarget.select()}
        onBlur={() => setResult(null)} onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.blur(); }} />
    </label>
  );
  return { copy, copied: result === 'copied', fallback };
}

export function RoomCode({ code, compact }: Pick<Props, 'code' | 'compact'>) {
  const { copy, copied, fallback } = useCopy(code);
  return (
    <div className={compact ? 'invite-code' : 'room-code-box'}>
      {!compact && <span className="room-code-label">房间码</span>}
      <button type="button" className={compact ? 'table-code' : 'room-code'} onClick={copy}
        title="复制房间码" aria-label={`复制房间码 ${code}`}>
        {compact && <span>房间码</span>}
        {code}
        <i aria-live="polite">{copied ? '已复制' : '复制'}</i>
      </button>
      {fallback}
    </div>
  );
}

export function InviteLink({ code, link, compact }: Props) {
  const { copy, copied, fallback } = useCopy(link);
  const localOnly = isLocalHost(new URL(link).hostname);
  const copyLabel = localOnly ? '已复制·仅本机' : '链接已复制';
  const localHint = '此链接仅本机可用。请用朋友能访问的服务器地址打开游戏后再分享。';
  const share = async () => {
    try {
      await navigator.share({ title: '德州扑克', text: `加入我的牌桌，房间码 ${code}`, url: link });
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) await copy();
    }
  };
  return (
    <div className={compact ? 'invite-compact' : 'share-row'}>
      {!compact && <code className="share-link">{link}</code>}
      <button className="invite-copy" onClick={copy} title={localOnly ? localHint : link}
        aria-label="复制邀请链接" type="button">
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.8 1.8M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.8-1.8" />
        </svg>
        <span aria-live="polite">{copied ? copyLabel : '复制邀请链接'}</span>
      </button>
      {!compact && localOnly && <span className="dim">{localHint}</span>}
      {!compact && !localOnly && typeof navigator.share === 'function' && (
        <button className="ghost small" onClick={share} type="button">分享给朋友</button>
      )}
      {fallback}
    </div>
  );
}
