import { describe, it, expect } from 'vitest';
import { sanitizeSay } from '../src/llm';

describe('sanitizeSay：摊牌前机器人发言不得暴露手牌', () => {
  const hole = ['As', 'Kd'];
  it('正常的牌桌闲聊放行', () => {
    expect(sanitizeSay('跟注看看', hole, false)).toBe('跟注看看');
    expect(sanitizeSay('这手让你', hole, false)).toBe('这手让你');
    expect(sanitizeSay('压力给你！', hole, false)).toBe('压力给你！');
  });
  it('直接报牌（点数+花色 / 中文）丢弃', () => {
    expect(sanitizeSay('我有A♠和K♦', hole, false)).toBeNull();
    expect(sanitizeSay('黑桃A加注', hole, false)).toBeNull();
    expect(sanitizeSay('拿着 As Kd 呢', hole, false)).toBeNull();
  });
  it('牌型 / 简称 / 胜率丢弃', () => {
    expect(sanitizeSay('AK 当然跟', hole, false)).toBeNull();
    expect(sanitizeSay('口袋对A', ['Ah', 'Ac'], false)).toBeNull();
    expect(sanitizeSay('顶对，跟了', hole, false)).toBeNull();
    expect(sanitizeSay('胜率 72%，跟', hole, false)).toBeNull();
    expect(sanitizeSay('我有同花听牌', hole, false)).toBeNull();
  });
  it('手里的点数单独出现也丢弃，但与手牌无关的点数放行', () => {
    expect(sanitizeSay('A 高就够了', hole, false)).toBeNull();
    expect(sanitizeSay('K 大，加注', hole, false)).toBeNull();
    expect(sanitizeSay('7 个人也敢这样打', hole, false)).toBe('7 个人也敢这样打');
  });
  it('摊牌后不再限制', () => {
    expect(sanitizeSay('亮牌：As Kd 同花', hole, true)).toBe('亮牌：As Kd 同花');
  });
  it('空 / 超长截断', () => {
    expect(sanitizeSay('', hole, false)).toBeNull();
    expect(sanitizeSay(null, hole, false)).toBeNull();
    expect(sanitizeSay('x'.repeat(100), hole, false)).toHaveLength(40);
  });
});
