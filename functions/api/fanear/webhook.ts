/**
 * Cloudflare Pages Function: POST /api/fanear/webhook
 *
 * Receives raw FanEar transcripts (no LLM calls inside FanEar or webhook),
 * validates strict Bearer token in constant time (SHA-256), enforces rate/size/event
 * limits, normalizes into the 11-column '饭耳收件箱' schema, protects against
 * rollback/replay and formula injection, and fans out per-event via Apps Script bridge.
 */

import type { Env, KVNamespace, PagesContext } from '../../_lib/types.ts';
import {
  BridgeError,
  callBridge,
  validateBridgeConfig,
  type CallBridgeOptions,
  type FanearPayload,
  type FanearSheetStatus,
} from '../../_lib/bridge.ts';

export const MAX_REQUEST_BYTES = 1_000_000;
export const MAX_EVENTS_PER_REQUEST = 100;
export const RATE_LIMIT_WINDOW_SECONDS = 60;
export const RATE_LIMIT_MAX_REQUESTS = 60;
export const MIN_WEBHOOK_SECRET_LENGTH = 32;

export const MAX_CHUNK_ID_LENGTH = 256;
export const MAX_TITLE_LENGTH = 500;
export const MAX_SUMMARY_LENGTH = 10_000;
export const MAX_TODOS_JSON_LENGTH = 20_000;
export const MAX_RAW_JSON_LENGTH = 45_000;
export const MAX_ERROR_LENGTH = 1_000;
export const TRUNCATION_SUFFIX = '[TRUNCATED]';

const VERSION_KV_TTL_SECONDS = 60 * 60 * 24 * 90;
const MAX_RECENT_HASHES = 32;
const SHANGHAI_CUTOFF_HOUR = 4;

export const KNOWN_FANEAR_EVENT_TYPES = new Set([
  'conversation',
  'record',
  'chunk',
  'transcript',
  'utterance',
]);

export interface NormalizedFanearEvent {
  bridgePayload: FanearPayload;
  truncated: boolean;
  versionMs: number;
  versionNum?: number;
  hasExplicitVersion: boolean;
  /** True when versionMs is 0: no stable timestamp, ordering is not comparable. Hash decides change only. */
  incomparable: boolean;
}

export interface FanearEventResult {
  index: number;
  ok: boolean;
  outcome: 'created' | 'updated' | 'duplicate' | 'rejected' | 'stale' | 'failed';
  status: number;
  retryable?: boolean;
  row?: number;
  dedupeId?: string;
  chunkId?: string;
  sheetStatus?: string;
  truncated?: boolean;
  error?: string;
}

export interface FanearWebhookResponse {
  ok: boolean;
  total: number;
  created: number;
  updated: number;
  duplicates: number;
  truncated: number;
  failed: number;
  results: FanearEventResult[];
}

export interface WebhookRuntimeOptions {
  nowMs?: () => number;
  bridgeOptions?: CallBridgeOptions;
  rateLimitMax?: number;
}

interface StoredVersionRecord {
  versionMs: number;
  versionNum?: number;
  hasExplicitVersion: boolean;
  latestPayloadHash: string;
  recentHashes: string[];
  updatedAt: string;
}

interface CandidateEvent {
  raw: unknown;
  defaultEventType: string;
}

class EventValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'EventValidationError';
    this.code = code;
    this.status = status;
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeded maximum byte limit');
    this.name = 'PayloadTooLargeError';
  }
}

const shanghaiDateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function sha256Bytes(input: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = await sha256Bytes(input);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Constant-time bearer comparison using SHA-256 digests of both candidate and expected secret,
 * avoiding secret-length timing leaks in Workers runtimes without Node timingSafeEqual.
 */
export async function verifyBearerSecret(candidate: string, expected: string): Promise<boolean> {
  if (typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  if (expected.trim().length === 0 || expected.length < MIN_WEBHOOK_SECRET_LENGTH) {
    return false;
  }
  const [candidateDigest, expectedDigest] = await Promise.all([
    sha256Bytes(candidate),
    sha256Bytes(expected),
  ]);
  return constantTimeEqualBytes(candidateDigest, expectedDigest);
}

/**
 * Strictly accepts only a single `Authorization: Bearer <token>` header:
 * - Rejects lowercase/uppercase scheme variants (`bearer`, `BEARER`, `Basic`, etc.)
 * - Rejects duplicate Authorization headers (merged via `, ` or runtime getAll)
 * - Rejects leading/trailing/multiple spaces or empty token
 */
export function extractStrictBearerToken(headers: Headers): string | null {
  // NOTE: do NOT use headers.getAll() here. In the Cloudflare Workers runtime
  // getAll() only accepts "Set-Cookie" and throws for any other name
  // (TypeError: getAll() can only be used with the header name "Set-Cookie"),
  // which crashed every authenticated POST with error 1101 (found 2026-12-01
  // via wrangler pages dev repro). Duplicate Authorization headers are still
  // rejected: Headers.get() joins them with ", ", and the strict regex below
  // rejects any value containing a comma or whitespace.
  const rawAuth = headers.get('Authorization');
  if (typeof rawAuth !== 'string' || rawAuth.length === 0) {
    return null;
  }

  const match = /^Bearer ([^\s,]+)$/.exec(rawAuth);
  if (!match) {
    return null;
  }

  return match[1];
}

function isJsonContentType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) {
    return false;
  }
  const mediaType = contentTypeHeader.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

async function readBodyWithByteLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function enforceRateLimit(
  kv: KVNamespace,
  request: Request,
  nowMs: number,
  maxRequests: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const rawIp = request.headers.get('CF-Connecting-IP')?.trim() || 'global';
  const ipHash = (await sha256Hex(rawIp)).slice(0, 16);
  const windowSeconds = RATE_LIMIT_WINDOW_SECONDS;
  const bucket = Math.floor(nowMs / (windowSeconds * 1000));
  const key = `fanear:rl:${ipHash}:${bucket}`;

  const currentRaw = await kv.get(key, 'text');
  const currentCount = currentRaw ? Number.parseInt(currentRaw, 10) : 0;
  const validCount = Number.isFinite(currentCount) && currentCount > 0 ? currentCount : 0;

  if (validCount >= maxRequests) {
    const elapsedSeconds = Math.floor((nowMs % (windowSeconds * 1000)) / 1000);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, windowSeconds - elapsedSeconds),
    };
  }

  await kv.put(key, String(validCount + 1), {
    expirationTtl: Math.max(60, windowSeconds * 2),
  });

  return { allowed: true, retryAfterSeconds: 0 };
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    // Distinguish 10-digit Unix seconds from 13-digit milliseconds.
    if (value > 0 && value < 1e11) {
      return Math.trunc(value * 1000);
    }
    return Math.trunc(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return parseTimestampMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }

  return null;
}

/**
 * Computes YYYY-MM-DD business date in explicit Asia/Shanghai timezone with 04:00 cutoff:
 * 00:00:00 .. 03:59:59 Asia/Shanghai belongs to the previous calendar day;
 * 04:00:00 .. 23:59:59 Asia/Shanghai belongs to the current calendar day.
 */
export function computeShanghaiBusinessDate(instantMs: number): string {
  const parts = shanghaiDateTimeFormatter.formatToParts(new Date(instantMs));
  const map: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  const year = Number.parseInt(map.year, 10);
  const month = Number.parseInt(map.month, 10);
  const day = Number.parseInt(map.day, 10);
  const hour = Number.parseInt(map.hour, 10);

  if (hour < SHANGHAI_CUTOFF_HOUR) {
    const prevUtc = new Date(Date.UTC(year, month - 1, day - 1));
    return prevUtc.toISOString().slice(0, 10);
  }

  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Neutralizes spreadsheet formula injection for values starting with =, +, -, @, tab, or CR.
 */
export function escapeFormulaCell(value: string): string {
  if (value.length === 0) {
    return value;
  }
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/**
 * Truncates by Unicode code points (Array.from) so emoji surrogate pairs are never split.
 * The [TRUNCATED] marker is counted inside maxLength, guaranteeing final string length <= maxLength.
 */
export function truncateByCodePoints(
  input: string,
  maxLength: number,
): { value: string; truncated: boolean } {
  const codePoints = Array.from(input);
  if (input.length <= maxLength && codePoints.length <= maxLength) {
    return { value: input, truncated: false };
  }

  if (maxLength <= TRUNCATION_SUFFIX.length) {
    return {
      value: TRUNCATION_SUFFIX.slice(0, Math.max(0, maxLength)),
      truncated: true,
    };
  }

  const budget = maxLength - TRUNCATION_SUFFIX.length;
  const kept: string[] = [];
  let utf16Len = 0;

  for (const cp of codePoints) {
    if (utf16Len + cp.length > budget) {
      break;
    }
    kept.push(cp);
    utf16Len += cp.length;
  }

  return {
    value: kept.join('') + TRUNCATION_SUFFIX,
    truncated: true,
  };
}

function pickNonEmptyString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return '';
}

function pickStringOrEmpty(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      return val;
    }
  }
  return '';
}

