import type { Env, PagesContext } from '../../../../../_lib/types.ts';
import { isSupportedMime, parseTranscribeResponse, type WordItem } from '../../../transcribe.ts';
import { acquire, coordinator, reserve } from '../../../../../_lib/recordings.ts';
import { budgetKvPut } from './budget.ts';

export interface AsrSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

interface UploadedFileInfo {
  uri: string;
  mimeType: string;
  name: string;
  state: string;
}

const MAX_ASR_BYTES = 25 * 1024 * 1024;
const POLL_INTERVAL_MS = 2000;
const MAX_POLL_ATTEMPTS = 15;
const GAP_THRESHOLD_SECONDS = 1.0;
const ASR_KV_TTL_SECONDS = 86400;

const EXT_TO_MIME: Record<string, string> = {
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
};

const encoder = new TextEncoder();

export function transcriptionConfigForAttempt(attempt: number): Record<string, unknown> {
  if (attempt <= 1) return { language_codes: ['zh-CN'], mode: { type: 'verbatim', timestamp_granularities: ['word'] } };
  if (attempt === 2) return { language_codes: ['zh-CN'], mode: { type: 'verbatim' } };
  return { language_codes: ['zh-CN'], mode: 'smart' };
}

export function asrKvKey(id: string): string {
  return `asr:${id}`;
}


// --- P0 止血（2026-12-20 第13次会议）：429/503 不计失败、全局熔断 ---
// 免费档 300 次/天按太平洋午夜重置。旧逻辑把 429 计入 fail_count（上限12），
// App 轮询在额度耗尽期把任务轮询成终局；且积压/新段无隔离一次烧光额度。
export const ASR_BREAKER_KV_KEY = 'asr-breaker';
export const ASR_BREAKER_THRESHOLD = 3;

export function isTransientUpstreamStatus(status: number): boolean {
  return status === 429 || status === 503;
}

// P0.1（2026-12-20）：只认明确日限额信号。每分钟限流文本同样含
// "Rate limit exceeded for model ... (limit: 30 requests per minute)"，
// 旧正则的 quota / rate limit exceeded for model 通配把它误判为日限额，
// 熔断误开到次日重置。per minute 类一律不是 daily。
export function isDailyQuotaError(status: number, detail: string): boolean {
  if (status !== 429) return false;
  if (/per minute|per_minute|requests\/min|tokens\/min/i.test(detail)) return false;
  return /\bper day\b|\bdaily\b|requests\/day|day limit/i.test(detail);
}

// 解析上游 "retry in ~2h56m" / "retry in 30s" / "retry in 1m30s"，返回 ms。
export function parseRetryInMs(detail: string): number | null {
  const m = /retry in ~?\s*(?:(\d+(?:\.\d+)?)h)?\s*(?:(\d+(?:\.\d+)?)m(?:in)?)?\s*(?:(\d+(?:\.\d+)?)s)?/i.exec(detail);
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  const ms = (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000;
  return ms > 0 ? ms : null;
}

// 下一次太平洋午夜（额度重置）的 epoch ms，含夏令时（北京 15:00/16:00）。
export function nextQuotaResetAt(nowMs: number): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = (t: number) => {
    const o: Record<string, number> = {};
    for (const part of fmt.formatToParts(new Date(t))) {
      if (part.type !== 'literal') o[part.type] = Number(part.value);
    }
    o.hour = o.hour % 24;
    return o;
  };
  const offsetMs = (t: number): number => {
    const o = parts(t);
    return Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute, o.second) - Math.floor(t / 1000) * 1000;
  };
  const o = parts(nowMs);
  // 太平洋明日 00:00 的伪 UTC，再减去该时刻的时区偏移（迭代两次收敛 DST）
  const pseudo = Date.UTC(o.year, o.month - 1, o.day + 1, 0, 0, 0);
  let utc = pseudo - offsetMs(nowMs);
  utc = pseudo - offsetMs(utc);
  return utc;
}

export interface AsrBreakerState { count: number; until: number; updated_at: number }

export async function readBreaker(kv: { get(k: string): Promise<string | null> }, nowMs = Date.now()): Promise<AsrBreakerState | null> {
  const rawState = await readBreakerRaw(kv);
  return rawState && rawState.until > nowMs ? rawState : null;
}

