/**
 * SDK 2026.12.11 转录能力适配 —— **只读部分（P0 探测 + P1 枚举）**。
 *
 * 本模块刻意不做任何写盘操作。写能力（`runtimeContext.rewriteTranscriptEntries`）
 * 留待后续阶段，且必须先以 observe-only 方式验证判定准确性。
 *
 * ── 机制（依据 openclaw 2026.12.11 dist 源码 + 官方文档，非推测）──────────
 *
 * 1) **注入位置唯一**：该能力只在 `maintain()` 的 runtimeContext 中出现
 *    （`context-engine-maintenance-*.mjs` 的 buildContextEngineMaintenanceRuntimeContext）。
 *    其他生命周期路径会被 `preparePreTurnRuntimeContext()` 围栏剥离。
 * 2) **前置条件**：必须有 `sessionKey`。宿主实现开头即校验：
 *    `if (!runtimeSessionKey) throw new Error("Context-engine transcript rewrite requires a session key")`
 *    ⇒ 缺 sessionKey 时「视为不可用」，绝不可调用。
 * 3) **语义是替换而非追加**：按 `entryId` 替换既有 `type === "message"` 条目，
 *    由运行时执行 branch-and-reappend；因此**不能**用它来追加新的 compaction entry。
 * 4) **返回契约**：`TranscriptRewriteResult { changed, bytesFreed, rewrittenEntries, reason? }`，
 *    与 `ContextEngineMaintenanceResult` 同型 —— 即 maintain 的返回值。
 * 5) `allowedRewriteSuffixEntryIds` 在 10.4 中**无运行时实现**（仅 .d.ts 声明），传入无效果。
 *
 * ── entryId 来源（可行性关键）──────────────────────────────────────
 * 2026.12.11 为 context engine 新增了**带类型**的专用子路径
 * `openclaw/plugin-sdk/context-engine-transcript-runtime`，文档要求引擎
 * 「用 readSessionTranscriptVisibleMessageDelta 跟踪宿主转录」，且明确禁止直接读转录文件。
 * 该子路径导出 `SessionTranscriptMessageEntry`（`entryId/parentId/seq/message/role/
 * createdAt/idempotencyKey/supersedesEntryId`），正是本模块需要的形状。
 *
 * 实现策略（跨版本兼容）：
 *   1. 首选 typed 子路径 `readSessionTranscriptVisibleMessageDelta`（无 cursor ⇒ 从头读，
 *      循环 isMore 直到读完或触达页上限）；
 *   2. 回退旧宿主：`session-transcript-runtime` 的
 *      `readVisibleSessionTranscriptMessageEntries`（至今仍是 JS-only，无 types）；
 *   3. 两者皆不可用 / 抛错 ⇒ 返回空数组（软失败）。
 */

/** 仅识别为「可见消息条目」的最小结构（对齐宿主 SessionTranscriptMessageEntry） */
export interface VisibleTranscriptEntry {
  entryId: string;
  parentId?: string | null;
  seq?: number;
  message?: Record<string, unknown>;
  role?: string;
  createdAt?: string;
  idempotencyKey?: string;
  /** 2026.12.11 新增：转录改写重新追加时被替换的原条目 id */
  supersedesEntryId?: string;
}

/** P0：改写能力探测结果 */
export interface TranscriptRewriteCapability {
  available: boolean;
  /** 不可用原因（用于诊断，不抛错） */
  reason?: 'not_provided' | 'missing_session_key';
}

/**
 * P0：探测 maintain 的 runtimeContext 是否提供转录改写能力。
 *
 * 严格遵守宿主前置条件：缺 `sessionKey` 时即使回调存在也判为不可用 ——
 * 宿主会对该情况直接 throw，调用方必须提前规避。
 */
export function probeTranscriptRewriteCapability(
  runtimeContext: unknown,
  sessionKey?: unknown,
): TranscriptRewriteCapability {
  const ctx = (runtimeContext ?? {}) as Record<string, unknown>;
  if (typeof ctx.rewriteTranscriptEntries !== 'function') {
    return { available: false, reason: 'not_provided' };
  }
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) {
    return { available: false, reason: 'missing_session_key' };
  }
  return { available: true };
}