function extractChunkId(raw: Record<string, unknown>): string {
  const direct = pickNonEmptyString(raw, ['chunkID', 'chunkId', 'chunk_id']);
  if (direct) { return direct; }
  for (const listKey of ['sentences', 'utterances', 'segments', 'items']) {
    const list = raw[listKey];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (isPlainObject(item)) {
          const nested = pickNonEmptyString(item, ['chunkID', 'chunkId', 'chunk_id']);
          if (nested) { return nested; }
        }
      }
    }
  }
  for (const arrayKey of ['chunkIDs', 'chunkIds', 'chunk_ids']) {
    const ids = raw[arrayKey];
    if (Array.isArray(ids)) {
      for (const entry of ids) {
        if (typeof entry === 'string' && entry.trim()) {
          return entry.trim();
        }
      }
    }
  }
  const rawId = pickNonEmptyString(raw, ['id']);
  if (rawId && rawId.startsWith('analysis-')) {
    const stripped = rawId.slice('analysis-'.length).trim();
    if (stripped) {
      return stripped;
    }
  }
  return '';
}

function normalizeEventType(raw: Record<string, unknown>, defaultEventType: string): string {
  const rawType = pickNonEmptyString(raw, ['eventType', 'event_type', 'type']);
  const candidate = rawType ? rawType.toLowerCase() : defaultEventType;
  return KNOWN_FANEAR_EVENT_TYPES.has(candidate) ? candidate : 'unknown';
}

function pickRecordingTimestampMs(raw: Record<string, unknown>): number | null {
  const directKeys = [
    'start',
    'startTime',
    'start_time',
    'recordedAt',
    'recorded_at',
    'at',
    'createdAt',
    'created_at',
    'end',
    'endTime',
    'end_time',
  ];

  for (const key of directKeys) {
    const parsed = parseTimestampMs(raw[key]);
    if (parsed !== null) {
      return parsed;
    }
  }

  for (const listKey of ['sentences', 'utterances', 'segments', 'items']) {
    const list = raw[listKey];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (isPlainObject(item)) {
          for (const key of ['start', 'startTime', 'at', 'timestamp']) {
            const parsed = parseTimestampMs(item[key]);
            if (parsed !== null) {
              return parsed;
            }
          }
        }
      }
    }
  }

  return null;
}

function extractMonotonicVersion(
  raw: Record<string, unknown>,
  envelope: Record<string, unknown> | null,
  headers: Headers,
): { versionMs: number; versionNum?: number; hasExplicitVersion: boolean; incomparable: boolean } {
  let versionNum: number | undefined;
  const rawVer = raw.version;
  if (typeof rawVer === 'number' && Number.isFinite(rawVer) && Number.isInteger(rawVer) && rawVer >= 0) {
    versionNum = rawVer;
  }

  const eventVersionKeys = [
    'updatedAt',
    'updated_at',
    'modifiedAt',
    'modified_at',
    'revisedAt',
    'revised_at',
    'sentAt',
    'sent_at',
    'pushedAt',
    'pushed_at',
    'timestamp',
    // A real conversation's authoritative times are start/end (Grok P2,
    // 2026-12-01): use them as a last resort before versionMs = 0, so a push
    // missing the envelope sent_at still keeps a stable timestamp.
    'start',
    'end',
  ];

  for (const key of eventVersionKeys) {
    const parsed = parseTimestampMs(raw[key]);
    if (parsed !== null && parsed > 0) {
      return { versionMs: parsed, versionNum, hasExplicitVersion: true, incomparable: false };
    }
  }

  if (envelope) {
    for (const key of ['updatedAt', 'updated_at', 'sentAt', 'sent_at', 'pushedAt', 'timestamp', 'start', 'end']) {
      const parsed = parseTimestampMs(envelope[key]);
      if (parsed !== null && parsed > 0) {
        return { versionMs: parsed, versionNum, hasExplicitVersion: true, incomparable: false };
      }
    }
  }

  const headerTs = parseTimestampMs(headers.get('X-Fanear-Timestamp') ?? headers.get('X-Timestamp'));
  if (headerTs !== null && headerTs > 0) {
    return { versionMs: headerTs, versionNum, hasExplicitVersion: true, incomparable: false };
  }

  // No stable timestamp: versionMs = 0 (incomparable). Never Date.now(), never a
  // hash-derived number: a hash has no ordering, so it must never enter a size
  // comparison. Hash decides "did it change" only; Apps Script accepts the
  // incoming event (last-arrival wins) when either side is incomparable.
  // dedupeId is always computed in normalizeEvent (chunkId is required), so
  // there is no NO_VERSION_SOURCE reject path in this handler.
  return { versionMs: 0, versionNum, hasExplicitVersion: false, incomparable: true };
}