// 原始熔断状态（含已过期但 count>0）：clearBreakerCount 靠它判断要不要写
async function readBreakerRaw(kv: { get(k: string): Promise<string | null> }): Promise<AsrBreakerState | null> {
  try {
    const raw = await kv.get(ASR_BREAKER_KV_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AsrBreakerState;
    return typeof parsed.until === 'number' ? parsed : null;
  } catch { return null; }
}

// 记录一次 429/503：daily 类立即熔断到重置；普通类（每分钟限流等）
// 连续 3 次短熔断 5 分钟（P0.1：30 分钟会把正常限流拖死）。
// 返回熔断截止（0=未熔断）。状态变化才写 KV。
export async function recordTransientHit(
  kv: { get(k: string): Promise<string | null>; put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void> },
  opts: { daily: boolean; nowMs?: number },
): Promise<number> {
  const nowMs = opts.nowMs ?? Date.now();
  let prev: AsrBreakerState | null = null;
  try {
    const raw = await kv.get(ASR_BREAKER_KV_KEY);
    if (raw) prev = JSON.parse(raw) as AsrBreakerState;
  } catch { /* ignore */ }
  const recent = prev && nowMs - (prev.updated_at ?? 0) < 3600_000;
  const count = opts.daily ? ASR_BREAKER_THRESHOLD : (recent ? (prev?.count ?? 0) + 1 : 1);
  const until = opts.daily
    ? nextQuotaResetAt(nowMs)
    : count >= ASR_BREAKER_THRESHOLD ? nowMs + 5 * 60_000 : 0;
  const next: AsrBreakerState = { count, until, updated_at: nowMs };
  if (!prev || prev.count !== next.count || prev.until !== next.until) {
    try { await budgetKvPut(kv, ASR_BREAKER_KV_KEY, JSON.stringify(next), { expirationTtl: ASR_KV_TTL_SECONDS }); } catch { /* KV满时不阻断 */ }
  }
  // 同步本 isolate 熔断缓存，刚开的熔断立刻能短路轮询，不等 30s TTL
  breakerCache = { state: until > nowMs ? next : null, fetchedAt: nowMs };
  return until;
}

// --- 治 KV 读放大（2026-12-21，Gemini 设计 + Grok 审核）---
// 熔断期 App 对积压段高频轮询，旧路径每 poll 读任务键+熔断键 2 次，
// 270 读/分钟，10 万/天读上限半天打满（12-20 晚已打满挡到次日 08:00）。
// 改法：熔断状态 isolate 内缓存 30s；熔断开且非 fresh 段，GET 在读任务键
// 之前直接回 200 processing + Retry-After，零 KV 读。
// 取舍：保持 200 processing 不改 429——App 对 429 可能报错/触发重试风暴，
// processing 是其既有等待语义，Retry-After 只是建议间隔。
// 局限（Grok 指出）：内存缓存/fresh 集合只在本 isolate 有效，多 isolate
// 各自缓存，效果打折；靠 30s TTL 把每 isolate 的熔断读压到 ≤2/分钟，
// 积压轮询的任务键读则在每个 isolate 都被短路。短路计数随缓存刷新打日志监控。
export const ASR_BREAKER_CACHE_TTL_MS = 30_000;
export const ASR_FRESH_JOB_MS = 120_000;

let breakerCache: { state: AsrBreakerState | null; fetchedAt: number } | null = null;
let breakerShortCircuits = 0;
const freshJobs = new Map<string, number>();

export function registerFreshJob(id: string, nowMs = Date.now()): void {
  freshJobs.set(id, nowMs);
  if (freshJobs.size > 512) {
    for (const [k, t] of freshJobs) if (nowMs - t > ASR_FRESH_JOB_MS) freshJobs.delete(k);
  }
}

// 新段 120s 内保读：刚建的任务熔断期也要能读到真实状态（如已完成/失败），
// 不被短路成假 processing。created_at 在任务键里、读它就违背短路目的，
// 且 job id 是 UUID 无时间戳，故用 POST 时登记的内存 fresh 集合（Grok 方案）。
// 未知 id（别的 isolate 建的/超过 120s）熔断期一律短路回 processing，
// 风险是已完成段在熔断解除前拿不到文本——熔断本就意味着上游不可用，
// 解除后首轮轮询即恢复真实状态，可接受。
export function isFreshJob(id: string, nowMs = Date.now()): boolean {
  const t = freshJobs.get(id);
  return t !== undefined && nowMs - t <= ASR_FRESH_JOB_MS;
}

export async function readBreakerCached(
  kv: { get(k: string): Promise<string | null> },
  nowMs = Date.now(),
): Promise<AsrBreakerState | null> {
  if (breakerCache && nowMs - breakerCache.fetchedAt < ASR_BREAKER_CACHE_TTL_MS) {
    const s = breakerCache.state;
    return s && s.until > nowMs ? s : null;
  }
  if (breakerShortCircuits > 0) {
    console.log(`[asr] breaker poll short-circuits in last cache window: ${breakerShortCircuits}`);
    breakerShortCircuits = 0;
  }
  const rawState = await readBreakerRaw(kv);
  breakerCache = { state: rawState, fetchedAt: nowMs };
  return rawState && rawState.until > nowMs ? rawState : null;
}

export function noteBreakerShortCircuit(): void {
  breakerShortCircuits++;
}

export function _resetAsrPollCacheForTest(): void {
  breakerCache = null;
  breakerShortCircuits = 0;
  freshJobs.clear();
}

// 上游提交成功后清零连续计数（治写放大 C）：仅 count>0 才写 KV，
// 判断优先走内存缓存——缓存新鲜且 count=0/无状态时零读零写；
// 旧版每次成功都读熔断键、count 非零还写，成功路径本身烧配额。
export async function clearBreakerCount(
  kv: { get(k: string): Promise<string | null>; put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void> },
  nowMs = Date.now(),
): Promise<void> {
  try {
    let prev: AsrBreakerState | null;
    if (breakerCache && nowMs - breakerCache.fetchedAt < ASR_BREAKER_CACHE_TTL_MS) {
      prev = breakerCache.state;
    } else {
      prev = await readBreakerRaw(kv);
      breakerCache = { state: prev, fetchedAt: nowMs };
    }
    if (!prev || !prev.count) return; // count=0 不写
    if (prev.until > nowMs) return; // 熔断期内不提前解除
    await budgetKvPut(kv, ASR_BREAKER_KV_KEY, JSON.stringify({ count: 0, until: 0, updated_at: nowMs }), { expirationTtl: ASR_KV_TTL_SECONDS });
    breakerCache = { state: { count: 0, until: 0, updated_at: nowMs }, fetchedAt: nowMs };
  } catch { /* ignore */ }
}

// transient 失败的等待截止：daily 等重置；普通类（每分钟限流）短退避
// 60 秒起、指数翻倍、上限 5 分钟；上游给了 retry in 则按其等待（+5 秒
// 缓冲，上限 4 小时防误解析拖死）。P0.1 前普通类 30 分钟起步过长。
export function transientWaitUntil(daily: boolean, hits: number, nowMs = Date.now(), detail = ''): number {
  if (daily) return nextQuotaResetAt(nowMs);
  const backoff = Math.min(5 * 60_000, 60_000 * 2 ** Math.min(Math.max(hits - 1, 0), 3));
  const retryIn = parseRetryInMs(detail);
  const wait = retryIn ? Math.max(backoff, Math.min(retryIn + 5_000, 4 * 3600_000)) : backoff;
  return nowMs + wait;
}

export function asrHashKvKey(hash: string): string {
  return `asr-hash:${hash}`;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 自动切片：15 分钟密集段整段提交会被 Gemini 以 interaction failed 拒绝，
// 默认切 3x300 秒逐段提交，子段失败再细切，用户无需手动重试。
export interface AsrSlice {
  start: number;
  end: number;
}

export const ASR_SLICE_SECONDS = 300;
// 2026-12-16 实测：75 秒最小片仍有 interaction failed（密集段/多段同时重试突发），
// 故细切下限降到 38 秒，配合 [id].ts 最小片多次重试自动恢复，不靠用户手动重试。
export const ASR_MIN_SLICE_SECONDS = 38;
export const ASR_ASSUMED_DURATION_SECONDS = 900;

export function initialSlicePlan(
  durationSeconds = ASR_ASSUMED_DURATION_SECONDS,
  sliceSeconds = ASR_SLICE_SECONDS,
): AsrSlice[] {
  const slices: AsrSlice[] = [];
  for (let start = 0; start < durationSeconds; start += sliceSeconds) {
    slices.push({ start, end: Math.min(durationSeconds, start + sliceSeconds) });
  }
  return slices.length > 0 ? slices : [{ start: 0, end: sliceSeconds }];
}

// 短段（如 10 秒尾段）若按 900 秒假设切片，end_offset 超出实际时长会被
// Gemini 拒绝而 failed。故先从容器头解析实际时长，解析不了才回退 900 秒。
export function probeAudioDurationSeconds(
  bytes: Uint8Array,
  mimeType?: string,
): number | null {
  try {
    const mime = (mimeType ?? '').toLowerCase();
    let duration: number | null = null;
    if (mime.includes('wav') || isRiffWave(bytes)) {
      duration = probeWavDurationSeconds(bytes);
    }
    if (duration === null && (mime.includes('mp4') || mime.includes('m4a') || !mime)) {
      duration = probeMp4DurationSeconds(bytes);
    }
    if (duration === null && !mime) {
      duration = probeWavDurationSeconds(bytes);
    }
    if (duration === null || !Number.isFinite(duration) || duration <= 0 || duration > 86400) {
      return null;
    }
    return duration;
  } catch {
    return null;
  }
}

function isRiffWave(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, 4) === 'RIFF' &&
    asciiAt(bytes, 8, 4) === 'WAVE'
  );
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(bytes[offset + i] ?? 0);
  return s;
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000 +
      ((bytes[offset + 1] ?? 0) << 16) +
      ((bytes[offset + 2] ?? 0) << 8) +
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function u32le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

// WAV: fmt chunk 的 byteRate + data chunk 大小 => 时长 = dataSize / byteRate
function probeWavDurationSeconds(bytes: Uint8Array): number | null {
  if (!isRiffWave(bytes)) return null;
  let byteRate = 0;
  let dataSize: number | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = asciiAt(bytes, offset, 4);
    const chunkSize = u32le(bytes, offset + 4);
    const body = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && body + 16 <= bytes.length) {
      byteRate = u32le(bytes, body + 8);
    } else if (chunkId === 'data') {
      // 流式录音可能写 0xFFFFFFFF 占位，此时以文件剩余字节为准
      dataSize =
        chunkSize === 0xffffffff ? bytes.length - body : Math.min(chunkSize, bytes.length - body);
      break;
    }
    if (chunkSize === 0xffffffff) break;
    offset = body + chunkSize + (chunkSize % 2);
  }
  if (!byteRate || dataSize === null || dataSize <= 0) return null;
  return dataSize / byteRate;
}

