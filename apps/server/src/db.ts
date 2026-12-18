import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config';

mkdirSync(dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS hands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code TEXT NOT NULL,
    hand_number INTEGER NOT NULL,
    seed INTEGER NOT NULL DEFAULT 0,
    played_at TEXT NOT NULL DEFAULT (datetime('now')),
    board TEXT NOT NULL,
    blinds_sb INTEGER NOT NULL,
    blinds_bb INTEGER NOT NULL,
    seats_json TEXT NOT NULL,
    actions_json TEXT NOT NULL,
    showdown_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_hands_room ON hands(room_code, hand_number);
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    avatar TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    nick TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '🃏',
    hands INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    net INTEGER NOT NULL DEFAULT 0,
    buyin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_users_net ON users(net DESC);
  CREATE TABLE IF NOT EXISTS stats (
    player_id TEXT NOT NULL,
    room_code TEXT NOT NULL,
    hands INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    net INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (player_id, room_code)
  );
`);
// 兼容旧库：补充 seed 列
try {
  db.exec("ALTER TABLE hands ADD COLUMN seed INTEGER NOT NULL DEFAULT 0");
} catch {
  /* 列已存在 */
}

export interface HandRecord {
  roomCode: string;
  handNumber: number;
  /** 洗牌随机种子（可复现） */
  seed: number;
  board: string[];
  blinds: { sb: number; bb: number };
  seats: unknown;
  actions: unknown;
  showdown: unknown;
}

const insertHand = db.prepare(
  'INSERT INTO hands (room_code, hand_number, seed, board, blinds_sb, blinds_bb, seats_json, actions_json, showdown_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
);

export function transaction(write: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    write();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function saveHand(r: HandRecord): void {
  insertHand.run(
    r.roomCode,
    r.handNumber,
    r.seed,
    JSON.stringify(r.board),
    r.blinds.sb,
    r.blinds.bb,
    JSON.stringify(r.seats),
    JSON.stringify(r.actions),
    JSON.stringify(r.showdown),
  );
}

const upsertStat = db.prepare(
  `INSERT INTO stats (player_id, room_code, hands, wins, net) VALUES (?, ?, 1, ?, ?)
   ON CONFLICT(player_id, room_code) DO UPDATE SET hands = hands + 1, wins = wins + excluded.wins, net = net + excluded.net`,
);

export function saveStats(roomCode: string, rows: Array<{ playerId: string; won: boolean; net: number }>): void {
  for (const r of rows) upsertStat.run(r.playerId, roomCode, r.won ? 1 : 0, Math.round(r.net));
}

export interface StatRow {
  playerId: string;
  hands: number;
  wins: number;
  net: number;
}

export function getStats(roomCode: string): StatRow[] {
  return db
    .prepare('SELECT player_id as playerId, hands, wins, net FROM stats WHERE room_code = ? ORDER BY net DESC')
    .all(roomCode) as unknown as StatRow[];
}

export interface PlayerRow {
  id: string;
  name: string;
  avatar: string;
}

export function upsertPlayer(id: string, name: string, avatar: string): void {
  db.prepare(
    `INSERT INTO players (id, name, avatar) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar`,
  ).run(id, name, avatar);
}