function normalizeTodosJson(raw: Record<string, unknown>): { value: string; truncated: boolean } {
  const source = raw.todos !== undefined
    ? raw.todos
    : raw.todos_json !== undefined
      ? raw.todos_json
      : raw.todosJson;

  if (source === undefined || source === null) {
    return { value: '[]', truncated: false };
  }

  let items: unknown[] = [];
  if (Array.isArray(source)) {
    items = source;
  } else if (typeof source === 'string') {
    try {
      const parsed = JSON.parse(source);
      if (Array.isArray(parsed)) {
        items = parsed;
      } else {
        return { value: '[]', truncated: false };
      }
    } catch {
      return { value: '[]', truncated: false };
    }
  } else {
    return { value: '[]', truncated: false };
  }

  let serialized = JSON.stringify(items);
  if (serialized.length <= MAX_TODOS_JSON_LENGTH) {
    return { value: serialized, truncated: false };
  }

  const trimmedItems = items.slice();
  while (trimmedItems.length > 0) {
    trimmedItems.pop();
    serialized = JSON.stringify(trimmedItems);
    if (serialized.length <= MAX_TODOS_JSON_LENGTH) {
      return { value: serialized, truncated: true };
    }
  }

  return { value: '[]', truncated: true };
}

/**
 * Unambiguous SHA-256 deduplication key derived via JSON.stringify([...]) tuple.
 * Deliberately excludes date and unknown fields so 04:00 boundary shifts or new schema
 * fields never create duplicate rows.
 */
export async function computeDedupeId(parts: {
  eventType: string;
  chunkId: string;
  conversationId: string;
  recordKind: string;
  itemId: string;
}): Promise<string> {
  const tuple = [
    'fanear-v1',
    parts.eventType,
    parts.chunkId,
    parts.conversationId,
    parts.recordKind,
    parts.itemId,
  ];
  return sha256Hex(JSON.stringify(tuple));
}

/**
 * Extracts raw event candidates from the parsed JSON payload.
 * NOTE: digest / highlights / periods / letter fan-out branches were removed per design revision
 * (FanEar runs no LLM and sends raw transcripts only).
 */
function isFanearTestEvent(parsed: unknown): boolean {
  if (!isPlainObject(parsed)) {
    return false;
  }
  return parsed.event === 'test' || parsed.trigger === 'test';
}

function unwrapFanearContainer(
  container: Record<string, unknown>,
  allowDataUnwrap: boolean,
): CandidateEvent[] {
  if (isPlainObject(container.day) && (Array.isArray(container.day.conversations) || Array.isArray(container.day.records))) {
    const out: CandidateEvent[] = [];
    if (Array.isArray(container.day.conversations)) {
      for (const conv of container.day.conversations) {
        out.push({ raw: conv, defaultEventType: 'conversation' });
      }
    }
    if (Array.isArray(container.day.records)) {
      for (const rec of container.day.records) {
        out.push({ raw: rec, defaultEventType: 'record' });
      }
    }
    return out;
  }

  const hasDirectChunkId = Boolean(pickNonEmptyString(container, ['chunkID', 'chunkId', 'chunk_id']));
  if (!hasDirectChunkId && (Array.isArray(container.conversations) || Array.isArray(container.records))) {
    const out: CandidateEvent[] = [];
    if (Array.isArray(container.conversations)) {
      for (const conv of container.conversations) {
        out.push({ raw: conv, defaultEventType: 'conversation' });
      }
    }
    if (Array.isArray(container.records)) {
      for (const rec of container.records) {
        out.push({ raw: rec, defaultEventType: 'record' });
      }
    }
    return out;
  }

  if (Array.isArray(container.events)) {
    return container.events.map((item) => ({
      raw: item,
      defaultEventType: 'unknown',
    }));
  }

  if (isPlainObject(container.event)) {
    return [{ raw: container.event, defaultEventType: 'unknown' }];
  }

  // FanEar's real envelope wraps the payload in `data` (its test ping says:
  // "真的内容按 data 里这个样子发"). Unwrap one level only; data.example
  // inside a test event never reaches here because test events return early.
  if (allowDataUnwrap) {
    if (Array.isArray(container.data)) {
      return container.data.map((item) => ({
        raw: item,
        defaultEventType: 'unknown',
      }));
    }
    if (isPlainObject(container.data)) {
      // Defensive (Grok P2, 2026-12-01): if data is only a wrapper around an
      // example conversation object, unwrap the example. A data object that
      // is itself a conversation (chunkId / sentences) always wins.
      const dataLooksLikeEvent =
        Boolean(pickNonEmptyString(container.data, ['chunkID', 'chunkId', 'chunk_id'])) ||
        Array.isArray(container.data.sentences) ||
        Array.isArray(container.data.utterances) ||
        Array.isArray(container.data.segments);
      if (!dataLooksLikeEvent && isPlainObject(container.data.example)) {
        return unwrapFanearContainer(container.data.example, false);
      }
      return unwrapFanearContainer(container.data, false);
    }
  }

  const looksLikeConversation =
    Array.isArray(container.sentences) || Array.isArray(container.utterances) || Array.isArray(container.segments);
  return [{ raw: container, defaultEventType: looksLikeConversation ? 'conversation' : 'unknown' }];
}