// MP4/M4A: moov/mvhd（或 trak/mdia/mdhd）的 timescale + duration
function probeMp4DurationSeconds(bytes: Uint8Array): number | null {
  const mvhd = findBox(bytes, 0, bytes.length, ['moov', 'mvhd']);
  const fromMvhd = mvhd ? durationFromMvhdLike(bytes, mvhd) : null;
  if (fromMvhd !== null) return fromMvhd;
  const mdhd = findBox(bytes, 0, bytes.length, ['moov', 'trak', 'mdia', 'mdhd']);
  return mdhd ? durationFromMvhdLike(bytes, mdhd) : null;
}

interface BoxRange {
  bodyStart: number;
  bodyEnd: number;
}

function findBox(
  bytes: Uint8Array,
  start: number,
  end: number,
  path: string[],
): BoxRange | null {
  let offset = start;
  while (offset + 8 <= end && offset + 8 <= bytes.length) {
    let size = u32be(bytes, offset);
    const type = asciiAt(bytes, offset + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      // 64 位 largesize；录音文件不会超过 2^53，取高低 32 位合成
      if (offset + 16 > bytes.length) return null;
      size = u32be(bytes, offset + 8) * 0x100000000 + u32be(bytes, offset + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset; // box 延伸到父容器末尾
    }
    if (size < headerSize) return null;
    const bodyStart = offset + headerSize;
    const bodyEnd = Math.min(end, offset + size, bytes.length);
    if (type === path[0]) {
      if (path.length === 1) return { bodyStart, bodyEnd };
      const nested = findBox(bytes, bodyStart, bodyEnd, path.slice(1));
      if (nested) return nested;
      // 同名容器可能有多个（如多条 trak），继续找下一个
    }
    offset += size;
  }
  return null;
}

function durationFromMvhdLike(bytes: Uint8Array, box: BoxRange): number | null {
  const { bodyStart, bodyEnd } = box;
  if (bodyStart + 4 > bodyEnd) return null;
  const version = bytes[bodyStart];
  let timescale: number;
  let duration: number;
  if (version === 1) {
    // version/flags(4) creation(8) modification(8) timescale(4) duration(8)
    if (bodyStart + 32 > bodyEnd) return null;
    timescale = u32be(bytes, bodyStart + 20);
    duration = u32be(bytes, bodyStart + 24) * 0x100000000 + u32be(bytes, bodyStart + 28);
  } else if (version === 0) {
    // version/flags(4) creation(4) modification(4) timescale(4) duration(4)
    if (bodyStart + 20 > bodyEnd) return null;
    timescale = u32be(bytes, bodyStart + 12);
    duration = u32be(bytes, bodyStart + 16);
  } else {
    return null;
  }
  if (!timescale || !duration) return null;
  return duration / timescale;
}

export function splitSlice(slice: AsrSlice): AsrSlice[] | null {
  const span = slice.end - slice.start;
  if (span <= ASR_MIN_SLICE_SECONDS) return null;
  const mid = slice.start + Math.floor(span / 2);
  return [
    { start: slice.start, end: mid },
    { start: mid, end: slice.end },
  ];
}

export function sliceInteractionPayload(
  fileUri: string,
  mimeType: string,
  slice: AsrSlice,
): Record<string, unknown> {
  return {
    model: 'gemini-transcribe-1',
    background: true,
    store: true,
    input: [
      {
        type: 'audio',
        uri: fileUri,
        mime_type: mimeType,
        processing: {
          type: 'static',
          start_offset: `${slice.start}s`,
          end_offset: `${slice.end}s`,
        },
      },
    ],
    generation_config: {
      transcription_config: transcriptionConfigForAttempt(2),
    },
  };
}

export function mergeSliceTexts(texts: string[]): string {
  return texts.map((t) => t.trim()).filter(Boolean).join('\n');
}

export function parseInteractionId(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null;
  const obj = json as Record<string, unknown>;
  if (typeof obj.id === 'string' && obj.id.trim()) {
    return obj.id.trim();
  }
  if (typeof obj.name === 'string' && obj.name.trim()) {
    return obj.name.trim();
  }
  return null;
}

export function interactionStatus(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const obj = json as Record<string, unknown>;
  return typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
}

export function mimeFromFilename(name: string): string | null {
  if (!name || typeof name !== 'string') return null;
  const clean = name.split('?')[0]?.split('#')[0]?.trim().toLowerCase() ?? '';
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx < 0 || dotIdx === clean.length - 1) return null;
  const ext = clean.slice(dotIdx + 1);
  return EXT_TO_MIME[ext] ?? null;
}

