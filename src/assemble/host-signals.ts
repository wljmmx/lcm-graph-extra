/**
 * SDK 2026.12.11 mid-turn（工具循环内）装配信号 —— 纯函数，零依赖。
 *
 * 拆成独立模块的原因：assemble/index.ts 与插件入口都引用了整条初始化链，
 * 单测直接导入会拉起 Neo4j/typebox 等重依赖；此处只保留可判定的纯逻辑，
 * 便于与宿主契约逐条对齐测试。
 */

/** `assemble` 结果的 activeTurn 投影回显（declared 为 tool-results 时必须回传） */
export function applyActiveTurnProjection<T extends Record<string, unknown>>(
  result: T,
  activeTurn: unknown,
  enabled: boolean,
): T & { activeTurn?: unknown } {
  // 未开启投影，或非 mid-turn 装配（宿主不注入 activeTurn）时不得凭空补字段：
  // 轮次起点带上 activeTurn 会被宿主判为非法投影。
  if (!enabled || activeTurn == null) return result;
  // 原样回显即满足宿主的硬约束：
  // 1) 返回值需覆盖本轮所有 assistant tool call —— 原值天然覆盖；
  // 2) 只允许改 tool result 的 content —— 本插件不改任何消息，天然满足。
  return { ...result, activeTurn };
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
