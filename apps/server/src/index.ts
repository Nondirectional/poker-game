import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ClientMsg, ServerMsg } from '@poker/protocol';
import { config, lanAddresses, llmEnabled } from './config';
import { Room, randomCode } from './room';
import { leaderboard, leaderboardCount, loginOrRegister, logout as authLogout, renameUser, userByToken, userProfile } from './auth';
import { isUserFacing } from './errors';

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
  /** 已登录账号的 token 与 user id；游客为 null */
  token: string | null;
  userId: string | null;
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

/** 推送排行榜给房间内所有已登录玩家 */
function pushLeaderboard(room: Room): void {
  const seen = new Set<string>();
  for (const { occupant, userId } of room.boundUsers()) {
    if (!occupant.send || seen.has(userId)) continue;
    seen.add(userId);
    occupant.send(buildLeaderboardMsg(userId));
  }
}

function buildLeaderboardMsg(viewerUserId: string | null): ServerMsg {
  const me = viewerUserId ? userProfile(viewerUserId) : null;
  const entries = leaderboard(50, 1).map((r, i) => ({
    rank: i + 1,
    ...r,
    isYou: me !== null && r.username === me.username,
  }));
  return { type: 'leaderboard', entries, total: leaderboardCount(1), updatedAt: Date.now() };
}