export function parseOffsetSeconds(s?: string): number {
  if (typeof s !== 'string') return 0;
  const trimmed = s.trim();
  if (!trimmed) return 0;
  const match = /^([+-]?\d+(?:\.\d+)?)s?$/i.exec(trimmed);
  if (!match) return 0;
  const num = Number.parseFloat(match[1]);
  return Number.isFinite(num) ? num : 0;
}

export function groupWordsToSegments(words: WordItem[]): AsrSegment[] {
  if (!Array.isArray(words) || words.length === 0) return [];

  const segments: AsrSegment[] = [];
  let currentWords: WordItem[] = [];
  let currentStart = 0;
  let currentEnd = 0;

  const flush = () => {
    if (currentWords.length === 0) return;
    const text = currentWords.map((w) => w.text ?? '').join('');
    segments.push({
      id: segments.length,
      start: currentStart,
      end: Math.max(currentStart, currentEnd),
      text,
    });
    currentWords = [];
  };

  for (const w of words) {
    if (!w || typeof w !== 'object') continue;
    const wStart = parseOffsetSeconds(w.start_offset);
    const wEnd = w.end_offset !== undefined ? parseOffsetSeconds(w.end_offset) : wStart;
    const wText = typeof w.text === 'string' ? w.text : '';

    if (currentWords.length === 0) {
      currentWords.push(w);
      currentStart = wStart;
      currentEnd = Math.max(wStart, wEnd);
    } else {
      const gap = wStart - currentEnd;
      if (gap > GAP_THRESHOLD_SECONDS) {
        flush();
        currentWords.push(w);
        currentStart = wStart;
        currentEnd = Math.max(wStart, wEnd);
      } else {
        currentWords.push(w);
        if (wEnd > currentEnd) {
          currentEnd = wEnd;
        }
      }
    }

    if (/[。！？!?]\s*$/.test(wText)) {
      flush();
    }
  }

  flush();
  return segments;
}