export function extractRawEvents(parsed: unknown): Array<{ raw: unknown; defaultEventType: string }> {
  if (Array.isArray(parsed)) {
    return parsed.map((item) => ({ raw: item, defaultEventType: 'unknown' }));
  }
  if (!isPlainObject(parsed)) {
    return [];
  }
  const candidates = unwrapFanearContainer(parsed, true);
  const envelopeEvent = pickNonEmptyString(parsed, ['event']).toLowerCase();
  if (parsed.data !== undefined && KNOWN_FANEAR_EVENT_TYPES.has(envelopeEvent)) {
    return candidates.map((candidate) =>
      candidate.defaultEventType === 'unknown'
        ? { ...candidate, defaultEventType: envelopeEvent }
        : candidate
    );
  }
  return candidates;
}

export async function normalizeEvent(
  candidate: CandidateEvent,
  options: {
    nowMs: number;
    receivedAt: string;
    envelope: Record<string, unknown> | null;
    headers: Headers;
  },
): Promise<NormalizedFanearEvent> {
  if (!isPlainObject(candidate.raw)) {
    throw new EventValidationError('INVALID_EVENT', 'Event item must be a JSON object', 400);
  }

  const raw = candidate.raw;
  const chunkId = extractChunkId(raw);
  if (!chunkId) {
    throw new EventValidationError('MISSING_CHUNK_ID', 'Missing required chunk_id / chunkID', 400);
  }
  if (chunkId.length > MAX_CHUNK_ID_LENGTH || /[\x00-\x1f\x7f]/.test(chunkId)) {
    throw new EventValidationError('INVALID_CHUNK_ID', 'Invalid chunk_id length or control characters', 400);
  }

  const eventType = normalizeEventType(raw, candidate.defaultEventType);
  const conversationId =
    pickNonEmptyString(raw, ['conversationId', 'conversation_id']) ||
    (eventType === 'conversation' ? pickNonEmptyString(raw, ['id']) : '');
  const recordKind = pickNonEmptyString(raw, ['kind', 'recordKind', 'record_kind']);
  const itemId =
    eventType === 'conversation'
      ? ''
      : pickNonEmptyString(raw, ['recordId', 'record_id', 'id']);

  const dedupeId = await computeDedupeId({
    eventType,
    chunkId,
    conversationId,
    recordKind,
    itemId,
  });

  const recordingMs = pickRecordingTimestampMs(raw);
  const dateInstantMs = recordingMs !== null ? recordingMs : options.nowMs;
  const date = computeShanghaiBusinessDate(dateInstantMs);

  const { versionMs, versionNum, hasExplicitVersion, incomparable } = extractMonotonicVersion(
    raw,
    options.envelope,
    options.headers,
  );

  const truncationFlags: string[] = [];

  const titleRaw = escapeFormulaCell(pickStringOrEmpty(raw, ['title']));
  const titleTrunc = truncateByCodePoints(titleRaw, MAX_TITLE_LENGTH);
  if (titleTrunc.truncated) {
    truncationFlags.push('TITLE_TRUNCATED');
  }

  const summaryRaw = escapeFormulaCell(pickNonEmptyString(raw, ['summary', 'text']));
  const summaryTrunc = truncateByCodePoints(summaryRaw, MAX_SUMMARY_LENGTH);
  if (summaryTrunc.truncated) {
    truncationFlags.push('SUMMARY_TRUNCATED');
  }

  const todosResult = normalizeTodosJson(raw);
  if (todosResult.truncated) {
    truncationFlags.push('TODOS_TRUNCATED');
  }

  const rawSerialized = JSON.stringify(raw);
  const rawEscaped = escapeFormulaCell(rawSerialized);
  const rawTrunc = truncateByCodePoints(rawEscaped, MAX_RAW_JSON_LENGTH);
  if (rawTrunc.truncated) {
    truncationFlags.push('RAW_TRUNCATED');
  }

  const errorTrunc = truncateByCodePoints(
    escapeFormulaCell(truncationFlags.join('; ')),
    MAX_ERROR_LENGTH,
  );

  const status: FanearSheetStatus = 'pending';

  // Hash full serialized raw event + normalized key text fields so edits always change payloadHash.
  const payloadHash = await sha256Hex(
    JSON.stringify([rawSerialized, titleTrunc.value, summaryTrunc.value, todosResult.value]),
  );

  const bridgePayload: FanearPayload = {
    chunkId: String(chunkId),
    date: String(date),
    dedupeId: String(dedupeId),
    error: String(errorTrunc.value),
    eventType: String(eventType),
    payloadHash: String(payloadHash),
    rawJson: String(rawTrunc.value),
    receivedAt: String(options.receivedAt),
    status,
    summary: String(summaryTrunc.value),
    title: String(titleTrunc.value),
    todosJson: String(todosResult.value),
    versionMs,
  };

  return {
    bridgePayload,
    truncated: truncationFlags.length > 0,
    versionMs,
    versionNum,
    hasExplicitVersion,
    incomparable,
  };
}

