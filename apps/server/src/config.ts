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

const entryTimeout = int('EASTER_EGG_TIMEOUT_MS', 8000);

/** LLM 是否可用：有 key，或显式声明服务不鉴权 */
export function llmEnabled(): boolean {
  const k = config.llm.apiKey.trim();
  return !!config.llm.model && ((k.length > 0 && k !== 'replace-me') || config.llm.noAuth);
}

export const config = {
  port: int('PORT', 8787),
  entry: {
    password: process.env.EASTER_EGG_PASSWORD || 'tingchao',
    timeoutMs: Number.isSafeInteger(entryTimeout) && entryTimeout > 0 && entryTimeout <= 2_147_483_647
      ? entryTimeout : 8000,
  },
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? 'http://10.100.10.21:40002/v1',
    apiKey: process.env.LLM_API_KEY ?? '',
    /** 本地 vLLM 等服务不鉴权时设为 1，apiKey 为空也启用 LLM */
    noAuth: process.env.LLM_NO_AUTH === '1' || process.env.LLM_NO_AUTH === 'true',
    model: process.env.LLM_MODEL ?? 'qwen3.8-27b',
    timeoutMs: int('LLM_TIMEOUT_MS', 45_000),
    maxTokens: int('LLM_MAX_TOKENS', 2000),
    maxParallel: int('LLM_MAX_PARALLEL', 3),
    /** 是否开启模型的思考模式（qwen3 的 enable_thinking）。三档难度均默认开启，LLM_THINKING=0 可全局关闭 */
    thinking: process.env.LLM_THINKING !== '0',
    /** 每档难度的思考预算：maxTokens 是"推理 + 输出"的总预算，越难思考越深 */
    profile: {
      easy: {
        maxTokens: int('LLM_EASY_MAX_TOKENS', 90),
        timeoutMs: int('LLM_EASY_TIMEOUT_MS', 15_000),
        temperature: Number(process.env.LLM_EASY_TEMPERATURE ?? 1.0),
      },
      normal: {
        maxTokens: int('LLM_NORMAL_MAX_TOKENS', 200),
        timeoutMs: int('LLM_NORMAL_TIMEOUT_MS', 25_000),
        temperature: Number(process.env.LLM_NORMAL_TEMPERATURE ?? 0.9),
      },
      hard: {
        maxTokens: int('LLM_HARD_MAX_TOKENS', 420),
        timeoutMs: int('LLM_HARD_TIMEOUT_MS', 40_000),
        temperature: Number(process.env.LLM_HARD_TEMPERATURE ?? 0.75),
      },
    } as Record<'easy' | 'normal' | 'hard', { maxTokens: number; timeoutMs: number; temperature: number }>,
  },
  /** 思考模式的默认值：三档难度都默认开启（可用 LLM_THINKING=0 全局关闭） */
  dbPath: process.env.DB_PATH ?? resolve(process.cwd(), 'data/poker.db'),
  llmThinkingDefault: process.env.LLM_THINKING !== '0',
  startingStack: int('STARTING_STACK', 2000),
  /** 重新买入：单次最小 / 最大金额。0 = 自动（最小 1 个大盲、最大 = 起始筹码 ×5） */
  rebuyMin: int('REBUY_MIN', 0),
  rebuyMax: int('REBUY_MAX', 0),
  maxSeats: 9,
  actionTimeoutSec: int('ACTION_TIMEOUT_SEC', 60),
  /** 断线玩家轮到时的自动行动等待（秒） */
  disconnectedActionSec: int('DISCONNECTED_ACTION_SEC', 5),
  /** 打印机器人每一次决策（来源/胜率/动作/耗时），调试用 */
  logBots: process.env.BOT_LOG === '1',
  botThinkMinMs: int('BOT_THINK_MIN_MS', 400),
  botThinkMaxMs: int('BOT_THINK_MAX_MS', 1000),
};

/** 本机局域网 IP（用于在终端打印加入地址） */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  // 家用路由常见的 192.168.x 排前面，虚拟机 / VPN 的网段排后面
  const score = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.0.') || ip.startsWith('10.1.')) return 1;
    if (ip.startsWith('172.')) return 2;
    return 3;
  };
  return out.sort((a, b) => score(a) - score(b));
}
