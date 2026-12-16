/**
 * SDK 2026.12.11 mid-turn 装配信号 —— 纯函数单测。
 *
 * 覆盖两组契约：
 *  - applyActiveTurnProjection：只有「声明了 activeTurnProjection 且宿主注入
 *    activeTurn」时才回显；原样回显（不改消息）以满足宿主「覆盖全部 tool call /
 *    只允许改 tool result content」两条硬约束。
 *  - shouldRequestHostCompaction：开关、budget 存在性、compactionDeclined、
 *    预留量、阈值同源等边界。
 */
import { describe, it, expect } from 'vitest';
import { applyActiveTurnProjection, shouldRequestHostCompaction } from './host-signals.js';

describe('applyActiveTurnProjection', () => {
  const result = { messages: [{ role: 'user', content: 'hi' }], estimatedTokens: 10 };

  it('开启且存在 activeTurn 时原样回显，且不改动结果其它字段', () => {
    const activeTurn = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    ];
    const out = applyActiveTurnProjection(result, activeTurn, true);
    expect(out.activeTurn).toBe(activeTurn); // 同一个引用：不做任何改写
    expect(out.messages).toBe(result.messages);
    expect(out.estimatedTokens).toBe(10);
  });

  it('未开启投影时不补字段（轮次起点带 activeTurn 会被宿主判为非法）', () => {
    const out = applyActiveTurnProjection(result, [{ role: 'user' }], false);
    expect('activeTurn' in out).toBe(false);
  });

  it('开启但本次不是 mid-turn（宿主未注入 activeTurn）时不补字段', () => {
    expect('activeTurn' in applyActiveTurnProjection(result, undefined, true)).toBe(false);
    expect('activeTurn' in applyActiveTurnProjection(result, null, true)).toBe(false);
  });

  it('空数组是合法的活动轮（工具调用中无消息）—— 必须保留', () => {
    const out = applyActiveTurnProjection(result, [], true);
    expect(Array.isArray(out.activeTurn)).toBe(true);
    expect((out.activeTurn as unknown[]).length).toBe(0);
  });
});

describe('shouldRequestHostCompaction', () => {
  const base = { enabled: true, usedTokens: 90_000, windowTokens: 128_000, overflowRatio: 0.8 };

  it('开关关闭 → 否（即使压力已超）', () => {
    expect(shouldRequestHostCompaction({ ...base, budget: { contextWindowTokens: 128_000 }, enabled: false })).toBe(false);
  });

  it('无 budget（轮次起点装配）→ 否', () => {
    expect(shouldRequestHostCompaction({ ...base, budget: undefined })).toBe(false);
    expect(shouldRequestHostCompaction({ ...base, budget: null })).toBe(false);
  });

  it('宿主已拒绝过（compactionDeclined）→ 否，避免乒乓', () => {
    expect(shouldRequestHostCompaction({
      ...base,
      budget: { contextWindowTokens: 128_000, compactionDeclined: true },
    })).toBe(false);
  });

  it('装配后规模超阈值 → 是', () => {
    // 90000 > 128000 * 0.8 = 102400？否 → 需提高 usedTokens
    expect(shouldRequestHostCompaction({
      ...base,
      usedTokens: 110_000,
      budget: { contextWindowTokens: 128_000 },
    })).toBe(true);
  });

  it('预留量计入判定（usedTokens 未超但 used+reserve 超 → 是）', () => {
    expect(shouldRequestHostCompaction({
      ...base,
      usedTokens: 95_000,
      budget: { contextWindowTokens: 128_000, reserveTokens: 10_000 },
    })).toBe(true);
  });

  it('未超阈值 → 否', () => {
    expect(shouldRequestHostCompaction({
      ...base,
      usedTokens: 50_000,
      budget: { contextWindowTokens: 128_000, reserveTokens: 8_000 },
    })).toBe(false);
  });

  it('budget 未给出窗口时回退本地窗口', () => {
    expect(shouldRequestHostCompaction({ ...base, usedTokens: 110_000, budget: {} })).toBe(true);
    expect(shouldRequestHostCompaction({ ...base, usedTokens: 50_000, budget: {} })).toBe(false);
  });

  it('窗口非法（0 / NaN）→ 否，不做无依据的压缩请求', () => {
    expect(shouldRequestHostCompaction({
      ...base, usedTokens: 999_999, windowTokens: 0, budget: { contextWindowTokens: 0 },
    })).toBe(false);
  });

  it('只按本地估算判定，不读 budget.promptTokens（避免重复上报已缓解压力）', () => {
    // promptTokens 很大但本地装配后很小 → 不应请求
    expect(shouldRequestHostCompaction({
      ...base,
      usedTokens: 10_000,
      budget: { contextWindowTokens: 128_000, promptTokens: 120_000 },
    })).toBe(false);
  });
});
