import type { ClientMsg, ServerMsg } from '@poker/protocol';
import { loadAuth } from './AuthPanel';

export type Listener = (msg: ServerMsg) => void;

export interface NetStatus {
  connected: boolean;
  playerId: string | null;
  replaced: boolean;
}

type Resume = { playerId: string; code: string; resumeKey: string };

function loadResume(): Resume | null {
  try {
    const saved = JSON.parse(localStorage.getItem('poker.resume') ?? 'null');
    return saved?.playerId && saved.code && saved.resumeKey ? saved : null;
  } catch {
    return null;
  }
}

/**
 * 轻量 WebSocket 客户端：自动重连、本地保存 playerId 以便断线后恢复座位。
 */
export class Net {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<(s: NetStatus) => void>();
  private retry = 0;
  private closedByUser = false;
  private resume = loadResume();
  private replaced = false;
  playerId: string | null = null;

  constructor(private readonly url: string, inviteCode = '') {
    // 打开其他牌桌的邀请时，优先展示邀请，保留原座位凭证直到明确加入新房间。
    if (inviteCode && this.resume?.code !== inviteCode) this.resume = null;
  }

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  private open(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = this.url || `${proto}://${location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.addEventListener('open', () => {
      this.retry = 0;
      this.emitStatus();
      if (this.resume) {
        const name = localStorage.getItem('poker.name') ?? '玩家';
        const avatar = localStorage.getItem('poker.avatar') ?? '🃏';
        const token = loadAuth()?.token;
        this.send({ type: 'reconnect', ...this.resume, name, avatar, token });
      }
    });
    ws.addEventListener('message', (ev) => {
      let msg: ServerMsg;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMsg;
      } catch {
        return;
      }
      if (msg.type === 'your_id') {
        this.playerId = msg.playerId;
      } else if (msg.type === 'joined') {
        this.playerId = msg.playerId;
        this.resume = { playerId: msg.playerId, code: msg.code, resumeKey: msg.resumeKey };
        localStorage.setItem('poker.resume', JSON.stringify(this.resume));
      } else if (msg.type === 'reconnect_failed') {
        this.forgetRoom();
      }
      for (const l of this.listeners) l(msg);
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      // 服务重启后入口凭据失效，回到诗句页，停止重试。
      if (event.code === 4003) {
        location.reload();
        return;
      }
      this.replaced = event.code === 4001;
      this.emitStatus();
      if (!this.closedByUser && !this.replaced) {
        const delay = Math.min(8000, 500 * 2 ** this.retry++);
        setTimeout(() => this.open(), delay);
      }
    });
    ws.addEventListener('error', () => this.emitStatus());
  }

  send(msg: ClientMsg): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  onStatus(l: (s: NetStatus) => void): () => void {
    this.statusListeners.add(l);
    return () => this.statusListeners.delete(l);
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private emitStatus(): void {
    const s = { connected: this.connected, playerId: this.playerId, replaced: this.replaced };
    for (const l of this.statusListeners) l(s);
  }

  close(): void {
    this.closedByUser = true;
    this.ws?.close();
  }

  forgetRoom(): void {
    if (loadResume()?.resumeKey === this.resume?.resumeKey) localStorage.removeItem('poker.resume');
    this.resume = null;
  }
}

export const AVATARS = ['🀄', '🃏', '🎩', '🪄', '🦁', '🦈', '🦉', '🐢', '🦊', '🐯', '🐱', '🐶', '🐼', '🐨', '🐸', '🐵', '🤖', '👾', '😈', '👻', '🦄', '🐉'];
