import { useEffect, useRef, useState } from 'react';
import './poem.css';

interface Challenge {
  id: string;
  timeoutMs: number;
  length: number;
}

export function Poem({ onEnter }: { onEnter: () => Promise<void> }) {
  const field = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const input = field.current!;
    let active: AbortController | undefined;
    let timer: number | undefined;
    let challenge: Challenge | undefined;
    let started = 0;
    let checking = false;

    function reset() {
      active?.abort();
      active = undefined;
      challenge = undefined;
      window.clearTimeout(timer);
      input.value = '';
      checking = false;
    }

    function fail(text: string) {
      reset();
      setMessage(text);
    }

    // 只在输入首字符时计时。领取凭据期间仍可继续输入，包括粘贴整段口令。
    async function changed() {
      if (checking) return;
      setMessage('');
      if (!input.value) return reset();
      const first = !active;
      active ??= new AbortController();
      const { signal } = active;
      try {
        if (first) {
          started = performance.now();
          const response = await fetch('/api/entry', { signal, cache: 'no-store' });
          if (!response.ok) throw Error();
          const data: Challenge = await response.json();
          if (signal.aborted) return;
          challenge = data;
          const remaining = data.timeoutMs - (performance.now() - started);
          if (remaining <= 0) return fail('已超时');
          timer = window.setTimeout(() => fail('已超时'), remaining);
        }
        if (!challenge || input.value.length < challenge.length) return;
        if (performance.now() - started >= challenge.timeoutMs) return fail('已超时');
        if (input.value.length !== challenge.length) return fail('请重试');
        window.clearTimeout(timer);
        // 保持输入框可编辑，避免手机在校验失败时收起键盘。
        checking = true;
        const result = await fetch('/api/entry', {
          method: 'POST', headers: { 'X-Entry-Attempt': challenge.id }, body: input.value, signal,
        });
        if (signal.aborted) return;
        if (result.status !== 204) return fail('请重试');
        await onEnter();
      } catch {
        if (!signal.aborted) fail('连接失败，请重试');
      }
    }

    function startTyping(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        input.blur();
        return;
      }
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing
        || event.repeat || event.key.length !== 1 || event.target !== document.body) return;
      event.preventDefault();
      input.focus({ preventScroll: true });
      input.value = event.key;
      void changed();
    }

    // iOS 的软键盘会缩小可见区域，但不一定改变布局视口。
    function fitKeyboard() {
      const viewport = window.visualViewport;
      if (viewport) input.closest('main')!.style.setProperty('--visible-height', viewport.height + 'px');
    }

    input.addEventListener('input', changed);
    input.addEventListener('blur', reset);
    document.addEventListener('keydown', startTyping);
    window.visualViewport?.addEventListener('resize', fitKeyboard);
    fitKeyboard();
    return () => {
      reset();
      input.removeEventListener('input', changed);
      input.removeEventListener('blur', reset);
      document.removeEventListener('keydown', startTyping);
      window.visualViewport?.removeEventListener('resize', fitKeyboard);
    };
  }, [onEnter]);

  return (
    <main className="poem">
      <figure className="inscription">
        <blockquote>
          <span>回首向来萧瑟处<i>，</i></span>
          <span>归去<i>，</i></span>
          <span>也无风雨也无晴<i>。</i></span>
        </blockquote>
        <figcaption>
          <cite>苏轼<small>·</small>定风波</cite>
          <button type="button" className="seal" aria-label="东坡印"
            onClick={() => field.current?.focus({ preventScroll: true })}>
            <span>东坡</span>
          </button>
        </figcaption>
      </figure>
      <div className="entry">
        <input ref={field} type="password" aria-label="口令" tabIndex={-1}
          autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          onFocus={() => setMessage('')} />
        <span role="status">{message}</span>
      </div>
    </main>
  );
}
