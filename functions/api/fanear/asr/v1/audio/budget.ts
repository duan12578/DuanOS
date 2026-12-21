// 预算网关（2026-12-20 第13次会议 P0 第二步；Gemini 设计 + Grok 审核修正）
// 日级计数存 KV 为硬限制；分钟级限速是进程内软限制——多 isolate 不共享
// 内存，无法精确全局限速，只作削峰，注释明示。
// 参数：日硬上限 250（免费 300 留缓冲）、积压池 60/天、新录音优先、
// 20/min 软限、最小提交间隔 3.5s（deny 等待至少 20s，防轮询空转写 KV）、
// KV 写入 700 停积压 / 900 只保新录音 / 980 硬停。
// 治写放大（2026-12-21，Gemini 方案 + Grok 修改后通过）：
// B. kvPuts 单独按 UTC 日计数（asr-kvputs:<UTC日>），与太平洋日提交计数
//    解耦——旧版 kvPuts 随太平洋日键走，UTC 08:00 北京重置后计数不归零、
//    刹车口径错位。切换当日旧键 kvPuts 不迁移、接受清零（当日 KV 已超限
//    被挡，清零只影响刹车判断不影响真实配额，次日 UTC 口径即准确）。
// D. flush 节流：脏>=10 或 60s；接近 KV 限额（>=700）激进 flush
//    （脏>=3 或 15s），刹车判断要准，宁可多写几次计数键。

export interface BudgetKv {
  get(k: string): Promise<string | null>;
  put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void>;
}

export const BUDGET_DAILY_HARD = 250;
export const BUDGET_BACKLOG_DAILY = 60;
export const BUDGET_PER_MINUTE_SOFT = 20;
export const BUDGET_MIN_INTERVAL_MS = 3500;
export const BUDGET_DENY_WAIT_MS = 20_000;
export const BUDGET_KV_STOP_BACKLOG = 700;
export const BUDGET_KV_NEW_ONLY = 900;
export const BUDGET_KV_HARD = 980;
const BUDGET_TTL_SECONDS = 3 * 86400;
const STATE_REFRESH_MS = 15_000;

export type BudgetPriority = 'new' | 'backlog';

export interface BudgetState {
  day: string;
  total: number;
  backlog: number;
  updated_at: number;
}

export interface KvPutsState {
  day: string; // UTC 日
  kvPuts: number;
  updated_at: number;
}

export function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

// deny 的 Retry-After 秒数：retryAt 是固定窗口（UTC/太平洋午夜或分钟边界），
// 同一窗口内多次 deny 返回递减的剩余秒数，不随轮询漂移；下限 20s 防空转，
// 上限 3600s 防 App 长睡错过恢复。
export function budgetRetryAfterSeconds(retryAt: number | undefined, nowMs = Date.now()): number {
  const waitMs = (retryAt ?? nowMs + 60_000) - nowMs;
  return Math.min(3600, Math.max(20, Math.ceil(waitMs / 1000)));
}

export interface BudgetDecision {
  allowed: boolean;
  reason?: string;
  retryAt?: number;
}

export function getPacificDayKey(nowMs: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const o: Record<string, string> = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
  return `${o.year}-${o.month}-${o.day}`;
}

export function getMsUntilNextPacificMidnight(nowMs: number): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = (t: number) => {
    const o: Record<string, number> = {};
    for (const part of fmt.formatToParts(new Date(t))) {
      if (part.type !== 'literal') o[part.type] = Number(part.value);
    }
    o.hour %= 24;
    return o;
  };
  const offsetMs = (t: number): number => {
    const o = parts(t);
    return Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute, o.second) - Math.floor(t / 1000) * 1000;
  };
  const o = parts(nowMs);
  const pseudo = Date.UTC(o.year, o.month - 1, o.day + 1, 0, 0, 0);
  let utc = pseudo - offsetMs(nowMs);
  utc = pseudo - offsetMs(utc);
  return Math.max(0, utc - nowMs);
}

function nextUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// 进程内状态：snapshot = 已与 KV 对齐的基线；dirty = 本 isolate 未落盘增量。
// effective = snapshot + dirty。刷新时 snapshot 与 KV 值逐字段取 max：
// KV 含其他 isolate 增量时吸收之（dirty 是本机未落盘量、不在 KV 中，不双计）；
// KV 最终一致读到旧值时 max 防倒退。flush 后 snapshot=落盘值、dirty 清零。
interface MemState {
  day: string; // 太平洋日（提交计数）
  kvDay: string; // UTC 日（KV 写入计数）
  snapshot: { total: number; backlog: number };
  dirty: { total: number; backlog: number };
  snapshotKvPuts: number;
  dirtyKvPuts: number;
  lastFlushAt: number;
  lastRefreshAt: number;
  lastSubmitAt: number;
  submitTimes: number[];
}

