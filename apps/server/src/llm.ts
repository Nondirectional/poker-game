import type { BotStyle, BotDifficulty, PlayerMove } from '@poker/protocol';
import { config, llmEnabled } from './config';
import { analyzeHand } from './hand-features';
import type { DecisionContext, Decision } from './bot';

const STYLE_PROMPT: Record<BotStyle, string> = {
  tag: '你是一名稳健的紧凶（TAG）玩家：入局范围紧，但入局后下注坚决；很少跟注到底，喜欢用加注施加压力。',
  lag: '你是一名灵活的松凶（LAG）玩家：入局范围宽，频繁加注和反击，会用诈唬，但不傻。',
  'calling-station': '你是一名跟注站：很难弃牌，偏好跟注而不是加注；只有超强牌才加注。',
  maniac: '你是一名疯子：几乎每手都加注，喜欢全下施压，享受混乱。',
};

const DIFF_PROMPT: Record<BotDifficulty, string> = {
  easy: '水平：简单。你会凭直觉快速决定，不擅长精确计算，偶尔犯明显错误。请快速思考，不要长篇分析。',
  normal: '水平：一般。你能做合理的范围与赔率分析，但不必精算到极致。请在有限时间内给出可靠决定。',
  hard: '水平：困难。你是专家：精于底池赔率、位置、范围构建、下注尺度与对手剥削。请充分权衡各种线路，特别关注对手范围宽度与牌面结构。',
};

const POSITION_NOTE: Record<string, string> = {
  early: '前期位置（UTG）',
  middle: '中期位置',
  late: '后期位置（CO）',
  btn: '按钮位',
  sb: '小盲',
  bb: '大盲',
};

const STREET_NOTE: Record<string, string> = { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' };

export interface LlmResult {
  move: PlayerMove;
  reasoning: string | null;
  latencyMs: number;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null }; finish_reason?: string }>;
  error?: { message?: string };
}

class Semaphore {
  private queue: Array<() => void> = [];
  private permits: number;
  constructor(permits: number) {
    this.permits = permits;
  }
  async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.permits > 0) {
      this.permits--;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(grant), 1);
        reject(signal.reason);
      };
      this.queue.push(grant);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.permits++;
  }
}

const llmSem = new Semaphore(Math.max(1, Math.floor(config.llm.maxParallel)));

/** 机器人自己的"人设"之外，还告诉模型它看到的对手信息，便于做剥削 */
function villainLines(ctx: DecisionContext): string[] {
  if (ctx.villains.length === 0) return ['对手: 无（都弃牌了）'];
  return ctx.villains.map((v) => {
    const tags = [v.isBot ? '机器人' : '人类'];
    if (v.style) tags.push(STYLE_LABEL[v.style]);
    if (v.allIn) tags.push('已全下');
    const acts = v.actions
      .map((a) => `${STREET_NOTE[a.street] ?? a.street}${ACTION_LABEL[a.action] ?? a.action}${a.action === 'bet' || a.action === 'raise' ? a.streetTotal : ''}`)
      .join('→');
    return `- #${v.seat} ${v.name}（${tags.join('/')}）：筹码 ${v.stack}${v.streetBet > 0 ? `，本街已下 ${v.streetBet}` : ''}；范围 ${v.rangeText}；${v.statsText}；本手动作 ${acts || '无'}`;
  });
}

const STYLE_LABEL: Record<BotStyle, string> = { tag: '紧凶', lag: '松凶', 'calling-station': '跟注站', maniac: '疯子' };
const ACTION_LABEL: Record<string, string> = { fold: '弃', check: '过', call: '跟', bet: '下注', raise: '加注', allin: '全下' };

