import type { ClientMsg, ServerMsg } from '@poker/protocol';
import { loadAuth } from './AuthPanel';

export type Listener = (msg: ServerMsg) => void;

export interface NetStatus {
  connected: boolean;
  playerId: string | null;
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
  playerId: string | null = localStorage.getItem('poker.playerId');
  roomCode: string | null = localStorage.getItem('poker.roomCode');
  private lastState: ServerMsg | null = null;

  constructor(private readonly url: string) {}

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
      if (this.playerId && this.roomCode) {
        const name = localStorage.getItem('poker.name') ?? '玩家';
        const avatar = localStorage.getItem('poker.avatar') ?? '🃏';
        const token = loadAuth()?.token;
        this.send({ type: 'reconnect', code: this.roomCode, playerId: this.playerId, name, avatar, token });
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
        localStorage.setItem('poker.playerId', msg.playerId);
      } else if (msg.type === 'joined') {
        this.roomCode = msg.code;
        localStorage.setItem('poker.roomCode', msg.code);
      }
      this.lastState = msg;
      for (const l of this.listeners) l(msg);
    });
    ws.addEventListener('close', () => {
      this.emitStatus();
      if (!this.closedByUser) {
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
    const s = { connected: this.connected, playerId: this.playerId };
    for (const l of this.statusListeners) l(s);
  }

  close(): void {
    this.closedByUser = true;
    this.ws?.close();
  }

  forgetRoom(): void {
    this.roomCode = null;
    localStorage.removeItem('poker.roomCode');
  }
}

export const AVATARS = ['🀄', '🃏', '🎩', '🪄', '🦁', '🦈', '🦉', '🐢', '🦊', '🐯', '🐱', '🐶', '🐼', '🐨', '🐸', '🐵', '🤖', '👾', '😈', '👻', '🦄', '🐉'];