let mem: MemState | null = null;

export function _resetBudgetMemForTest(): void {
  mem = null;
}

function freshMem(day: string, kvDay: string, nowMs: number): MemState {
  return {
    day,
    kvDay,
    snapshot: { total: 0, backlog: 0 },
    dirty: { total: 0, backlog: 0 },
    snapshotKvPuts: 0,
    dirtyKvPuts: 0,
    lastFlushAt: nowMs,
    lastRefreshAt: 0,
    lastSubmitAt: 0,
    submitTimes: [],
  };
}

function effective(m: MemState): { total: number; backlog: number; kvPuts: number } {
  return {
    total: m.snapshot.total + m.dirty.total,
    backlog: m.snapshot.backlog + m.dirty.backlog,
    kvPuts: m.snapshotKvPuts + m.dirtyKvPuts,
  };
}

async function ensureState(kv: BudgetKv, nowMs: number): Promise<MemState> {
  const day = getPacificDayKey(nowMs);
  const kvDay = getUtcDayKey(nowMs);
  if (!mem) mem = freshMem(day, kvDay, nowMs);
  const m = mem;
  // 太平洋日切换只清提交计数，UTC 日切换只清 kvPuts，互不影响
  if (m.day !== day) {
    m.day = day;
    m.snapshot = { total: 0, backlog: 0 };
    m.dirty = { total: 0, backlog: 0 };
    m.lastRefreshAt = 0;
  }
  if (m.kvDay !== kvDay) {
    m.kvDay = kvDay;
    m.snapshotKvPuts = 0;
    m.dirtyKvPuts = 0;
    m.lastRefreshAt = 0;
  }
  if (nowMs - m.lastRefreshAt >= STATE_REFRESH_MS) {
    m.lastRefreshAt = nowMs;
    try {
      const raw = await kv.get(`asr-budget:${day}`);
      if (raw) {
        const s = JSON.parse(raw) as Partial<BudgetState>;
        if (s.day === day) {
          m.snapshot.total = Math.max(m.snapshot.total, Number(s.total) || 0);
          m.snapshot.backlog = Math.max(m.snapshot.backlog, Number(s.backlog) || 0);
        }
      }
      const rawKv = await kv.get(`asr-kvputs:${kvDay}`);
      if (rawKv) {
        const s = JSON.parse(rawKv) as Partial<KvPutsState>;
        if (s.day === kvDay) {
          m.snapshotKvPuts = Math.max(m.snapshotKvPuts, Number(s.kvPuts) || 0);
        }
      }
    } catch { /* KV 读失败用进程内计数，不阻断 */ }
  }
  return m;
}

async function maybeFlush(kv: BudgetKv, m: MemState, nowMs: number, force = false): Promise<void> {
  const dirtyTotal = m.dirty.total + m.dirtyKvPuts; // backlog 是 total 子集，不重复计
  if (dirtyTotal === 0) return;
  const eff = effective(m);
  // D. flush 节流：脏>=10 或 60s；接近 KV 限额（>=700）激进 flush 脏>=3 或 15s
  const [dirtyThreshold, intervalMs] = eff.kvPuts >= BUDGET_KV_STOP_BACKLOG ? [3, 15_000] : [10, 60_000];
  if (!force && dirtyTotal < dirtyThreshold && nowMs - m.lastFlushAt < intervalMs) return;
  const writeBudget = m.dirty.total > 0;
  // flush 自身的 put 也计数：预算键（有提交增量时）+ kvputs 键恒写
  m.dirtyKvPuts += writeBudget ? 2 : 1;
  const effAfter = effective(m);
  try {
    if (writeBudget) {
      const state: BudgetState = {
        day: m.day, total: effAfter.total, backlog: effAfter.backlog, updated_at: nowMs,
      };
      await kv.put(`asr-budget:${m.day}`, JSON.stringify(state), { expirationTtl: BUDGET_TTL_SECONDS });
    }
    const kvState: KvPutsState = { day: m.kvDay, kvPuts: effAfter.kvPuts, updated_at: nowMs };
    await kv.put(`asr-kvputs:${m.kvDay}`, JSON.stringify(kvState), { expirationTtl: BUDGET_TTL_SECONDS });
    m.snapshot = { total: effAfter.total, backlog: effAfter.backlog };
    m.dirty = { total: 0, backlog: 0 };
    m.snapshotKvPuts = effAfter.kvPuts;
    m.dirtyKvPuts = 0;
    m.lastFlushAt = nowMs;
  } catch { /* KV 满时保留 dirty，下次再刷（计数偏保守可接受） */ }
}

