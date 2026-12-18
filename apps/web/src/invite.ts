/** 邀请只使用公开的六位房间码，不转发原地址的其他参数或片段。 */
export function invitedRoom(search: string): string {
  const code = new URLSearchParams(search).get('room')?.trim().toUpperCase() ?? '';
  return /^[A-Z0-9]{6}$/.test(code) ? code : '';
}

export function isLocalHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(hostname);
}

export function invitationUrl(code: string, lan: string[], page: Pick<Location, 'origin' | 'pathname'>): string {
  const url = new URL(page.origin);
  url.pathname = page.pathname;
  if (isLocalHost(url.hostname) && lan[0]) {
    url.hostname = lan[0];
  }
  url.searchParams.set('room', code);
  return url.href;
}

export async function copyInvite(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 部分浏览器禁用异步剪贴板，继续尝试选区复制。
    }
  }
  // 局域网 HTTP 页面可能没有 Clipboard API。
  const previous = document.activeElement;
  const input = document.createElement('textarea');
  input.readOnly = true;
  input.value = text;
  input.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  document.body.appendChild(input);
  try {
    input.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    input.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}
