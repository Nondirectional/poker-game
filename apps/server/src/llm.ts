import type { BotStyle, BotDifficulty, PlayerMove } from '@poker/protocol';
import { config, llmEnabled } from './config';
import type { DecisionContext } from './bot';

const STYLE_PROMPT: Record<BotStyle, string> = {
  tag: '你是一名稳健的紧凶（TAG）玩家：入局范围紧，但入局后下注坚决；很少跟注到底，喜欢用加注施加压力。',
  lag: '你是一名灵活的松凶（LAG）玩家：入局范围宽，频繁加注和反击，会用诈唬，但不傻。',
  'calling-station': '你是一名跟注站：很难弃牌，偏好跟注而不是加注；只有超强牌才加注。',
  maniac: '你是一名疯子：几乎每手都加注，喜欢全下施压，享受混乱。',
};

const DIFF_PROMPT: Record<BotDifficulty, string> = {
  easy: '水平：简单。你经常做出次优决定，偶尔弃掉好牌、跟注明显打不过的牌。',
  normal: '水平：一般。你能做出合理决定，但不算精确。',
  hard: '水平：困难。你是专家：精于底池赔率、位置、范围分析和下注尺度；极少犯错。',
};

const POSITION_NOTE: Record<string, string> = {
  early: '前期位置（UTG）',
  middle: '中期位置',
  late: '后期位置（CO）',
  btn: '按钮位',
  sb: '小盲',
  bb: '大盲',
};

export interface LlmResult {
  move: PlayerMove;
  say: string | null;
  reasoning: string | null;
  latencyMs: number;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null }; finish_reason?: string }>;
  error?: { message?: string };
}

class Semaphore {
  private queue: Array<() => void> = [];
  private permits: number;
  constructor(permits: number) {
    this.permits = permits;
  }
  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits--;
      return () => this.release();
    }
    await new Promise<void>((res) => this.queue.push(res));
    this.permits--;
    return () => this.release();
  }
  private release(): void {
    this.permits++;
    const next = this.queue.shift();
    if (next) next();
  }
}

const llmSem = new Semaphore(config.llm.maxParallel);

export function buildPrompt(ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty, equity: number): { system: string; user: string } {
  const legal: string[] = [];
  if (ctx.canCheck) legal.push('check');
  if (ctx.toCall > 0) legal.push(`call (需 ${ctx.toCall})`);
  if (ctx.currentBet === 0 && ctx.stack > 0) legal.push(`bet (本街总额 ${ctx.minRaiseTo}..${ctx.maxRaiseTo})`);
  if (ctx.currentBet > 0 && ctx.maxRaiseTo > ctx.currentBet) legal.push(`raise to (本街总额 ${ctx.minRaiseTo}..${ctx.maxRaiseTo})`);
  legal.push('fold');

  const system = [
    STYLE_PROMPT[style],
    DIFF_PROMPT[difficulty],
    '你在玩无限注德州扑克。每次决策只输出一个 JSON 对象，不要输出其他文字：',
    '{"action":"fold|check|call|bet|raise|allin","amount":<number>,"say":"<不超过12字的中文牌桌发言，可为空>","reason":"<不超过30字的中文理由>"}',
    '规则：amount 仅在 bet/raise 时填写，表示“本街下注总额”，必须在合法范围内；面对下注且未匹配时不能 check；无需跟注时不要 fold。',
    '发言规则：say 是说给桌上其他人听的牌桌闲聊（例如"跟注看看""这手让你"），',
    '绝对不能透露或暗示你的手牌：不要说出任何点数、花色、牌型（如 A、K、黑桃、一对、同花、AK、AA 等），也不要提胜率数字。',
  ].join('\n');

  const user = [
    `手牌: ${ctx.hole[0]} ${ctx.hole[1]} (${ctx.handLabel})`,
    `公共牌: ${ctx.board.length ? ctx.board.join(' ') : '（翻牌前）'}`,
    `街: ${ctx.street}；位置: ${POSITION_NOTE[ctx.position] ?? ctx.position}`,
    `底池: ${ctx.pot}；需跟注: ${ctx.toCall}；当前注: ${ctx.currentBet}；你的筹码: ${ctx.stack}；本手已投入: ${ctx.committed}`,
    `对手: ${ctx.opponentsInHand} 人在局 / 共 ${ctx.opponents} 人；${ctx.opponentStyles}`,
    `蒙特卡洛估算胜率（对随机手牌）: ${(equity * 100).toFixed(0)}%`,
    `本手行动: ${ctx.history || '（无）'}`,
    `合法动作: ${legal.join(' | ')}`,
  ].join('\n');
  return { system, user };
}