// 所有 ASR KV put 的统一封装：自动 trackKvPut，禁止裸 put（Grok 审核 P0）。
export async function budgetKvPut(
  kv: BudgetKv, key: string, value: string, opts?: { expirationTtl?: number }, nowMs = Date.now(),
): Promise<void> {
  const m = await ensureState(kv, nowMs);
  m.dirtyKvPuts += 1;
  await kv.put(key, value, opts);
  await maybeFlush(kv, m, nowMs);
}

export async function trackKvPut(kv: BudgetKv, nowMs = Date.now()): Promise<void> {
  const m = await ensureState(kv, nowMs);
  m.dirtyKvPuts += 1;
  await maybeFlush(kv, m, nowMs);
}

export function isNewRecordingTask(
  job: { priority?: string; created_at?: string; fail_count?: number },
  nowMs = Date.now(),
): boolean {
  const createdMs = job.created_at ? Date.parse(job.created_at) : NaN;
  const samePacificDay = Number.isFinite(createdMs)
    && getPacificDayKey(createdMs) === getPacificDayKey(nowMs);
  if (job.priority === 'new') return samePacificDay; // 隔夜未转完的新段次日归积压池
  if (job.priority === 'backlog') return false;
  // 存量任务无 priority：当日创建视为新录音，其余积压
  return samePacificDay;
}

export async function checkBudget(
  kv: BudgetKv,
  opts: { priority: BudgetPriority; nowMs?: number },
): Promise<BudgetDecision> {
  const nowMs = opts.nowMs ?? Date.now();
  const m = await ensureState(kv, nowMs);
  const eff = effective(m);
  const pacificRetry = nowMs + getMsUntilNextPacificMidnight(nowMs) + Math.floor(Math.random() * 90_000);

  if (eff.kvPuts >= BUDGET_KV_HARD) {
    return { allowed: false, reason: 'kv-hard-980', retryAt: nextUtcMidnight(nowMs) };
  }
  if (opts.priority === 'backlog' && eff.kvPuts >= BUDGET_KV_NEW_ONLY) {
    return { allowed: false, reason: 'kv-new-only-900', retryAt: nextUtcMidnight(nowMs) };
  }
  if (opts.priority === 'backlog' && eff.kvPuts >= BUDGET_KV_STOP_BACKLOG) {
    return { allowed: false, reason: 'kv-stop-backlog-700', retryAt: nextUtcMidnight(nowMs) };
  }
  if (eff.total >= BUDGET_DAILY_HARD) {
    return { allowed: false, reason: 'daily-hard-250', retryAt: pacificRetry };
  }
  if (opts.priority === 'backlog' && eff.backlog >= BUDGET_BACKLOG_DAILY) {
    return { allowed: false, reason: 'backlog-pool-60', retryAt: pacificRetry };
  }
  // 分钟级软限制（多 isolate 不共享，只削峰；日级 KV 计数才是硬限制）
  m.submitTimes = m.submitTimes.filter((t) => nowMs - t < 60_000);
  // 分钟类 deny 对齐到固定分钟窗口（至少等 BUDGET_DENY_WAIT_MS），
  // 同窗口多次轮询 retryAt 不漂移，App 按 Retry-After 退避不空转
  const minuteWindowRetry = Math.ceil((nowMs + BUDGET_DENY_WAIT_MS) / 60_000) * 60_000;
  if (m.submitTimes.length >= BUDGET_PER_MINUTE_SOFT) {
    return { allowed: false, reason: 'minute-soft-20', retryAt: minuteWindowRetry };
  }
  if (m.lastSubmitAt && nowMs - m.lastSubmitAt < BUDGET_MIN_INTERVAL_MS) {
    return { allowed: false, reason: 'min-interval', retryAt: minuteWindowRetry };
  }
  return { allowed: true };
}

// 提交上游前记账。并发下 check 与 record 之间可能超发，接受在缓冲余量内
// （250 vs 免费 300）；record 后超限记日志便于事后核对。
export async function recordSubmission(
  kv: BudgetKv,
  opts: { priority: BudgetPriority; nowMs?: number },
): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now();
  const m = await ensureState(kv, nowMs);
  m.dirty.total += 1;
  if (opts.priority === 'backlog') m.dirty.backlog += 1;
  m.lastSubmitAt = nowMs;
  m.submitTimes.push(nowMs);
  const eff = effective(m);
  if (eff.total > BUDGET_DAILY_HARD) {
    console.warn(`[asr-budget] daily total ${eff.total} exceeds hard ${BUDGET_DAILY_HARD} (concurrent overshoot)`);
  }
  await maybeFlush(kv, m, nowMs);
}
