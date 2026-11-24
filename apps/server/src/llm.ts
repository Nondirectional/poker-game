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