const SUIT_WORDS = ['黑桃', '红桃', '红心', '方块', '梅花', '草花', '♠', '♥', '♦', '♣', 'spade', 'heart', 'diamond', 'club'];
const RANK_WORDS: Record<string, string[]> = {
  A: ['A', 'ace', '尖', '幺'],
  K: ['K', 'king', '老K'],
  Q: ['Q', 'queen', '皇后', '圈'],
  J: ['J', 'jack', '钩'],
  T: ['T', '10', '十'],
  '9': ['9', '九'],
  '8': ['8', '八'],
  '7': ['7', '七'],
  '6': ['6', '六'],
  '5': ['5', '五'],
  '4': ['4', '四'],
  '3': ['3', '三'],
  '2': ['2', '二'],
};
const HAND_WORDS = ['一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺', '高牌', '口袋', '对子', 'pair', 'flush', 'straight', 'set', 'overpair', '顶对', '超对', '听牌', '两高', '高张', '大牌', '强牌', '好牌', 'nuts'];

/**
 * 牌桌发言过滤：摊牌前不能出现任何可能暴露手牌的内容。
 * 返回 null 表示这句话不该发出去。
 */
export function sanitizeSay(text: string | null | undefined, hole: readonly string[], revealed: boolean): string | null {
  if (!text) return null;
  const t = text.trim().slice(0, 40);
  if (!t) return null;
  if (revealed) return t;
  const lower = t.toLowerCase();
  // 任何花色词 / 牌型词：直接丢弃
  if (SUIT_WORDS.some((w) => lower.includes(w.toLowerCase()))) return null;
  // "As" / "Kd" / "Th" 这类点数+花色字母的牌面写法
  if (/(^|[^a-z0-9])[akqjt2-9][shdc]([^a-z0-9]|$)/.test(lower)) return null;
  if (HAND_WORDS.some((w) => lower.includes(w.toLowerCase()))) return null;
  // 自己手牌的点数（如拿着 AK 时说 "AK" / "A" / "K 高"）：丢弃
  const ranks = hole.map((c) => c[0]!.toUpperCase());
  for (const r of ranks) {
    for (const w of RANK_WORDS[r] ?? []) {
      const re = new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`, 'i');
      if (re.test(t)) return null;
    }
  }
  // 任意两张牌的简称（AK / KQ / JJ ...）：丢弃
  if (/(^|[^a-z])([AKQJT2-9])([AKQJT2-9])(s|o)?([^a-z0-9]|$)/i.test(t)) return null;
  // 胜率/百分比数字
  if (/\d{2,3}\s*%|胜率|概率/.test(t)) return null;
  return t;
}

export function parseLlmJson(text: string): { action?: string; amount?: number; say?: string; reason?: string } | null {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  if (fence) t = fence[1]!.trim();
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try {
    return JSON.parse(t.slice(first, last + 1)) as ReturnType<typeof parseLlmJson>;
  } catch {
    return null;
  }
}

/** 把 LLM 输出转成合法 PlayerMove；不合法返回 null */
export function coerceMove(parsed: { action?: string; amount?: number }, ctx: DecisionContext): PlayerMove | null {
  const a = (parsed.action ?? '').toLowerCase().trim();
  const amt = typeof parsed.amount === 'number' && Number.isFinite(parsed.amount) ? Math.round(parsed.amount) : NaN;
  const maxTo = ctx.maxRaiseTo;
  const minTo = ctx.minRaiseTo;
  switch (a) {
    case 'fold':
      return ctx.toCall === 0 ? null : { type: 'fold' };
    case 'check':
      return ctx.canCheck ? { type: 'check' } : null;
    case 'call':
      return ctx.toCall > 0 ? { type: 'call' } : { type: 'check' };
    case 'bet':
    case 'raise': {
      if (ctx.currentBet === 0) {
        if (Number.isNaN(amt)) return { type: 'bet', amount: Math.min(minTo, maxTo) };
        if (amt > maxTo) return { type: 'allin' };
        if (amt < minTo) return minTo >= maxTo ? { type: 'allin' } : { type: 'bet', amount: minTo };
        return { type: 'bet', amount: amt };
      }
      if (maxTo <= ctx.currentBet) return ctx.toCall > 0 ? { type: 'call' } : { type: 'check' };
      if (Number.isNaN(amt)) return null;
      if (amt > maxTo) return { type: 'allin' };
      if (amt > ctx.currentBet) {
        if (amt < minTo) return minTo >= maxTo ? { type: 'allin' } : { type: 'raise', amount: minTo };
        return { type: 'raise', amount: amt };
      }
      if (amt === ctx.currentBet) return { type: 'call' };
      return null;
    }
    case 'allin':
      return ctx.stack > 0 ? { type: 'allin' } : null;
    default:
      return null;
  }
}

async function callLlm(system: string, user: string): Promise<{ content: string; reasoning: string | null; latencyMs: number }> {
  const release = await llmSem.acquire();
  const t0 = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.llm.timeoutMs);
    const res = await fetch(config.llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.llm.apiKey },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: 0.8,
        max_tokens: config.llm.maxTokens,
        // vLLM 部署的 qwen3 支持 chat_template_kwargs；其他 OpenAI 兼容服务会忽略未知字段
        ...(config.llm.baseUrl.includes('10.100.10.21') || config.llm.model.toLowerCase().includes('qwen3')
          ? { chat_template_kwargs: { enable_thinking: config.llm.thinking } }
          : {}),
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    clearTimeout(timer);
    const json = (await res.json()) as ChatResponse;
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${json.error?.message ?? ''}`);
    const msg = json.choices?.[0]?.message;
    const content = msg?.content ?? '';
    if (!content.trim()) throw new Error('LLM 返回空内容（可能 max_tokens 被推理耗尽）');
    return { content, reasoning: msg?.reasoning_content ?? null, latencyMs: Date.now() - t0 };
  } finally {
    release();
  }
}