function determineOuterStatus(results: FanearEventResult[]): number {
  const has503 = results.some((r) => !r.ok && r.status === 503);
  if (has503) {
    return 503;
  }

  const has502 = results.some((r) => !r.ok && r.status === 502);
  if (has502) {
    return 502;
  }

  const failedResults = results.filter((r) => !r.ok);
  if (failedResults.length === 0) {
    return 200;
  }

  if (failedResults.length === results.length) {
    const allStale = failedResults.every((r) => r.status === 409);
    return allStale ? 409 : 400;
  }

  // Partial 4xx client rejection in a multi-event batch: good events are preserved, bad event is reported in results.
  return 207;
}

export async function handleFanearWebhook(
  context: PagesContext,
  runtime: WebhookRuntimeOptions = {},
): Promise<Response> {
  const { request, env } = context;

  if (request.method === 'GET') {
    // Debug read: with a valid Bearer, return the recent failed-request
    // records (see recordDebug below). Anything else keeps the old 405 so
    // unauthenticated callers learn nothing about the endpoint.
    const getSecret = env?.FANEAR_WEBHOOK_SECRET;
    if (typeof getSecret !== 'string' || getSecret.trim().length === 0 || getSecret.length < MIN_WEBHOOK_SECRET_LENGTH) {
      return jsonResponse({ ok: false, error: 'WEBHOOK_NOT_CONFIGURED' }, 503);
    }
    if (!env?.DUANOS_KV) {
      return jsonResponse({ ok: false, error: 'KV_NOT_CONFIGURED' }, 503);
    }
    const getToken = extractStrictBearerToken(request.headers);
    if (!getToken || !(await verifyBearerSecret(getToken, getSecret))) {
      return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
    }
    const getKv = env.DUANOS_KV as unknown as KVNamespace;
    const recent = (await getKv.get<unknown[]>('fanear:debug:recent', 'json')) ?? [];
    return jsonResponse({ ok: true, debug: Array.isArray(recent) ? recent : [] }, 200);
  }

  if (request.method !== 'POST') {
    return jsonResponse(
      { ok: false, error: 'METHOD_NOT_ALLOWED' },
      405,
      { Allow: 'POST' },
    );
  }

  const secret = env?.FANEAR_WEBHOOK_SECRET;
  if (typeof secret !== 'string' || secret.trim().length === 0 || secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
    return jsonResponse({ ok: false, error: 'WEBHOOK_NOT_CONFIGURED' }, 503);
  }

  if (!env?.DUANOS_KV) {
    return jsonResponse({ ok: false, error: 'KV_NOT_CONFIGURED' }, 503);
  }

  const bearerToken = extractStrictBearerToken(request.headers);
  if (!bearerToken) {
    return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  }

  const authorized = await verifyBearerSecret(bearerToken, secret);
  if (!authorized) {
    return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  }

  try {
    validateBridgeConfig(env);
  } catch (err) {
    if (err instanceof BridgeError) {
      return jsonResponse({ ok: false, error: err.code }, 503);
    }
    return jsonResponse({ ok: false, error: 'BRIDGE_CONFIG_ERROR' }, 503);
  }

  // Env.DUANOS_KV stays KVNamespaceLike (main's narrow type); cast locally
  // where the FanEar webhook needs the 'json' get overload. Existing tests
  // that build Env from a KVNamespaceLike mock keep compiling.
  const kv = env.DUANOS_KV as unknown as KVNamespace;

  const nowMs = (runtime.nowMs ?? Date.now)();
  const maxRequests = runtime.rateLimitMax ?? RATE_LIMIT_MAX_REQUESTS;

  // Debug capture for real FanEar pushes: FanEar only shows the HTTP status,
  // so a 400 from the phone cannot be diagnosed from its screen. Failed
  // requests are stored (body preview only, no Authorization header) under
  // 'fanear:debug:recent' (max 5, TTL 1 day) and read back with an
  // authenticated GET on this same route. Debug recording must never break
  // the webhook itself, so every failure inside it is swallowed.
  const recordDebug = async (record: Record<string, unknown>): Promise<void> => {
    try {
      const existing = (await kv.get<unknown[]>('fanear:debug:recent', 'json')) ?? [];
      const list = Array.isArray(existing) ? existing : [];
      list.unshift({ receivedAt: new Date(nowMs).toISOString(), ...record });
      await kv.put('fanear:debug:recent', JSON.stringify(list.slice(0, 5)), { expirationTtl: 86400 });
    } catch {
      // ignore: diagnostics only
    }
  };

  try {
    const rate = await enforceRateLimit(kv, request, nowMs, maxRequests);
    if (!rate.allowed) {
      return jsonResponse(
        { ok: false, error: 'RATE_LIMITED' },
        429,
        { 'Retry-After': String(rate.retryAfterSeconds) },
      );
    }
  } catch {
    return jsonResponse({ ok: false, error: 'RATE_LIMIT_UNAVAILABLE' }, 503);
  }

  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
      return jsonResponse({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, 413);
    }
  }

  if (!isJsonContentType(request.headers.get('Content-Type'))) {
    await recordDebug({ error: 'UNSUPPORTED_CONTENT_TYPE', contentType: request.headers.get('Content-Type'), contentLength: contentLengthHeader });
    return jsonResponse({ ok: false, error: 'UNSUPPORTED_CONTENT_TYPE' }, 400);
  }

  let bodyBytes: Uint8Array;
  try {
    bodyBytes = await readBodyWithByteLimit(request, MAX_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      await recordDebug({ error: 'PAYLOAD_TOO_LARGE', contentType: request.headers.get('Content-Type'), contentLength: contentLengthHeader });
      return jsonResponse({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, 413);
    }
    await recordDebug({ error: 'BODY_READ_FAILED', contentType: request.headers.get('Content-Type') });
    return jsonResponse({ ok: false, error: 'BODY_READ_FAILED' }, 400);
  }

  if (bodyBytes.byteLength === 0) {
    await recordDebug({ error: 'EMPTY_BODY', contentType: request.headers.get('Content-Type') });
    return jsonResponse({ ok: false, error: 'EMPTY_BODY' }, 400);
  }

  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes);
  } catch {
    await recordDebug({ error: 'INVALID_UTF8', contentType: request.headers.get('Content-Type'), byteLength: bodyBytes.byteLength });
    return jsonResponse({ ok: false, error: 'INVALID_UTF8' }, 400);
  }

  if (rawText.trim().length === 0) {
    await recordDebug({ error: 'EMPTY_BODY', contentType: request.headers.get('Content-Type') });
    return jsonResponse({ ok: false, error: 'EMPTY_BODY' }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    await recordDebug({ error: 'INVALID_JSON', contentType: request.headers.get('Content-Type'), bodyPreview: rawText.slice(0, 6000) });
    return jsonResponse({ ok: false, error: 'INVALID_JSON' }, 400);
  }

  if (parsed === null || typeof parsed !== 'object') {
    await recordDebug({ error: 'INVALID_JSON_ROOT', contentType: request.headers.get('Content-Type'), bodyPreview: rawText.slice(0, 6000) });
    return jsonResponse({ ok: false, error: 'INVALID_JSON_ROOT' }, 400);
  }

  // FanEar connectivity ping: event/trigger === 'test'. Acknowledge with 200
  // and touch nothing else — no dedupe/version KV writes, no bridge call, no
  // Sheets write, and data.example must never be ingested as a real event.
  // (Rate-limit KV writes still happen: they run before the body is read, so
  // a test ping still consumes its rate-limit budget. Grok P1, 2026-12-01.)
  if (isFanearTestEvent(parsed)) {
    return jsonResponse(
      { ok: true, test: true, total: 0, created: 0, updated: 0, duplicates: 0, truncated: 0, failed: 0, results: [] },
      200,
    );
  }

  const candidates = extractRawEvents(parsed);
  if (candidates.length === 0) {
    await recordDebug({ error: 'EMPTY_EVENTS', contentType: request.headers.get('Content-Type'), bodyPreview: rawText.slice(0, 6000) });
    return jsonResponse({ ok: false, error: 'EMPTY_EVENTS' }, 400);
  }

  if (candidates.length > MAX_EVENTS_PER_REQUEST) {
    await recordDebug({ error: 'TOO_MANY_EVENTS', contentType: request.headers.get('Content-Type'), receivedEvents: candidates.length });
    return jsonResponse(
      {
        ok: false,
        error: 'TOO_MANY_EVENTS',
        maxEvents: MAX_EVENTS_PER_REQUEST,
        receivedEvents: candidates.length,
      },
      413,
    );
  }

  const receivedAt = new Date(nowMs).toISOString();
  const envelope = isPlainObject(parsed) ? parsed : null;

  const results: FanearEventResult[] = [];
  let created = 0;
  let updated = 0;
  let duplicates = 0;
  let truncated = 0;
  let failed = 0;

  for (let i = 0; i < candidates.length; i++) {
    try {
      const normalized = await normalizeEvent(candidates[i], {
        nowMs,
        receivedAt,
        envelope,
        headers: request.headers,
      });

      const { bridgePayload } = normalized;
      const versionKey = `fanear:ver:${bridgePayload.dedupeId}`;

      const stored = await kv.get<StoredVersionRecord>(versionKey, 'json');
      if (stored) {
        const numRollback =
          stored.versionNum !== undefined &&
          normalized.versionNum !== undefined &&
          normalized.versionNum < stored.versionNum;
        // Timestamp rollback only when both sides are comparable (> 0).
        // versionMs 0 means incomparable: never reject it as stale.
        const tsRollback =
          normalized.versionMs > 0 &&
          stored.versionMs > 0 &&
          normalized.versionMs < stored.versionMs;

        if (numRollback || tsRollback) {
          duplicates++;
          results.push({
            index: i,
            ok: true,
            outcome: 'stale',
            status: 200,
            retryable: false,
            dedupeId: bridgePayload.dedupeId,
            chunkId: bridgePayload.chunkId,
            error: 'STALE_VERSION',
          });
          continue;
        }

        if (
          Array.isArray(stored.recentHashes) &&
          stored.recentHashes.includes(bridgePayload.payloadHash)
        ) {
          duplicates++;
          results.push({
            index: i,
            ok: true,
            outcome: 'duplicate',
            status: 200,
            dedupeId: bridgePayload.dedupeId,
            chunkId: bridgePayload.chunkId,
          });
          continue;
        }
      }

      const bridgeResult = await callBridge(
        env,
        'fanear.append',
        bridgePayload,
        runtime.bridgeOptions,
      );

      const previousHashes = Array.isArray(stored?.recentHashes) ? stored.recentHashes : [];
      const nextHashes = [
        bridgePayload.payloadHash,
        ...previousHashes.filter((h) => h !== bridgePayload.payloadHash),
      ].slice(0, MAX_RECENT_HASHES);

      const nextRecord: StoredVersionRecord = {
        versionMs: Math.max(normalized.versionMs, stored?.versionMs ?? 0),
        versionNum:
          normalized.versionNum !== undefined
            ? Math.max(normalized.versionNum, stored?.versionNum ?? 0)
            : stored?.versionNum,
        hasExplicitVersion: Boolean(normalized.hasExplicitVersion || stored?.hasExplicitVersion),
        latestPayloadHash: bridgePayload.payloadHash,
        recentHashes: nextHashes,
        updatedAt: receivedAt,
      };

      await kv.put(versionKey, JSON.stringify(nextRecord), {
        expirationTtl: VERSION_KV_TTL_SECONDS,
      });

      if (normalized.truncated) {
        truncated++;
      }

      if (bridgeResult.action === 'updated') {
        updated++;
      } else if (bridgeResult.action === 'unchanged') {
        duplicates++;
      } else {
        created++;
      }

      results.push({
        index: i,
        ok: true,
        outcome: bridgeResult.action === 'unchanged' ? 'duplicate' : bridgeResult.action,
        status: 200,
        row: bridgeResult.row,
        dedupeId: bridgeResult.dedupeId,
        chunkId: bridgePayload.chunkId,
        sheetStatus: bridgeResult.status,
        truncated: normalized.truncated,
      });
    } catch (err) {
      if (err instanceof BridgeError && err.status === 409) {
        duplicates++;
      } else {
        failed++;
      }
      if (err instanceof EventValidationError) {
        results.push({
          index: i,
          ok: false,
          outcome: 'rejected',
          status: err.status,
          retryable: false,
          error: err.code,
        });
      } else if (err instanceof BridgeError) {
        results.push({
          index: i,
          ok: err.status === 409,
          outcome: err.status === 409 ? 'stale' : 'failed',
          status: err.status === 409 ? 200 : err.status,
          retryable: err.status === 409 ? false : err.retryable,
          error: err.code,
        });
      } else {
        results.push({
          index: i,
          ok: false,
          outcome: 'failed',
          status: 502,
          retryable: true,
          error: 'INTERNAL_EVENT_ERROR',
        });
      }
    }
  }

  const outerStatus = determineOuterStatus(results);
  const responseBody: FanearWebhookResponse = {
    ok: outerStatus === 200,
    total: candidates.length,
    created,
    updated,
    duplicates,
    truncated,
    failed,
    results,
  };

  if (failed > 0) {
    await recordDebug({
      error: 'EVENT_FAILURES',
      contentType: request.headers.get('Content-Type'),
      total: candidates.length,
      failed,
      results,
      bodyPreview: rawText.slice(0, 6000),
    });
  }

  return jsonResponse(responseBody, outerStatus);
}

export async function onRequest(context: PagesContext): Promise<Response> {
  return handleFanearWebhook(context);
}
