import type { BotStyle, BotDifficulty, PlayerMove } from '@poker/protocol';
import { config, llmEnabled } from './config';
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
  say: string | null;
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
    return `- ${v.name}（${tags.join('/')}）：筹码 ${v.stack}${v.streetBet > 0 ? `，本街已下 ${v.streetBet}` : ''}；范围 ${v.rangeText}；${v.statsText}；本手动作 ${acts || '无'}`;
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
  if (ctx.currentBet === 0 && ctx.stack > 0) legal.push(`bet (本街总额 ${ctx.minRaiseTo}..${ctx.maxRaiseTo})`);
  if (ctx.currentBet > 0 && ctx.maxRaiseTo > ctx.currentBet) legal.push(`raise to (本街总额 ${ctx.minRaiseTo}..${ctx.maxRaiseTo})`);
  legal.push('fold');

  const thinkHint =
    difficulty === 'hard'
      ? '先在心里分析（不要输出分析过程）：对手范围里有哪些价值牌与诈唬牌、我领先什么、落后什么、对手跟注/弃牌的倾向、多大尺度能达到目的。'
      : difficulty === 'normal'
        ? '先快速判断：我的牌在对手范围里处于什么位置、底池赔率够不够、下注能拿到什么。'
        : '凭直觉快速决定。';

  const system = [
    STYLE_PROMPT[style],
    DIFF_PROMPT[difficulty],
    '你在玩无限注德州扑克（6 人以上桌）。',
    thinkHint,
    '最后只输出一个 JSON 对象，不要输出其他文字：',
    '{"action":"fold|check|call|bet|raise|allin","amount":<number>,"say":"<不超过12字的中文牌桌发言，可为空>","reason":"<不超过30字的中文理由>"}',
    '规则：amount 仅在 bet/raise 时填写，表示"本街下注总额"，必须在合法范围内；面对下注且未匹配时不能 check；无需跟注时不要 fold。',
    '尺度建议：价值下注用底池的 55%~80%；诈唬用 50%~75%；牌面很湿或对手爱跟注时可更大；不要总是用同一个尺度。',
    '发言规则：say 是说给桌上其他人听的牌桌闲聊（例如"跟注看看""这手让你"），',
    '绝对不能透露或暗示你的手牌：不要说出任何点数、花色、牌型（如 A、K、黑桃、一对、同花、AK、AA 等），也不要提胜率数字。',
  ].join('\n');

  const potOdds = ctx.potOdds;
  const user = [
    `我的手牌: ${ctx.hole[0]} ${ctx.hole[1]}`,
    `公共牌: ${ctx.board.length ? ctx.board.join(' ') : '（翻牌前）'}；牌面湿润度 ${(ctx.wetness * 100).toFixed(0)}%（越高越湿，听牌越多）${ctx.boardPaired ? '，公共牌有对子' : ''}`,
    `街: ${STREET_NOTE[ctx.street] ?? ctx.street}；位置: ${POSITION_NOTE[ctx.position] ?? ctx.position}；${ctx.isHeadsUp ? '单挑' : `${ctx.villains.filter((v) => v.inHand && !v.folded).length} 个对手`}`,
    `底池: ${ctx.pot}；需跟注: ${ctx.toCall}${ctx.toCall > 0 ? `（底池赔率 ${(potOdds * 100).toFixed(0)}%）` : ''}；当前注: ${ctx.currentBet}；我的筹码: ${ctx.stack}；本手已投入: ${ctx.committed}；SPR ${ctx.spr.toFixed(1)}`,
    `翻前情况: ${ctx.preflopRaises === 0 ? '无人加注' : `${ctx.preflopRaises} 次加注`}${ctx.preflopLimpers > 0 ? `，${ctx.preflopLimpers} 人溜入` : ''}`,
    `对手信息（范围由他们的历史动作与风格推断）:\n${villainLines(ctx).join('\n')}`,
    `参考胜率（对上述范围做蒙特卡洛，仅供参考）: ${(equity * 100).toFixed(0)}%`,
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

interface CallOptions {
  maxTokens: number;
  timeoutMs: number;
  temperature: number;
  thinking: boolean;
}

async function callLlm(
  system: string,
  user: string,
  opts: CallOptions,
  /** 上一轮的推理文本：作为 assistant 消息回灌，避免模型丢失已完成的思考 */
  priorReasoning?: string | null,
): Promise<{ content: string; reasoning: string | null; finish: string | null; latencyMs: number }> {
  const release = await llmSem.acquire();
  const t0 = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
    const res = await fetch(config.llm.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        ...(config.llm.apiKey ? { authorization: 'Bearer ' + config.llm.apiKey } : {}),
      },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
        // vLLM 部署的 qwen3 支持 chat_template_kwargs；其他 OpenAI 兼容服务会忽略未知字段
        ...(config.llm.baseUrl.includes('10.100.10.21') || config.llm.model.toLowerCase().includes('qwen3')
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
    clearTimeout(timer);
    const json = (await res.json()) as ChatResponse;
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${json.error?.message ?? ''}`);
    const msg = json.choices?.[0]?.message;
    const content = msg?.content ?? '';
    const reasoning = msg?.reasoning ?? msg?.reasoning_content ?? null;
    return { content, reasoning, finish: json.choices?.[0]?.finish_reason ?? null, latencyMs: Date.now() - t0 };
  } finally {
    release();
  }
}

/**
 * LLM 决策。失败/超时/不合法时返回 null，由调用方回退规则型决策。
 * 三档难度都开启思考，区别在于「思考预算」(max_tokens) 与温度。
 */
export async function llmDecision(
  ctx: DecisionContext,
  style: BotStyle,
  difficulty: BotDifficulty,
  equity: number,
  prior?: Decision,
): Promise<LlmResult | null> {
  if (!llmEnabled()) return null;
  const prof = config.llm.profile[difficulty];
  const thinking = config.llm.thinking;
  const { system, user } = buildPrompt(ctx, style, difficulty, equity, prior);
  const t0 = Date.now();

  let out: Awaited<ReturnType<typeof callLlm>>;
  try {
    out = await callLlm(system, user, {
      maxTokens: prof.maxTokens,
      timeoutMs: prof.timeoutMs,
      temperature: prof.temperature,
      thinking,
    });
  } catch (e) {
    console.warn('[llm] 失败，回退规则:', (e as Error).message);
    return null;
  }

  let content = out.content;
  // 思考把预算耗尽 → content 为空：带着已完成的推理再要一次纯输出（关闭思考，给出很小的预算）
  if (!content.trim() && out.reasoning) {
    try {
      const follow = await callLlm(
        system,
        user,
        { maxTokens: 160, timeoutMs: Math.min(10_000, prof.timeoutMs), temperature: 0.35, thinking: false },
        out.reasoning,
      );
      content = follow.content;
    } catch (e) {
      console.warn('[llm] 二次调用失败:', (e as Error).message);
    }
  }
  if (!content.trim()) {
    console.warn('[llm] 返回空内容（思考预算耗尽）');
    return null;
  }

  const parsed = parseLlmJson(content);
  if (!parsed) {
    console.warn('[llm] 无法解析 JSON:', content.slice(0, 120));
    return null;
  }
  const move = coerceMove(parsed, ctx);
  if (!move) {
    console.warn('[llm] 不合法动作，回退规则:', JSON.stringify(parsed));
    return null;
  }
  const say = typeof parsed.say === 'string' ? parsed.say.trim().slice(0, 24) : null;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 60) : null;
  return {
    move,
    say: say || null,
    reasoning: reason ?? out.reasoning?.slice(-200) ?? null,
    latencyMs: Date.now() - t0,
  };
}

/** 三档难度都使用 LLM 思考（难度体现在思考预算上）；仅当 LLM 未配置时整体不可用 */
export function shouldUseLlm(_difficulty: BotDifficulty): boolean {
  return llmEnabled();
}
