import type { WebSocket } from 'ws';
import type { ClientMsg, ServerMsg } from '@poker/protocol';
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
export function sessionStats() {
  return { rooms: rooms.size, sessions: sessions.size };
}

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
  const viewers = room.boundUsers().filter(({ occupant }) => occupant.send);
  if (!viewers.length) return;
  const rows = leaderboard(50, 1);
  const total = leaderboardCount(1);
  const updatedAt = Date.now();
  for (const { occupant, userId } of viewers) {
    const me = userProfile(userId);
    const entries = rows.map((r, i) => ({ rank: i + 1, ...r, isYou: r.username === me?.username }));
    occupant.send?.({ type: 'leaderboard', entries, total, updatedAt });
    const session = sessions.get(occupant.player.id);
    if (me && session?.token && session.userId === userId) {
      occupant.send?.({ type: 'auth_ok', token: session.token, user: me });
    }
  }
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

function enterRoom(session: Session, room: Room): void {
  room.join(session.id, session.name, session.avatar);
  if (session.userId) room.bindUser(session.id, session.userId);
  session.room = room;
  send(session.ws, {
    type: 'joined', roomId: room.id, code: room.code,
    playerId: session.id, resumeKey: room.resumeKeyFor(session.id),
  });
  room.attach(session.id, (msg) => send(session.ws, msg));
}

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
        if (msg.token && !msg.username) {
          send(session.ws, { type: 'auth_fail', message: '登录已过期，请重新登录' });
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
      enterRoom(session, createRoom());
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
      enterRoom(session, room);
      return;
    }
    case 'reconnect': {
      const room = rooms.get(String(msg.code ?? '').trim().toUpperCase());
      const token = session.token ?? msg.token;
      const user = userByToken(token);
      // 在校验成功之前，不改变新旧连接、账号或房间中的任何状态。
      if (session.room || !room || !room.canResume(msg.playerId, msg.resumeKey, user?.id ?? null)) {
        send(session.ws, { type: 'reconnect_failed', message: '无法恢复座位，请重新加入房间' });
        return;
      }
      const old = sessions.get(msg.playerId);
      sessions.delete(session.id);
      session.id = msg.playerId;
      session.room = room;
      session.token = user ? token! : null;
      session.userId = user?.id ?? null;
      session.name = user?.nick ?? sanitizeName(msg.name);
      session.avatar = user?.avatar ?? sanitizeAvatar(msg.avatar);
      sessions.set(session.id, session);
      if (old && old !== session) {
        const ws = old.ws;
        old.ws = null;
        old.room = null;
        ws?.close(4001, '该身份已在别处重连');
      }
      send(session.ws, { type: 'your_id', playerId: session.id });
      room.attach(session.id, (m) => send(session.ws, m));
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
      if (session.room?.host !== session.id) return err(session, '只有房主可以添加机器人');
      session.room.addBot(typeof msg.seat === 'number' ? msg.seat : -1, msg.style ?? 'tag', msg.difficulty ?? 'normal');
      return;
    }
    case 'remove_bot': {
      if (session.room?.host !== session.id) return err(session, '只有房主可以移除机器人');
      if (!Number.isInteger(msg.seat)) return err(session, '座位无效');
      session.room.removeBot(msg.seat);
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
  if (!session.ws || sessions.get(session.id) !== session) return;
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
  if (sessions.get(session.id) !== session) return;
  session.ws = null;
  session.alive = false;
  if (session.room) {
    session.room.detach(session.id);
    session.room = null;
  }
  sessions.delete(session.id);
}

export function openSession(ws: WebSocket): void {
  const session: Session = { id: newId(), ws, name: '玩家', avatar: '🃏', room: null, alive: true, token: null, userId: null };
  sessions.set(session.id, session);
  ws.on('message', (raw) => onMessage(session, raw));
  ws.on('pong', () => (session.alive = true));
  ws.on('close', () => onClose(session));
  ws.on('error', (e) => console.warn('[ws] error:', e.message));
  send(ws, { type: 'your_id', playerId: session.id });
}

// 只探测当前持有座位或大厅身份的连接。
export function heartbeat(): void {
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
}