/** P1：单次读取的最大条目数 / 字节数（对齐宿主上限：10,000 条 / 64 MiB） */
const TRANSCRIPT_READ_MAX_MESSAGES = 10_000;
const TRANSCRIPT_READ_MAX_BYTES = 64 * 1024 * 1024;
/** P1：分页上限（防止异常宿主返回恒 hasMore 时无限循环） */
const TRANSCRIPT_READ_MAX_PAGES = 20;

function normalizeEntries(raw: unknown): VisibleTranscriptEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is VisibleTranscriptEntry =>
      !!e && typeof (e as VisibleTranscriptEntry).entryId === 'string',
  );
}

/**
 * 首选路径（2026.12.11 typed）：分页 drain `readSessionTranscriptVisibleMessageDelta`。
 *
 * 无 `cursor` 即「首次读取」：按 `start` 语义从头（`"transcript"` = 首条活动路径消息）
 * 开始返回，循环 `hasMore` 直到读完或触达页上限。
 * 宿主 `SessionTranscriptReadFenceError`（跨过当前轮准入栅栏）视为不可读 ⇒ 空数组。
 */
async function readViaContextEngineRuntime(query: Record<string, unknown>): Promise<VisibleTranscriptEntry[] | null> {
  let mod: Record<string, any>;
  try {
    mod = await import('openclaw/plugin-sdk/context-engine-transcript-runtime');
    // 属性访问放在 try 内：部分 ESM 装载器/桩对未导出成员直接抛错，
    // 不能假定「缺失成员 === undefined」。
    if (typeof mod.readSessionTranscriptVisibleMessageDelta !== 'function') return null;
  } catch {
    return null; // 旧宿主无该子路径 → 交给回退路径
  }
  const read = mod.readSessionTranscriptVisibleMessageDelta as (req: Record<string, unknown>) => Promise<unknown>;
  const fenceError = mod.SessionTranscriptReadFenceError;

  const out: VisibleTranscriptEntry[] = [];
  let cursor: string | undefined;

  try {
    for (let page = 0; page < TRANSCRIPT_READ_MAX_PAGES; page++) {
      const result = await read({
        ...query,
        cursor,
        maxMessages: TRANSCRIPT_READ_MAX_MESSAGES,
        maxBytes: TRANSCRIPT_READ_MAX_BYTES,
        // 从头覆盖整个活动路径：本模块的目标是找出全量回放检查点（幂等剥离），
        // 而非增量跟踪，故不使用 "reset-window"（那会跳过 reset 之前的历史）。
        start: 'transcript',
      });
      // 宿主可能返回 page / reset / unavailable / missing 四类结果；
      // .d.ts 仅建模 page，故按运行时形状判定。
      const kind = (result as any)?.kind;
      // 非 page（reset / unavailable / missing）是宿主给出的确定性答复，不再回退旧路径
      if (kind !== 'page') return out;
      out.push(...normalizeEntries((result as any).entries));
      if (!(result as any).hasMore) break;
      const next = (result as any).cursor;
      if (typeof next !== 'string' || !next) break;
      cursor = next;
    }
    return out;
  } catch (err) {
    if (typeof fenceError === 'function' && err instanceof fenceError) return [];
    // 其他异常：已读到的部分仍可用；一无所得则交给回退路径
    return out.length > 0 ? out : null;
  }
}

/** 回退路径（≤2026.11，JS-only）：一次性读取全部可见消息条目 */
async function readViaLegacySessionRuntime(query: Record<string, unknown>): Promise<VisibleTranscriptEntry[]> {
  try {
    // @ts-ignore - 旧宿主回退：该子路径在 2026.12.11 的 exports 中仍未声明 types（JS-only）
    const mod: Record<string, unknown> = await import('openclaw/plugin-sdk/session-transcript-runtime');
    const read = mod.readVisibleSessionTranscriptMessageEntries;
    if (typeof read !== 'function') return [];
    const raw = await (read as (q: Record<string, unknown>) => Promise<unknown>)(query);
    return normalizeEntries(raw);
  } catch {
    return [];
  }}

