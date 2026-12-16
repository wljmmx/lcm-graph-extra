/**
 * SDK 2026.12.11 mid-turn（工具循环内）装配信号 —— 纯函数，零依赖。
 *
 * 拆成独立模块的原因：assemble/index.ts 与插件入口都引用了整条初始化链，
 * 单测直接导入会拉起 Neo4j/typebox 等重依赖；此处只保留可判定的纯逻辑，
 * 便于与宿主契约逐条对齐测试。
 */

import { isDeepStrictEqual } from 'node:util';

/**
 * 定位主动轮起点（`info.activeTurnProjection = "tool-results"` 时的协议边界）。
 *
 * 宿主的真实协议（dist/attempt-system-prompt-prepare-*.mjs）：
 *   `messages: [...history, ...structuredClone(activeTurn)]`
 *   —— **入参没有 activeTurn 字段**，主动轮被拼在 `params.messages` 末尾。
 * 因此边界只能由消息序列推断。取值规则：最后一条 `role === "user"` 的下标
 * （合同定义：主动轮 = 被接纳的用户消息 + 其后的所有 assistant / tool /
 * runtime-context 消息）。
 *
 * 找不到 user 消息时返回 -1（视为无主动轮，不做任何修补）。
 */
export function findActiveTurnStart(messages: readonly unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown } | null | undefined;
    if (m && typeof m === 'object' && m.role === 'user') return i;
  }
  return -1;
}

/**
 * 单条主动轮消息是否被宿主接受。
 *
 * 宿主 `readProjectedActiveTurn` 的规则：`toolResult` 只允许 `content` 变化
 * （比较时排除 `content` 与 `details`），其余角色必须深度相等。
 */
function isSameActiveTurnEntry(candidate: unknown, original: unknown): boolean {
  const c = candidate as { role?: unknown } | null | undefined;
  const o = original as { role?: unknown } | null | undefined;
  const bothToolResult = c?.role === 'toolResult' && o?.role === 'toolResult';
  if (!bothToolResult) return isDeepStrictEqual(candidate, original);

  const { content: _cc, details: _cd, ...cRest } = c as Record<string, unknown>;
  const { content: _oc, details: _od, ...oRest } = o as Record<string, unknown>;
  return isDeepStrictEqual(cRest, oRest);
}

/**
 * 保障装配结果的**末尾 N 条**与入参末尾的主动轮一致。
 *
 * 为什么需要：声明 `activeTurnProjection` 后，宿主会取
 * `result.messages.slice(-N)` 与主动轮逐条校验，任何非 `toolResult.content`
 * 的差异都会抛错并降级为「未装配历史」（warn:
 * `mid-turn assembly failed; sending unassembled history`）。
 * 本插件的装配会做摘要替换/工具载荷打桩，可能改到主动轮内的 assistant 消息，
 * 因此必须显式保障尾部不被改写。
 *
 * 行为：
 *   - 未开启投影 → 原样返回（零开销）；
 *   - 尾部已合规 → 原样返回（含本插件对 `toolResult.content` 的打桩，宿主允许）；
 *   - 尾部被改写 → 用入参原文替换该段（只替换末 N 条，不动前缀）；
 *   - 结果比主动轮还短 → 直接返回主动轮原文，宁可少注入也不让宿主判为非法。
 */
export function preserveActiveTurnTail<T extends Record<string, unknown>>(
  result: T,
  inputMessages: readonly unknown[] | undefined,
  enabled: boolean,
): T {
  if (!enabled) return result;

  const input = Array.isArray(inputMessages) ? inputMessages : [];
  const start = findActiveTurnStart(input);
  if (start < 0) return result;

  const tail = input.slice(start);
  const n = tail.length;
  if (n === 0) return result;

  const messages = (result as { messages?: unknown }).messages;
  // 结果结构本身非法时不做假设：交给宿主既有的 "invalid messages" 校验报错
  if (!Array.isArray(messages)) return result;

  if (messages.length < n) {
    return { ...result, messages: tail.slice() } as T;
  }

  const candidate = messages.slice(messages.length - n);
  const intact = candidate.every((m, i) => isSameActiveTurnEntry(m, tail[i]));
  if (intact) return result;

  return {
    ...result,
    messages: [...messages.slice(0, messages.length - n), ...tail],
  } as T;
}


export interface HostCompactionSignalInput {
  /** 配置开关 assemble.requestCompaction */
  enabled: boolean;
  /** 宿主注入的 params.budget（仅 mid-turn 装配存在） */
  budget: unknown;
  /** 本次装配后估算的待发送规模（含注入段） */
  usedTokens: number;
  /** 本地模型上下文窗口（budget 未给出时的兜底） */
  windowTokens: number;
  /** 输入超限比例，与 compact() 入口同源（resolveCompactOptions.inputOverflowRatio） */
  overflowRatio: number;
}

/**
 * 是否应请求宿主在下一个 settled tool 边界执行托管压缩。
 *
 * 判定规则（刻意保守）：
 * - 开关关闭 → 否；
 * - 无 `params.budget`（轮次起点装配）→ 否，宿主不采纳该信号，且起点压缩
 *   由本插件自身路径决定；
 * - 宿主已拒绝过本次压缩（`compactionDeclined`）→ 否，避免压缩乒乓；
 * - 只用「装配后本地估算 + 预留」判断，不用 `budget.promptTokens`：后者是
 *   上一请求的实测值，本轮可能已压缩过，用它会重复上报已缓解的压力。
 */
export function shouldRequestHostCompaction(input: HostCompactionSignalInput): boolean {
  if (!input.enabled) return false;
  const b = input.budget as Record<string, unknown> | null | undefined;
  if (!b || typeof b !== 'object') return false;
  if (b.compactionDeclined === true) return false;

  const hostWindow = Number(b.contextWindowTokens);
  const win = Number.isFinite(hostWindow) && hostWindow > 0 ? hostWindow : input.windowTokens;
  const rawReserve = Number(b.reserveTokens);
  const reserve = Number.isFinite(rawReserve) && rawReserve > 0 ? rawReserve : 0;
  if (!(win > 0)) return false;

  const limit = Math.floor(win * input.overflowRatio);
  return input.usedTokens + reserve > limit;
}
