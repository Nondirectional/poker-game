import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { db } from './db';
import { UserFacingError } from './errors';

/**
 * 极简账号系统：
 * - 用户名（2–16 位，字母/数字/下划线/中文）+ 密码（≥3 位）
 * - 密码以 sha256(salt + password) 形式存储；登录成功后签发 token（内存保存，服务重启后需重新登录）
 * - 不做找回、不做限流以外的复杂功能，定位为"朋友之间的小圈子账号"
 */
export interface UserRow {
  id: string;
  username: string;
  nick: string;
  avatar: string;
  hands: number;
  wins: number;
  net: number;
  buyin: number;
  created_at: string;
}

export interface AuthUser {
  id: string;
  username: string;
  nick: string;
  avatar: string;
}

const USERNAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9_]{2,16}$/;
const MIN_PASS = 3;
const MAX_PASS = 64;

/** token → userId */
const tokens = new Map<string, string>();
/** userId → token（同一账号重复登录时复用旧 token，便于多标签页） */
const userTokens = new Map<string, string>();

function hashPassword(salt: string, password: string): string {
  return createHash('sha256').update(salt + ':' + password).digest('hex');
}

function normalizeUsername(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function validUsername(u: string): boolean {
  return USERNAME_RE.test(u);
}

/** 登录或注册。返回 token 与用户资料；失败抛错 */
export function loginOrRegister(rawUsername: unknown, rawPassword: unknown, nick: string, avatar: string): { token: string; user: AuthUser } {
  const username = normalizeUsername(rawUsername);
  const password = typeof rawPassword === 'string' ? rawPassword : '';
  if (!validUsername(username)) throw new UserFacingError('用户名需为 2–16 位字母、数字、下划线或中文');
  if (password.length < MIN_PASS || password.length > MAX_PASS) throw new UserFacingError(`密码至少 ${MIN_PASS} 位`);
  const row = db.prepare('SELECT id, username, pass_hash, salt FROM users WHERE username = ?').get(username) as
    | { id: string; pass_hash: string; salt: string }
    | undefined;
  if (row) {
    const expect = Buffer.from(row.pass_hash, 'hex');
    const actual = Buffer.from(hashPassword(row.salt, password), 'hex');
    if (expect.length !== actual.length || !timingSafeEqual(expect, actual)) throw new UserFacingError('用户名或密码错误');
    // 昵称/头像以账号里保存的为准，不被本机游客设置覆盖（改名走 login+token 的 renameUser 路径）
    const prof = db.prepare('SELECT nick, avatar FROM users WHERE id = ?').get(row.id) as { nick: string; avatar: string };
    const token = userTokens.get(row.id) ?? randomBytes(24).toString('hex');
    tokens.set(token, row.id);
    userTokens.set(row.id, token);
    db.prepare("UPDATE users SET last_seen = datetime('now') WHERE id = ?").run(row.id);
    return { token, user: { id: row.id, username, nick: prof.nick, avatar: prof.avatar } };
  }
  // 注册
  const salt = randomBytes(12).toString('hex');
  const id = 'u_' + randomBytes(8).toString('hex');
  db.prepare('INSERT INTO users (id, username, pass_hash, salt, nick, avatar) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    username,
    hashPassword(salt, password),
    salt,
    nick,
    avatar,
  );
  const token = randomBytes(24).toString('hex');
  tokens.set(token, id);
  userTokens.set(id, token);
  return { token, user: { id, username, nick, avatar } };
}

/** 用 token 换用户；无效返回 null */
export function userByToken(token: unknown): AuthUser | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  const id = tokens.get(token);
  if (!id) return null;
  const row = db.prepare('SELECT id, username, nick, avatar FROM users WHERE id = ?').get(id) as AuthUser | undefined;
  return row ?? null;
}

export function logout(token: unknown): void {
  if (typeof token !== 'string') return;
  const id = tokens.get(token);
  tokens.delete(token);
  if (id && userTokens.get(id) === token) userTokens.delete(id);
}

export function userProfile(id: string): UserProfileLite | null {
  const row = db
    .prepare('SELECT id, username, nick, avatar, hands, wins, net, buyin, created_at as createdAt FROM users WHERE id = ?')
    .get(id) as UserProfileLite | undefined;
  return row ?? null;
}

export interface UserProfileLite {
  id: string;
  username: string;
  nick: string;
  avatar: string;
  hands: number;
  wins: number;
  net: number;
  buyin: number;
  createdAt: string;
}

export interface LeaderboardRow {
  username: string;
  nick: string;
  avatar: string;
  hands: number;
  wins: number;
  net: number;
}

/** 排行榜：按累计净盈亏降序；只统计玩过至少 minHands 手的账号 */
export function leaderboard(limit = 50, minHands = 1): LeaderboardRow[] {
  return db
    .prepare('SELECT username, nick, avatar, hands, wins, net FROM users WHERE hands >= ? ORDER BY net DESC, hands ASC LIMIT ?')
    .all(minHands, Math.max(1, Math.min(200, limit))) as unknown as LeaderboardRow[];
}

export function leaderboardCount(minHands = 1): number {
  const row = db.prepare('SELECT COUNT(*) as n FROM users WHERE hands >= ?').get(minHands) as { n: number };
  return row.n;
}

/** 我的名次（按 net 降序的 1-based 名次） */
export function myRank(id: string, minHands = 1): number | null {
  const me = db.prepare('SELECT net, hands FROM users WHERE id = ?').get(id) as { net: number; hands: number } | undefined;
  if (!me || me.hands < minHands) return null;
  const row = db.prepare('SELECT COUNT(*) as n FROM users WHERE hands >= ? AND (net > ? OR (net = ? AND hands < ?))').get(minHands, me.net, me.net, me.hands) as { n: number };
  return row.n + 1;
}

/**
 * 记录一局内所有真人的结果：hands+1；赢了任意池记 wins+1；net 累加本手盈亏。
 * 调用方需保证 net = 本手结束筹码 - 本手开始筹码（含补码期间的变化则由调用方剔除）。
 */
export function recordHandResults(rows: Array<{ userId: string; won: boolean; net: number }>): void {
  const stmt = db.prepare(
    "UPDATE users SET hands = hands + 1, wins = wins + ?, net = net + ?, last_seen = datetime('now') WHERE id = ?",
  );
  for (const r of rows) stmt.run(r.won ? 1 : 0, Math.round(r.net), r.userId);
}

export function addBuyin(userId: string, amount: number): void {
  if (amount <= 0) return;
  db.prepare('UPDATE users SET buyin = buyin + ? WHERE id = ?').run(Math.round(amount), userId);
}

export function renameUser(id: string, nick: string, avatar: string): void {
  db.prepare('UPDATE users SET nick = ?, avatar = ? WHERE id = ?').run(nick, avatar, id);
}