/**
 * P1（只读）：按会话身份枚举可见转录消息条目。
 *
 * 全程软失败：子路径缺失（旧宿主）/ 版本变动 / 读取异常 → 返回空数组，绝不抛错。
 * 这是刻意的设计 —— 本模块处于「诊断」定位，任何失败都不应影响 maintain 主流程。
 */
export async function readVisibleTranscriptEntries(params: {
  sessionKey?: unknown;
  sessionId?: unknown;
  agentId?: unknown;
  storePath?: unknown;
}): Promise<VisibleTranscriptEntry[]> {
  const sessionKey = typeof params.sessionKey === 'string' ? params.sessionKey.trim() : '';
  if (!sessionKey) return [];

  const query: Record<string, unknown> = { sessionKey };
  if (typeof params.sessionId === 'string' && params.sessionId) query.sessionId = params.sessionId;
  if (typeof params.agentId === 'string' && params.agentId) query.agentId = params.agentId;
  if (typeof params.storePath === 'string' && params.storePath) query.storePath = params.storePath;

  const typed = await readViaContextEngineRuntime(query);
  if (typed !== null) return typed;
  return readViaLegacySessionRuntime(query);
}

/** P1（纯函数）：对枚举结果做轻量摘要，供诊断日志使用 */
export function summarizeTranscriptEntries(entries: readonly VisibleTranscriptEntry[]): {
  total: number;
  byRole: Record<string, number>;
} {
  const byRole: Record<string, number> = {};
  for (const e of entries) {
    const role = typeof e.role === 'string' && e.role ? e.role : 'unknown';
    byRole[role] = (byRole[role] ?? 0) + 1;
  }
  return { total: entries.length, byRole };
}

/**
 * 宿主 `isCompactionReplayCheckpoint` 接受的 provider 压缩回放类型。
 *
 * 依据 openclaw 2026.10.4 `session-DitLEF2L.mjs`：
 *   isCompactionReplayCheckpoint(replay) →
 *     replay.type === "anthropic-compaction"
 *     || "openai-responses-compaction"
 *     || "openai-responses-retained-compaction"
 * 这是宿主自身对「可剥离回放检查点」的唯一定义，故此处直接复用，不自造判据。
 */
export const COMPACTION_REPLAY_TYPES: readonly string[] = [
  'anthropic-compaction',
  'openai-responses-compaction',
  'openai-responses-retained-compaction',
];

/** P2 观察项：若执行改写，潜在可剥离的回放检查点统计 */
export interface ReplayCheckpointReport {
  /** 携带 provider 压缩回放检查点的 assistant 条目数（宿主 stripStalePrefixReplay 的目标集合） */
  count: number;
  /** 命中的条目 id（供后续构造 replacements 使用） */
  entryIds: string[];
  /** 预计可释放字节数（宿主 findTranscriptRewriteMatches 同款公式：原 JSON - 剥离后 JSON） */
  estimatedBytesFreed: number;
}

/**
 * P2（**纯函数 / 只读**）：量化「若调用 rewriteTranscriptEntries 剥离 providerReplay 能释放多少」。
 *
 * 设计意图：在真正写盘之前，先用可观测数据回答「改写是否值得」。
 * 若本函数长期返回 `count === 0`，说明该宿主路径下无可剥离内容，写入能力即可不启用。
 *
 * 字节估算与宿主 `findTranscriptRewriteMatches` 保持一致：
 *   byteLength(originalJson) - byteLength(stripStalePrefixReplay 后的 JSON)
 */
export function detectReplayCheckpointEntries(
  entries: readonly VisibleTranscriptEntry[],
): ReplayCheckpointReport {
  const entryIds: string[] = [];
  let estimatedBytesFreed = 0;

  for (const e of entries) {
    const message = e.message;
    if (!message || typeof message !== 'object') continue;
    // 宿主 stripStalePrefixReplay 的第一道条件：仅 assistant 消息
    if (message.role !== 'assistant') continue;
    const replay = (message as Record<string, unknown>).providerReplay;
    if (!replay || typeof replay !== 'object') continue;
    if (!COMPACTION_REPLAY_TYPES.includes((replay as { type?: unknown }).type as string)) continue;

    // 剥离 providerReplay 后的「回放安全」消息（与宿主 stripCompactionReplayCheckpoint 同语义）
    const replaySafe: Record<string, unknown> = { ...message };
    delete replaySafe.providerReplay;

    const originalJson = JSON.stringify(message);
    const safeJson = JSON.stringify(replaySafe);
    // 仅统计确有差异的条目：与宿主「无差异则不计入 matchedIndices」一致
    if (originalJson === safeJson) continue;

    entryIds.push(e.entryId);
    estimatedBytesFreed += Math.max(
      0,
      Buffer.byteLength(originalJson) - Buffer.byteLength(safeJson),
    );
  }

  return { count: entryIds.length, entryIds, estimatedBytesFreed };
}