/** LLM 决策。失败/超时/不合法时返回 null，由调用方回退规则型决策。 */
export async function llmDecision(ctx: DecisionContext, style: BotStyle, difficulty: BotDifficulty, equity: number): Promise<LlmResult | null> {
  if (!llmEnabled()) return null;
  const { system, user } = buildPrompt(ctx, style, difficulty, equity);
  let out: { content: string; reasoning: string | null; latencyMs: number };
  try {
    out = await callLlm(system, user);
  } catch (e) {
    console.warn('[llm] 失败，回退规则:', (e as Error).message);
    return null;
  }
  const parsed = parseLlmJson(out.content);
  if (!parsed) {
    console.warn('[llm] 无法解析 JSON:', out.content.slice(0, 120));
    return null;
  }
  const move = coerceMove(parsed, ctx);
  if (!move) {
    console.warn('[llm] 不合法动作，回退规则:', JSON.stringify(parsed));
    return null;
  }
  const say = typeof parsed.say === 'string' ? parsed.say.trim().slice(0, 24) : null;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 60) : null;
  return { move, say: say || null, reasoning: reason ?? out.reasoning?.slice(-200) ?? null, latencyMs: out.latencyMs };
}

/** 难度决定是否使用 LLM：困难总是；一般 50%；简单从不（低延迟、更可预测） */
export function shouldUseLlm(difficulty: BotDifficulty): boolean {
  switch (difficulty) {
    case 'hard':
      return true;
    case 'normal':
      return Math.random() < 0.5;
    case 'easy':
      return false;
    default:
      return false;
  }
}