export function openAiErrorResponse(
  message: string,
  status: number,
  type = 'invalid_request_error',
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
      },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );
}

export function redactKey(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join('***');
}

export function truncateDetail(raw: string, apiKey?: string): string {
  return redactKey(raw, apiKey).slice(0, 500);
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(digest);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function authenticate(request: Request, env: Env): Promise<Response | null> {
  const secret = env.FANEAR_WEBHOOK_SECRET;
  if (!secret || secret.length < 32) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  const authHeader = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) {
    return openAiErrorResponse('Unauthorized', 401, 'authentication_error');
  }

  const [providedHash, expectedHash] = await Promise.all([
    sha256Bytes(match[1]),
    sha256Bytes(secret),
  ]);
  if (!constantTimeEqual(providedHash, expectedHash)) {
    return openAiErrorResponse('Unauthorized', 401, 'authentication_error');
  }

  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUploadedFile(raw: unknown): UploadedFileInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const target =
    r.file && typeof r.file === 'object' ? (r.file as Record<string, unknown>) : r;
  const uri = typeof target.uri === 'string' ? target.uri : '';
  const mimeType = typeof target.mimeType === 'string' ? target.mimeType : '';
  const name = typeof target.name === 'string' ? target.name : '';
  const state = typeof target.state === 'string' ? target.state : '';
  if (!uri || !name) return null;
  return { uri, mimeType, name, state };
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;

  if (request.method !== 'POST') {
    return openAiErrorResponse('Method not allowed', 405, 'invalid_request_error');
  }

  const authErr = await authenticate(request, env);
  if (authErr) {
    return authErr;
  }

  let formData: any;
  try {
    formData = await request.formData();
  } catch {
    return openAiErrorResponse('Invalid multipart form data', 400, 'invalid_request_error');
  }

  const fileField = formData.get('file');
  if (
    !fileField ||
    typeof fileField !== 'object' ||
    typeof (fileField as Blob).arrayBuffer !== 'function'
  ) {
    return openAiErrorResponse('Missing file field', 400, 'invalid_request_error');
  }

  const fileObj = fileField as Blob & { name?: string; type?: string; size?: number };
  const fileName = typeof fileObj.name === 'string' ? fileObj.name : '';
  const rawType = typeof fileObj.type === 'string' ? fileObj.type.trim() : '';

  let mime: string | null = null;
  if (rawType && isSupportedMime(rawType)) {
    mime = rawType.split(';')[0].trim().toLowerCase();
  } else {
    const inferred = mimeFromFilename(fileName);
    if (inferred && isSupportedMime(inferred)) {
      mime = inferred;
    } else {
      return openAiErrorResponse('Unsupported audio format', 400, 'invalid_request_error');
    }
  }

  const responseFormatRaw = formData.get('response_format');
  const responseFormat =
    typeof responseFormatRaw === 'string' && responseFormatRaw.trim()
      ? responseFormatRaw.trim().toLowerCase()
      : 'json';

  const preferHeader = request.headers.get('Prefer') ?? '';
  const wantsAsync =
    preferHeader.toLowerCase().includes('respond-async') && Boolean(env.DUANOS_KV);

  const audioBuffer = await fileObj.arrayBuffer();
  const byteLength = audioBuffer.byteLength;
  if (byteLength === 0) {
    return openAiErrorResponse('Audio file is empty', 400, 'invalid_request_error');
  }
  if (byteLength > MAX_ASR_BYTES) {
    return openAiErrorResponse('Audio file exceeds 25MB limit', 413, 'invalid_request_error');
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  // 音频哈希去重（上传前查）：App 在失败/空文本时反复重交同一段，
  // 2026-12-18 一天建了 101 个任务打爆免费档与 KV。同一音频已有未终局
  // 或已完成的任务时直接回原 job id，不再上传、不再新建。
  let audioHash: string | undefined;
  if (wantsAsync && env.DUANOS_KV) {
    audioHash = await sha256Hex(audioBuffer);
    try {
      const existingId = await env.DUANOS_KV.get(asrHashKvKey(audioHash));
      if (existingId) {
        const existingRaw = await env.DUANOS_KV.get(asrKvKey(existingId));
        if (existingRaw) {
          const existing = JSON.parse(existingRaw) as Record<string, unknown>;
          const done = typeof existing.completed_text === 'string' && existing.completed_text.trim();
          const fails = typeof existing.fail_count === 'number' ? existing.fail_count : 0;
          const ageMs = Date.now() - Date.parse(String(existing.created_at ?? ''));
          // 已完成或 1 小时内未撞失败上限的任务复用；终局失败不参与幂等
          // 复用（重交必须新建 task_id）、过旧才允许新建
          const terminal = existing.terminal_failed === true || fails > 12;
          if (done || (!terminal && ageMs < 3600_000)) {
            return new Response(
              JSON.stringify({ id: existingId, status: done ? 'completed' : 'processing' }),
              { status: 202, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
      }
    } catch {
      // KV 读失败不阻断转写，继续新建
    }
  }

  const lease = audioHash ? await acquire(env, 'upload:' + audioHash) : undefined;
  if (lease === null) return openAiErrorResponse('Upload in progress, retry later', 503, 'server_error');
  let created = false;
  try {
    const startRes = await fetch(
      'https://generativelanguage.googleapis.com/upload/v1beta/files',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(byteLength),
          'X-Goog-Upload-Header-Content-Type': mime,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          file: {
            display_name: fileName || 'fanear-asr',
          },
        }),
      },
    );

    if (!startRes.ok) {
      const errText = await startRes.text();
      return openAiErrorResponse(
        `Upstream upload start failed (${startRes.status}): ${truncateDetail(errText, apiKey)}`,
        502,
        'server_error',
      );
    }

    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) {
      return openAiErrorResponse(
        'Upstream upload start missing x-goog-upload-url',
        502,
        'server_error',
      );
    }

    const uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Command': 'upload, finalize',
        'X-Goog-Upload-Offset': '0',
        'Content-Length': String(byteLength),
      },
      body: audioBuffer,
    });

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      return openAiErrorResponse(
        `Upstream file upload failed (${uploadRes.status}): ${truncateDetail(errText, apiKey)}`,
        502,
        'server_error',
      );
    }

    const uploadJson = await uploadRes.json();
    let fileInfo = normalizeUploadedFile(uploadJson);
    if (!fileInfo) {
      return openAiErrorResponse(
        'Upstream upload response missing file metadata',
        502,
        'server_error',
      );
    }

    let pollCount = 0;
    while (fileInfo.state !== 'ACTIVE') {
      if (fileInfo.state === 'FAILED') {
        return openAiErrorResponse(
          `Upstream file entered FAILED state: ${fileInfo.name}`,
          502,
          'server_error',
        );
      }
      if (pollCount >= MAX_POLL_ATTEMPTS) {
        return openAiErrorResponse(
          `Timed out waiting for file ${fileInfo.name} to become ACTIVE`,
          502,
          'server_error',
        );
      }

      await sleep(POLL_INTERVAL_MS);
      pollCount++;

      const pollRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}`,
        {
          method: 'GET',
          headers: {
            'x-goog-api-key': apiKey,
          },
        },
      );

      if (!pollRes.ok) {
        const errText = await pollRes.text();
        return openAiErrorResponse(
          `Upstream file poll failed (${pollRes.status}): ${truncateDetail(errText, apiKey)}`,
          502,
          'server_error',
        );
      }

      const pollJson = await pollRes.json();
      const updated = normalizeUploadedFile(pollJson);
      if (updated) {
        fileInfo = {
          ...fileInfo,
          ...updated,
          mimeType: updated.mimeType || fileInfo.mimeType || mime,
        };
      }
    }

    const effectiveMime = fileInfo.mimeType || mime;
    const probedDuration = probeAudioDurationSeconds(new Uint8Array(audioBuffer), effectiveMime);
    const slicePlan = initialSlicePlan(probedDuration ?? ASR_ASSUMED_DURATION_SECONDS);
    const interactionPayload: Record<string, unknown> = wantsAsync
      ? sliceInteractionPayload(fileInfo.uri, effectiveMime, slicePlan[0])
      : {
          model: 'gemini-transcribe-1',
          input: [
            {
              type: 'audio',
              uri: fileInfo.uri,
              mime_type: effectiveMime,
            },
          ],
          generation_config: {
            transcription_config: transcriptionConfigForAttempt(1),
          },
        };

    const interactionBody = JSON.stringify(interactionPayload);

    // 熔断期新 POST（异步）：只建 awaiting_submit 任务回 processing，不提交上游，
    // 额度重置后由轮询推进第一片。文件已上传，file_uri 保留。
    const createAwaitingJob = async (waitUntil: number, lastError: string): Promise<Response> => {
      const jobId = crypto.randomUUID();
      try {
        await budgetKvPut(env.DUANOS_KV, asrKvKey(jobId), JSON.stringify({
          interaction_id: 'pending-quota', file_uri: fileInfo.uri, mime_type: effectiveMime,
          attempts: 1, slices: slicePlan, duration_seconds: probedDuration ?? undefined,
          slice_index: 0, slice_attempts: 0, texts: [], audio_hash: audioHash,
          awaiting_submit: true, priority: 'new', last_error: lastError, next_retry_at: waitUntil,
          created_at: new Date().toISOString(),
        }), { expirationTtl: ASR_KV_TTL_SECONDS });
      } catch {
        return openAiErrorResponse('KV write failed, retry later', 503, 'server_error');
      }
      if (audioHash) {
        try { await budgetKvPut(env.DUANOS_KV, asrHashKvKey(audioHash), jobId, { expirationTtl: ASR_KV_TTL_SECONDS }); } catch { /* ignore */ }
      }
      created = true;
      registerFreshJob(jobId);
      return new Response(JSON.stringify({ id: jobId, status: 'processing' }), { status: 202, headers: { 'Content-Type': 'application/json' } });
    };
    if (wantsAsync && env.DUANOS_KV) {
      const breaker = await readBreaker(env.DUANOS_KV);
      if (breaker) return createAwaitingJob(breaker.until, 'quota breaker open');
      // 预算网关：新录音优先池；deny 只排队回 202，不提交上游不回错误
      const budget = await reserve(env, 'new');
      if (!budget.allowed) return createAwaitingJob(budget.retryAt ?? Date.now() + 60_000, `budget:${budget.reason}`);
    } else if (coordinator(env) && !(await reserve(env, 'new')).allowed) {
      return openAiErrorResponse('Budget exhausted', 429, 'rate_limit_error');
    }

    // 不在请求内对 429/503 立即重试：配额耗尽时 1/2/4 秒重试只会加剧风暴，
    // 直接把上游状态回给 App，由其退避后重交（哈希去重保证不重复建任务）。
    const interactRes: Response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: interactionBody,
      },
    );

    if (!interactRes.ok) {
      const statusCode = interactRes.status;
      const errText = await interactRes.text();
      // 429/503（异步）：不回错误让 App 重交整段，建 awaiting 任务等额度，
      // 并记录熔断；哈希去重保证 App 重交也只回同一 job。
      if (wantsAsync && env.DUANOS_KV && isTransientUpstreamStatus(statusCode)) {
        const daily = isDailyQuotaError(statusCode, errText);
        await recordTransientHit(env.DUANOS_KV, { daily });
        return createAwaitingJob(transientWaitUntil(daily, 1, Date.now(), errText), `submit HTTP ${statusCode}: ${truncateDetail(errText, apiKey)}`);
      }
      return openAiErrorResponse(
        `Upstream transcription failed (${statusCode}): ${truncateDetail(errText, apiKey)}`,
        502,
        'server_error',
      );
    }
    if (wantsAsync && env.DUANOS_KV) await clearBreakerCount(env.DUANOS_KV);

    const interactJson = await interactRes.json();

    if (wantsAsync) {
      const interactionId = parseInteractionId(interactJson);
      if (!interactionId) {
        return openAiErrorResponse(
          'Upstream async interaction response missing id',
          502,
          'server_error',
        );
      }

      const jobId = crypto.randomUUID();
      try {
        await budgetKvPut(
          env.DUANOS_KV,
          asrKvKey(jobId),
          JSON.stringify({
            interaction_id: interactionId,
            file_uri: fileInfo.uri,
            mime_type: effectiveMime,
            attempts: 1,
            slices: slicePlan,
            duration_seconds: probedDuration ?? undefined,
            slice_index: 0,
            slice_attempts: 1,
            texts: [],
            audio_hash: audioHash,
            priority: 'new',
            created_at: new Date().toISOString(),
          }),
          { expirationTtl: ASR_KV_TTL_SECONDS },
        );
      } catch {
        // KV 写入超限等：回 503 让 App 退避，不要假装已受理
        return openAiErrorResponse('KV write failed, retry later', 503, 'server_error');
      }
      if (audioHash) {
        try {
          await budgetKvPut(env.DUANOS_KV, asrHashKvKey(audioHash), jobId, {
            expirationTtl: ASR_KV_TTL_SECONDS,
          });
        } catch {
          // 去重键写失败不影响本次任务
        }
      }

      created = true;
      registerFreshJob(jobId);
      return new Response(
        JSON.stringify({
          id: jobId,
          status: 'processing',
        }),
        {
          status: 202,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    const { transcript, words } = parseTranscribeResponse(interactJson);
    if (!transcript.trim()) {
      return openAiErrorResponse('Upstream returned empty transcript', 502, 'server_error');
    }

    if (responseFormat === 'text') {
      return new Response(transcript, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }

    if (responseFormat === 'verbose_json') {
      let segments = groupWordsToSegments(words);
      let duration = 0;
      if (words.length > 0) {
        const lastWord = words[words.length - 1];
        const endVal =
          lastWord.end_offset !== undefined
            ? parseOffsetSeconds(lastWord.end_offset)
            : parseOffsetSeconds(lastWord.start_offset);
        duration = endVal;
      }

      if (words.length === 0) {
        if (transcript.length > 0) {
          segments = [{ id: 0, start: 0, end: duration || 0, text: transcript }];
        } else {
          segments = [];
        }
      }

      return new Response(
        JSON.stringify({
          task: 'transcribe',
          language: 'zh',
          duration,
          text: transcript,
          segments,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    return new Response(
      JSON.stringify({
        text: transcript,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return openAiErrorResponse(
      `Upstream error: ${truncateDetail(message, apiKey)}`,
      502,
      'server_error',
    );
  } finally {
    await lease?.finish(created);
  }
}