/**
 * P4：写入开关（**默认开启** → opt-out）。
 *
 *   LCMG_TRANSCRIPT_REWRITE=off  → 关闭写入（退回只观察，仍上报指标）
 *   其他值 / 未设置               → 执行剥离写入（默认）
 *
 * 为何可默认开启（风险已核实可控）：
 *  - 宿主运行时对提交的**任何** replacement 恒执行 `stripStalePrefixReplay`：
 *    注入实现 `rewriteTranscriptEntriesInSessionManager({sessionManager, replacements})`
 *    未传 `preserveReplacementCompactionReplay` ⇒ 恒 falsy ⇒ 恒剥离。
 *    故本插件提交「已剥离副本」与宿主自身归一化结果**完全一致**，未引入额外语义。
 *  - 改写由**运行时**执行（`withSessionManagerRewriteLock` + branch 一致性校验 + 活性检查），引擎只声明意图。
 *  - **天然幂等**：剥离后条目不再携带 providerReplay ⇒ 下次枚举必然 count=0，不会重复改写。
 *  - 单次条目数受 `TRANSCRIPT_REWRITE_MAX_ENTRIES` 限制。
 */
export function isTranscriptRewriteEnabled(): boolean {
  return (process.env.LCMG_TRANSCRIPT_REWRITE ?? '').trim().toLowerCase() !== 'off';
}

/** P4：单次写入的条目数上限（保守，避免一次改动过多转录条目） */
export const TRANSCRIPT_REWRITE_MAX_ENTRIES = 50;

/** P4：构造 replacements 的结果 */
export interface ReplayStripPlan {
  replacements: Array<{ entryId: string; message: Record<string, unknown> }>;
  /** 计划改写的条目数（受上限截断后） */
  count: number;
  /** 因上限被截断而未纳入的条目数 */
  truncated: number;
}

/**
 * P4（**纯函数**）：把命中回放检查点的条目构造为 `replacements`。
 *
 * 替换内容 = 剥离 `providerReplay` 后的消息副本，与宿主 `stripCompactionReplayCheckpoint` 同语义。
 * 幂等性：剥离后该条目不再携带 `providerReplay`，下次 `detectReplayCheckpointEntries` 自然返回 0，
 * 因此**无需额外幂等标记** —— 不会重复改写同一条目。
 */
export function buildReplayStripReplacements(
  entries: readonly VisibleTranscriptEntry[],
  maxEntries: number = TRANSCRIPT_REWRITE_MAX_ENTRIES,
): ReplayStripPlan {
  const replacements: Array<{ entryId: string; message: Record<string, unknown> }> = [];
  let truncated = 0;

  for (const e of entries) {
    const message = e.message;
    if (!message || typeof message !== 'object') continue;
    if (message.role !== 'assistant') continue;
    const replay = (message as Record<string, unknown>).providerReplay;
    if (!replay || typeof replay !== 'object') continue;
    if (!COMPACTION_REPLAY_TYPES.includes((replay as { type?: unknown }).type as string)) continue;

    const replaySafe: Record<string, unknown> = { ...message };
    delete replaySafe.providerReplay;
    // 与宿主一致：无差异则不纳入（否则宿主 findTranscriptRewriteMatches 会判定 no-op）
    if (JSON.stringify(message) === JSON.stringify(replaySafe)) continue;

    if (replacements.length >= maxEntries) {
      truncated++;
      continue;
    }
    replacements.push({ entryId: e.entryId, message: replaySafe });
  }

  return { replacements, count: replacements.length, truncated };
}