export function buildPrompt(
  ctx: DecisionContext,
  style: BotStyle,
  difficulty: BotDifficulty,
  equity: number,
  prior?: Decision,
): { system: string; user: string } {
  const legal: string[] = [];
  if (ctx.canCheck) legal.push('check');
  if (ctx.toCall > 0) legal.push(`call (需 ${ctx.toCall})`);
  if (ctx.canBet) legal.push(`bet (本街总额 ${ctx.minRaiseTo}..${ctx.maxRaiseTo})`);
  if (ctx.canRaise) legal.push(`raise to (本街总额 ${ctx.minRaiseTo}..${ctx.maxRaiseTo})`);
  if (ctx.toCall > 0) legal.push('fold');
  if (ctx.canBet || ctx.canRaise || ctx.maxRaiseTo <= ctx.currentBet) legal.push('allin');

  const thinkHint =
    difficulty === 'hard'
      ? '先在心里分析（不要输出分析过程）：对手范围里有哪些价值牌与诈唬牌、我领先什么、落后什么、对手跟注/弃牌的倾向、多大尺度能达到目的。'
      : difficulty === 'normal'
        ? '先快速判断：我的牌在对手范围里处于什么位置、底池赔率够不够、下注能拿到什么。'
        : '凭直觉快速决定。';

  const system = [
    STYLE_PROMPT[style],
    DIFF_PROMPT[difficulty],
    '你在玩无限注德州扑克。',
    thinkHint,
    '最后只输出一个 JSON 对象，不要输出其他文字：',
    '{"action":"fold|check|call|bet|raise|allin","amount":<number>,"reason":"<不超过30字的中文理由>"}',
    '规则：amount 仅在 bet/raise 时填写，表示"本街下注总额"，必须在合法范围内；面对下注且未匹配时不能 check；无需跟注时不要 fold。',
    '价值下注和诈唬都可用约 1/3、1/2 或 4/5 池。跟注后计算加注量。考虑有效筹码、位置、阻断牌和上一街主动权。',
    '不要输出任何给对手看的说话内容，只输出动作与理由。',
  ].join('\n');

  const potOdds = ctx.potOdds;
  const user = [
    `我的手牌: ${ctx.hole[0]} ${ctx.hole[1]}`,
    `公共牌: ${ctx.board.length ? ctx.board.join(' ') : '（翻牌前）'}；牌面湿润度 ${(ctx.wetness * 100).toFixed(0)}%（越高越湿，听牌越多）${ctx.boardPaired ? '，公共牌有对子' : ''}`,
    `街: ${STREET_NOTE[ctx.street] ?? ctx.street}；位置: ${POSITION_NOTE[ctx.position] ?? ctx.position}；${ctx.isHeadsUp ? '单挑' : `${ctx.villains.filter((v) => v.inHand && !v.folded).length} 个对手`}`,
    ctx.board.length >= 3 ? `牌力和听牌: ${analyzeHand(ctx.hole, ctx.board).description}。上一街主动权${ctx.initiative ? '在我' : '不在我'}` : '',
    `可争夺底池: ${ctx.pot}（不含本次跟注），有效剩余筹码 ${ctx.effectiveStack ?? ctx.stack}；需跟注: ${ctx.toCall}${ctx.toCall > 0 ? `（底池赔率 ${(potOdds * 100).toFixed(0)}%）` : ''}；当前注: ${ctx.currentBet}；我的筹码: ${ctx.stack}；本手已投入: ${ctx.committed}；SPR ${ctx.spr.toFixed(1)}`,
    `翻前情况: ${ctx.preflopRaises === 0 ? '无人加注' : `${ctx.preflopRaises} 次加注`}${ctx.preflopLimpers > 0 ? `，${ctx.preflopLimpers} 人溜入` : ''}`,
    `对手信息（范围由他们的历史动作与风格推断）:\n${villainLines(ctx).join('\n')}`,
    `参考胜率（按可争夺的主池及边池金额加权）: ${(equity * 100).toFixed(0)}%`,
    `本手行动记录: ${ctx.history || '（无）'}`,
    prior ? `机械策略的初步建议（可采纳也可反对）: ${describeMove(prior.move)}` : '',
    `合法动作: ${legal.join(' | ')}`,
  ]
    .filter(Boolean)
    .join('\n');
  return { system, user };
}

function describeMove(m: PlayerMove): string {
  switch (m.type) {
    case 'fold':
      return '弃牌';
    case 'check':
      return '过牌';
    case 'call':
      return '跟注';
    case 'bet':
      return `下注到 ${m.amount}`;
    case 'raise':
      return `加注到 ${m.amount}`;
    case 'allin':
      return '全下';
  }
}