function createRoom(): Room {
  for (;;) {
    const code = randomCode(6);
    if (!rooms.has(code)) {
      const room = new Room(code, code, (r) => {
        rooms.delete(r.code);
        room.dispose();
      });
      room.onSettle = () => pushLeaderboard(room);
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
    case 'login': {
      try {
        let user = session.userId ? userByToken(session.token) : null;
        if (!user && typeof msg.token === 'string' && msg.token) {
          // 重连：用持久化的 token 恢复登录态
          user = userByToken(msg.token);
          if (user) {
            session.token = msg.token;
            session.userId = user.id;
            session.name = user.nick;
            session.avatar = user.avatar;
            if (session.room) session.room.bindUser(session.id, user.id);
          }
        }
        if (user) {
          // 已登录：直接复用，不改密码；若带了新的昵称/头像则同步
          const nick = typeof msg.nick === 'string' ? sanitizeName(msg.nick) : null;
          const avatar = typeof msg.avatar === 'string' ? sanitizeAvatar(msg.avatar) : null;
          if (nick || avatar) {
            renameUser(user.id, nick ?? user.nick, avatar ?? user.avatar);
            session.name = nick ?? user.nick;
            session.avatar = avatar ?? user.avatar;
            if (session.room) session.room.renamePlayer(session.id, session.name, session.avatar);
          }
          send(session.ws, { type: 'auth_ok', token: session.token!, user: userProfile(user.id) });
          if (session.room) pushLeaderboard(session.room);
          return;
        }
        const { token, user: u } = loginOrRegister(msg.username, msg.password, sanitizeName(msg.nick), sanitizeAvatar(msg.avatar));
        session.token = token;
        session.userId = u.id;
        session.name = u.nick;
        session.avatar = u.avatar;
        if (session.room) {
          session.room.bindUser(session.id, u.id);
          session.room.renamePlayer(session.id, u.nick, u.avatar);
        }
        send(session.ws, { type: 'auth_ok', token, user: userProfile(u.id) });
        if (session.room) pushLeaderboard(session.room);
      } catch (e) {
        // 登录失败用 auth_fail 而不是通用 error，前端区分展示
        send(session.ws, { type: 'auth_fail', message: isUserFacing(e) ? e.message : '服务器内部错误' });
      }
      return;
    }
    case 'logout': {
      if (session.token) authLogout(session.token);
      session.token = null;
      session.userId = null;
      if (session.room) session.room.bindUser(session.id, null);
      send(session.ws, { type: 'auth_ok', token: '', user: null });
      return;
    }
    case 'create_room': {
      session.name = session.userId ? session.name : sanitizeName(msg.name);
      session.avatar = session.userId ? session.avatar : sanitizeAvatar(msg.avatar);
      if (session.room) {
        session.room.leave(session.id);
        session.room = null;
      }
      const room = createRoom();
      room.join(session.id, session.name, session.avatar);
      if (session.userId) room.bindUser(session.id, session.userId);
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
      room.join(session.id, session.name, session.avatar);
      if (session.userId) room.bindUser(session.id, session.userId);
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
      // 重连时用 token 恢复登录态
      const tok = typeof msg.token === 'string' ? msg.token : null;
      const u = tok ? userByToken(tok) : null;
      if (u) {
        session.token = tok;
        session.userId = u.id;
        session.name = u.nick;
        session.avatar = u.avatar;
      }
      try {
        room.attach(msg.playerId, (m) => send(session.ws, m));
      } catch {
        err(session, '无法重连：座位已释放');
        return;
      }
      if (session.userId) room.bindUser(msg.playerId, session.userId);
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
      session.room.sit(session.id, typeof msg.seat === 'number' ? msg.seat : -1);
      return;
    }
    case 'stand_up': {
      if (!session.room) return err(session, '请先加入房间');
      session.room.standUp(session.id);
      return;
    }
    case 'leave_seat': {
      if (!session.room) return;
      session.room.leave(session.id);
      session.room = null;
      return;
    }
    case 'rebuy': {
      session.room?.rebuy(session.id, typeof msg.amount === 'number' ? msg.amount : undefined);
      return;
    }
    case 'act': {
      session.room?.act(session.id, msg.move);
      return;
    }
    case 'start_hand': {
      // 协议消息名保留 start_hand，语义是「我已准备好，所有人准备后开下一手」
      session.room?.ready(session.id);
      return;
    }
    case 'add_bot': {
      session.room?.addBot(typeof msg.seat === 'number' ? msg.seat : -1, msg.style ?? 'tag', msg.difficulty ?? 'normal');
      return;
    }
    case 'remove_bot': {
      session.room?.removeBot(msg.seat);
      return;
    }
    case 'set_blinds': {
      session.room?.setBlinds(session.id, msg.sb, msg.bb);
      return;
    }
    case 'chat': {
      if (!session.room) return;
      session.room.chat(session.id, String(msg.text ?? ''));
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
    // 业务层用 UserFacingError 表达校验失败：消息原文回给客户端（toast），不当成程序 bug
    if (isUserFacing(e)) {
      err(session, e.message);
      return;
    }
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
  if (urlPath === '/api/leaderboard') {
    const rows = leaderboard(50, 1).map((r, i) => ({ rank: i + 1, username: r.username, nick: r.nick, avatar: r.avatar, hands: r.hands, wins: r.wins, net: r.net }));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ entries: rows, total: leaderboardCount(1) }));
    return;
  }
  if (urlPath === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, sessions: sessions.size, llm: llmEnabled() }));
    return;
  }
  // 给前端展示“怎么把房间地址分享给朋友”用
  if (urlPath === '/api/info') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ port: PORT, lan: lanAddresses(), maxSeats: config.maxSeats, startingStack: config.startingStack }));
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
    const session: Session = { id: newId(), ws, name: '玩家', avatar: '🃏', room: null, alive: true, token: null, userId: null };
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
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✘ 端口 ${PORT} 已被占用。\n`
      + `    可能是上一次的 pnpm dev / pnpm start 还在运行，先结束它再启动：\n`
      + `      lsof -nP -iTCP:${PORT} -sTCP:LISTEN        # 查看占用进程\n`
      + `      kill $(lsof -tnP -iTCP:${PORT} -sTCP:LISTEN)  # 结束它\n`
      + `    或者换一个端口：PORT=8789 pnpm dev\n`);
  } else {
    console.error('服务器错误：', err);
  }
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const llmOk = llmEnabled();
  console.log('');
  console.log('  🂡 德州扑克服务器已启动');
  console.log(`  本机:   http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  局域网: http://${a}:${PORT}`);
  console.log(`  LLM:    ${llmOk ? config.llm.model + ' ✓' : '未配置（机器人将仅使用规则型决策）'}`);
  console.log(`  前端:   ${existsSync(join(WEB_DIST, 'index.html')) ? '已构建 ✓' : '未构建（开发模式请用 pnpm dev）'}`);
  console.log('');
});
