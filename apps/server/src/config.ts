import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 读取 .env（不引入 dotenv 依赖） */
function loadDotenv(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolve(here, '../../.env'), resolve(here, '../../../.env'), resolve(process.cwd(), '.env')]) {
    if (existsSync(candidate)) {
      for (const line of readFileSync(candidate, 'utf8').split('\n')) {
        const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
        if (!m) continue;
        if (process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
      }
      return;
    }
  }
}

loadDotenv();

function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: int('PORT', 8787),
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? 'http://127.0.0.1:3425/v1',
    apiKey: process.env.LLM_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? 'remote-magpie/auto/glm-5.3-flash',
    timeoutMs: int('LLM_TIMEOUT_MS', 45_000),
    maxTokens: int('LLM_MAX_TOKENS', 2000),
    maxParallel: int('LLM_MAX_PARALLEL', 3),
  },
  dbPath: process.env.DB_PATH ?? resolve(process.cwd(), 'data/poker.db'),
  startingStack: int('STARTING_STACK', 2000),
  maxSeats: 9,
  actionTimeoutSec: int('ACTION_TIMEOUT_SEC', 60),
  /** 断线玩家轮到时的自动行动等待（秒） */
  disconnectedActionSec: int('DISCONNECTED_ACTION_SEC', 5),
  botThinkMinMs: int('BOT_THINK_MIN_MS', 900),
  botThinkMaxMs: int('BOT_THINK_MAX_MS', 2600),
};

/** 本机局域网 IP（用于在终端打印加入地址） */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}