export function parseLlmJson(text: string): { action?: string; amount?: number; reason?: string } | null {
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
  if (typeof parsed.action !== 'string') return null;
  const a = parsed.action.toLowerCase().trim();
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
      if (!ctx.canBet && !ctx.canRaise) return null;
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
      return ctx.stack > 0 && (ctx.canBet || ctx.canRaise || maxTo <= ctx.currentBet) ? { type: 'allin' } : null;
    default:
      return null;
  }
}

interface CallOptions {
  maxTokens: number;
  signal: AbortSignal;
  temperature: number;
  thinking: boolean;
}

async function callLlm(
  system: string,
  user: string,
  opts: CallOptions,
  /** 上一轮的推理文本：作为 assistant 消息回灌，避免模型丢失已完成的思考 */
  priorReasoning?: string | null,
): Promise<{ content: string; reasoning: string | null }> {
  const { signal } = opts;
  signal.throwIfAborted();
  const res = await fetch(config.llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(config.llm.apiKey ? { authorization: 'Bearer ' + config.llm.apiKey } : {}),
    },
    body: JSON.stringify({
      model: config.llm.model,
      temperature: opts.temperature,
      max_tokens: Math.min(config.llm.maxTokens, opts.maxTokens),
      // Magpie 的 qwen/qwen4-35b-a3b 也支持此开关，格式补发时需显式关闭思考。
      ...(config.llm.baseUrl.includes('10.100.10.21') || /qwen[34]/i.test(config.llm.model)
        ? { chat_template_kwargs: { enable_thinking: opts.thinking } }
        : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
        ...(priorReasoning
          ? [
              { role: 'assistant', content: priorReasoning },
              { role: 'user', content: '现在只输出那个 JSON 对象，不要任何解释、不要重复分析。' },
            ]
          : []),
      ],
    }),
  });
  const json = (await res.json()) as ChatResponse;
  signal.throwIfAborted();
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const msg = json.choices?.[0]?.message;
  const reasoning = msg?.reasoning ?? msg?.reasoning_content;
  return {
    content: typeof msg?.content === 'string' ? msg.content : '',
    reasoning: typeof reasoning === 'string' ? reasoning : null,
  };
}

/** 从排队开始计时，首次请求、读取正文和可能的二次请求共用一次决策预算。 */
export async function llmDecision(
  ctx: DecisionContext,
  style: BotStyle,
  difficulty: BotDifficulty,
  equity: number,
  prior?: Decision,
  turnSignal?: AbortSignal,
): Promise<LlmResult | null> {
  if (!llmEnabled()) return null;
  const prof = config.llm.profile[difficulty];
  const t0 = Date.now();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), Math.min(prof.timeoutMs, config.llm.timeoutMs));
  const signal = turnSignal ? AbortSignal.any([turnSignal, timeout.signal]) : timeout.signal;
  let acquired = false;
  try {
    await llmSem.acquire(signal);
    acquired = true;
    const { system, user } = buildPrompt(ctx, style, difficulty, equity, prior);
    const first = await callLlm(system, user, {
      maxTokens: prof.maxTokens, temperature: prof.temperature, thinking: config.llm.thinking, signal,
    });
    let content = first.content;
    if (!content.trim() && first.reasoning) {
      const follow = await callLlm(system, user, {
        maxTokens: 160, temperature: 0.35, thinking: false, signal,
      }, first.reasoning);
      content = follow.content;
    }
    const parsed = parseLlmJson(content);
    if (!parsed) return null;
    const move = coerceMove(parsed, ctx);
    if (!move) return null;
    const reasoning = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 60) : null;
    return { move, reasoning, latencyMs: Date.now() - t0 };
  } catch (error) {
    if (!turnSignal?.aborted) console.warn('[llm] 回退规则:', (error as Error).message);
    return null;
  } finally {
    clearTimeout(timer);
    if (acquired) llmSem.release();
  }
}

/** 三档难度都使用 LLM 思考（难度体现在思考预算上）；仅当 LLM 未配置时整体不可用 */
export function shouldUseLlm(_difficulty: BotDifficulty): boolean {
  return llmEnabled();
}
