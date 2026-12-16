/**
 * SDK 2026.12.11 mid-turn 装配信号 —— 纯函数单测。
 *
 * 覆盖两组契约：
 *  - findActiveTurnStart / preserveActiveTurnTail：宿主把主动轮拼在
 *    `params.messages` 末尾并校验 `result.messages` 末 N 条（只允许 toolResult
 *    的 content 变化），此处必须保障尾部不被本插件改写。
 *  - shouldRequestHostCompaction：开关、budget 存在性、compactionDeclined、
 *    预留量、阈值同源等边界。
 */
import { describe, it, expect } from 'vitest';
import {
  findActiveTurnStart,
  preserveActiveTurnTail,
  shouldRequestHostCompaction,
} from './host-signals.js';

const HISTORY = [
  { role: 'user', content: '上一轮提问' },
  { role: 'assistant', content: '上一轮回答' },
];
const ACTIVE_TURN = [
  { role: 'user', content: '本轮提问' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: { p: 'a' } }] },
  { role: 'toolResult', toolCallId: 't1', content: [{ type: 'text', text: 'ok' }], details: { ms: 3 } },
];
const INPUT = [...HISTORY, ...ACTIVE_TURN];

describe('findActiveTurnStart', () => {
  it('取最后一条 user 的下标', () => {
    expect(findActiveTurnStart(INPUT)).toBe(2);
  });

  it('没有 user 消息时返回 -1', () => {
    expect(findActiveTurnStart([{ role: 'assistant', content: 'x' }])).toBe(-1);
    expect(findActiveTurnStart([])).toBe(-1);
  });
});

describe('preserveActiveTurnTail', () => {
  it('未开启投影时原样返回（零开销，不做任何克隆）', () => {
    const result = { messages: [{ role: 'user', content: '被改写' }], estimatedTokens: 1 };
    expect(preserveActiveTurnTail(result, INPUT, false)).toBe(result);
  });

  it('尾部已合规时原样返回（不产生多余对象）', () => {
    const result = { messages: INPUT.map((m) => ({ ...m })), estimatedTokens: 10 };
    const out = preserveActiveTurnTail(result, INPUT, true);
    expect(out).toBe(result);
  });

  it('允许 toolResult 仅 content 变化（宿主允许的唯一差异）', () => {
    const messages = INPUT.map((m) => ({ ...m }));
    messages[4] = {
      ...messages[4],
      content: [{ type: 'text', text: 'stubbed' }],
      details: undefined,
    } as never;
    const result = { messages, estimatedTokens: 10 };
    expect(preserveActiveTurnTail(result, INPUT, true)).toBe(result);
  });

  it('主动轮内 assistant 被改写时用入参原文还原尾部', () => {
    const messages = INPUT.map((m) => ({ ...m }));
    // 模拟「工具载荷打桩」误改到 assistant 的 tool_use input
    messages[3] = { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] };
    const result = { messages, estimatedTokens: 10 };

    const out = preserveActiveTurnTail(result, INPUT, true);
    expect(out).not.toBe(result);
    // 前缀（历史）保留装配结果，末 3 条还原为主动轮原文
    expect(out.messages.slice(0, 2)).toEqual(messages.slice(0, 2));
    expect(out.messages.slice(2)).toEqual(ACTIVE_TURN);
    expect(out.estimatedTokens).toBe(10);
  });

  it('主动轮被摘要压掉时补齐尾部', () => {
    const result = { messages: [{ role: 'user', content: '摘要' }], estimatedTokens: 5 };
    const out = preserveActiveTurnTail(result, INPUT, true);
    // 结果比主动轮还短 → 直接返回主动轮原文
    expect(out.messages).toEqual(ACTIVE_TURN);
  });

  it('主动轮超出结果长度时不做越界切片', () => {
    const result = { messages: [HISTORY[0], HISTORY[1]], estimatedTokens: 5 };
    const out = preserveActiveTurnTail(result, INPUT, true);
    expect(out.messages).toEqual(ACTIVE_TURN);
  });

  it('入参为空 / 无 user 消息时原样返回', () => {
    const result = { messages: [{ role: 'assistant', content: 'x' }], estimatedTokens: 1 };
    expect(preserveActiveTurnTail(result, [], true)).toBe(result);
    expect(preserveActiveTurnTail(result, undefined, true)).toBe(result);
    expect(preserveActiveTurnTail(result, [{ role: 'assistant', content: 'x' }], true)).toBe(result);
  });

  it('结果 messages 非法（非数组）时不臆造，交宿主按既有规则报错', () => {
    const result = { messages: undefined, estimatedTokens: 1 };
    expect(preserveActiveTurnTail(result as never, INPUT, true)).toBe(result);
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
