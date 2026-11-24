import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ClientMsg, ServerMsg } from '@poker/protocol';
import { config, lanAddresses } from './config';
import { Room, randomCode } from './room';

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

interface Session {
  id: string;
  ws: WebSocket | null;
  name: string;
  avatar: string;
  room: Room | null;
  alive: boolean;
}

const sessions = new Map<string, Session>();
const rooms = new Map<string, Room>();
const wsSession = new WeakMap<WebSocket, Session>();

const AVATARS = new Set(['🀄', '🃏', '🎩', '🪄', '🦁', '🦈', '🦉', '🐢', '🦊', '🐯', '🐱', '🐶', '🐼', '🐨', '🐸', '🐵', '🤖', '👾', '😈', '👻', '🦄', '🐉']);

function send(ws: WebSocket | null, msg: ServerMsg): void {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function err(session: Session, message: string): void {
  send(session.ws, { type: 'error', message });
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return '玩家';
  const s = raw.trim().replace(/[\u0000-\u001f<>]/g, '').slice(0, 12);
  return s || '玩家';
}

function sanitizeAvatar(raw: unknown): string {
  if (typeof raw === 'string' && AVATARS.has(raw)) return raw;
  return '🃏';
}

function newId(): string {
  return 'p_' + randomCode(10);
}

// ---------------------------------------------------------------------------
// 房间管理
// ---------------------------------------------------------------------------

function createRoom(): Room {
  for (;;) {
    const code = randomCode(6);
    if (!rooms.has(code)) {
      const room = new Room(code, code, (r) => {
        rooms.delete(r.code);
        room.dispose();
      });
      rooms.set(code, room);
      return room;
    }
  }
}

// ---------------------------------------------------------------------------
// 消息处理
// ---------------------------------------------------------------------------

async function handle(session: Session, msg: ClientMsg): Promise<void> {
  switch (msg.type) {
    case 'create_room': {
      session.name = sanitizeName(msg.name);
      session.avatar = sanitizeAvatar(msg.avatar);
      if (session.room) {
        session.room.leave(session.id);
        session.room = null;
      }
      const room = createRoom();
      room.join(session.id, session.name, session.avatar);
      room.attach(session.id, (m) => send(session.ws, m));
      session.room = room;
      send(session.ws, { type: 'joined', roomId: room.id, code: room.code, playerId: session.id });
      send(session.ws, { type: 'room_state', room: room.roomState() });
      return;
    }
    case 'join_room': {
      session.name = sanitizeName(msg.name);
      session.avatar = sanitizeAvatar(msg.avatar);
      const code = String(msg.code ?? '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        err(session, '房间不存在');
        return;
      }
      if (session.room && session.room !== room) {
        session.room.leave(session.id);
        session.room = null;
      }
      try {
        room.join(session.id, session.name, session.avatar);
      } catch (e) {
        err(session, (e as Error).message);
        return;
      }
      room.attach(session.id, (m) => send(session.ws, m));
      session.room = room;
      send(session.ws, { type: 'joined', roomId: room.id, code: room.code, playerId: session.id });
      send(session.ws, { type: 'room_state', room: room.roomState() });
      const gs = room.gameState(session.id);
      if (gs) send(session.ws, { type: 'game_state', state: gs });
      return;
    }
    case 'reconnect': {
      const code = String(msg.code ?? '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room || !msg.playerId) {
        err(session, '无法重连');
        return;
      }
      session.id = msg.playerId;
      session.name = sanitizeName(msg.name);
      session.avatar = sanitizeAvatar(msg.avatar);
      try {
        room.attach(msg.playerId, (m) => send(session.ws, m));
      } catch {
        err(session, '无法重连：座位已释放');
        return;
      }
      // 同一身份的旧连接（如重复标签页）踢掉，避免两个 socket 同时收消息
      const old = sessions.get(msg.playerId);
      if (old && old !== session && old.ws) {
        try { old.ws.close(4001, '该身份已在别处重连'); } catch { /* ignore */ }
        old.ws = null;
        old.room = null;
      }
      sessions.delete(msg.playerId);
      send(session.ws, { type: 'your_id', playerId: msg.playerId });
      send(session.ws, { type: 'room_state', room: room.roomState() });
      const gs = room.gameState(msg.playerId);
      if (gs) send(session.ws, { type: 'game_state', state: gs });
      return;
    }
    case 'sit': {
      if (!session.room) return err(session, '请先加入房间');
      try {
        session.room.sit(session.id, typeof msg.seat === 'number' ? msg.seat : -1);
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'stand_up': {
      session.room?.standUp(session.id);
      return;
    }
    case 'leave_seat': {
      session.room?.leave(session.id);
      session.room = null;
      return;
    }
    case 'rebuy': {
      try {
        session.room?.rebuy(session.id);
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'act': {
      try {
        session.room?.act(session.id, msg.move);
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'start_hand': {
      try {
        session.room?.startHand(session.id);
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'add_bot': {
      try {
        session.room?.addBot(typeof msg.seat === 'number' ? msg.seat : -1, msg.style ?? 'tag', msg.difficulty ?? 'normal');
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'remove_bot': {
      try {
        session.room?.removeBot(msg.seat);
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'set_blinds': {
      try {
        session.room?.setBlinds(session.id, msg.sb, msg.bb);
      } catch (e) {
        err(session, (e as Error).message);
      }
      return;
    }
    case 'chat': {
      session.room?.chat(session.id, String(msg.text ?? ''));
      return;
    }
    case 'ping': {
      send(session.ws, { type: 'pong', t: msg.t });
      return;
    }
    default:
      return;
  }
}

function onMessage(session: Session, raw: unknown): void {
  if (typeof raw !== 'string' && !(raw instanceof Buffer)) return;
  let msg: ClientMsg;
  try {
    msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) as ClientMsg;
  } catch {
    console.warn('[ws] 非法 JSON，已忽略');
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') {
    console.warn('[ws] 消息缺少 type，已忽略');
    return;
  }
  void handle(session, msg).catch((e) => {
    console.error('[ws] 处理消息出错:', e);
    err(session, '服务器内部错误');
  });
}

function onClose(session: Session): void {
  session.ws = null;
  session.alive = false;
  if (session.room) {
    session.room.detach(session.id);
    session.room = null;
  }
  sessions.delete(session.id);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

const WEB_DIST = resolve(import.meta.dirname, '../../web/dist');

function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  if (urlPath === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, sessions: sessions.size, llm: !!config.llm.apiKey && config.llm.apiKey !== 'replace-me' }));
    return;
  }
  let filePath = normalize(join(WEB_DIST, urlPath));
  if (!filePath.startsWith(WEB_DIST)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    // SPA 回退
    filePath = join(WEB_DIST, 'index.html');
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('前端尚未构建：请运行 pnpm --filter @poker/web build，或使用 pnpm dev 进行开发。');
    return;
  }
  const ext = extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  res.end(readFileSync(filePath));
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const server = createServer((req, res) => {
  try {
    serveStatic(req, res);
  } catch (e) {
    console.error('[http]', e);
    res.writeHead(500);
    res.end();
  }
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    const session: Session = { id: newId(), ws, name: '玩家', avatar: '🃏', room: null, alive: true };
    wsSession.set(ws, session);
    sessions.set(session.id, session);
    ws.on('message', (raw) => onMessage(session, raw));
    ws.on('pong', () => (session.alive = true));
    ws.on('close', () => onClose(session));
    ws.on('error', (e) => console.warn('[ws] error:', e.message));
    send(ws, { type: 'your_id', playerId: session.id });
  });
});

// 心跳：清理死连接
const heartbeat = setInterval(() => {
  for (const session of sessions.values()) {
    const ws = session.ws;
    if (!ws) continue;
    if (!session.alive) {
      ws.terminate();
      continue;
    }
    session.alive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, 15_000);
heartbeat.unref();

server.on('close', () => clearInterval(heartbeat));

const PORT = config.port;
server.listen(PORT, '0.0.0.0', () => {
  const llmOk = !!config.llm.apiKey && config.llm.apiKey !== 'replace-me';
  console.log('');
  console.log('  🂡 德州扑克服务器已启动');
  console.log(`  本机:   http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  局域网: http://${a}:${PORT}`);
  console.log(`  LLM:    ${llmOk ? config.llm.model + ' ✓' : '未配置（机器人将仅使用规则型决策）'}`);
  console.log(`  前端:   ${existsSync(join(WEB_DIST, 'index.html')) ? '已构建 ✓' : '未构建（开发模式请用 pnpm dev）'}`);
  console.log('');
});
