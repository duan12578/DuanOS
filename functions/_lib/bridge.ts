import type { Env } from './types.ts';
import type { LedgerPayload } from './ledger.ts';
import { base64url, utf8 } from './security.ts';
import type { BridgeErrorCode } from '../../src/sync-errors.ts';

export type ReviewPayload = {
  id: string;
  date: string;
  content: string;
  recordedAt: string;
};

export type ReviewStatusPayload = {
  ids: string[];
};

export type ReviewStatusItem = {
  state: string;
  notionPageUrl: string;
  error: string;
};

export type ReviewStatusResult = {
  ok: true;
  statuses: Record<string, ReviewStatusItem>;
};

export type LedgerListPayload = {
  since: string;
};

export type LedgerRow = [string, string, string, string, string, string, string, string, string];

export type LedgerListResult = {
  ok: true;
  rows: LedgerRow[];
  ids?: (string | null)[];
};

export type BridgePayload = LedgerPayload | ReviewPayload | ReviewStatusPayload | LedgerListPayload;

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  constructor(code: BridgeErrorCode) { super(code); this.code = code; }
  /** HTTP status the webhook maps this error to (derived from code; main callers unaffected). */
  get status(): number {
    switch (this.code) {
      case 'BRIDGE_CONFIG_ERROR': return 503;
      default: return 502;
    }
  }
  /** Whether the caller may retry later. Config/sign errors are not retryable. */
  get retryable(): boolean {
    return this.code !== 'BRIDGE_CONFIG_ERROR' && this.code !== 'BRIDGE_SIGN_ERROR';
  }
}
export function bridgeFailureCode(error: unknown): BridgeErrorCode | 'SYNC_FAILED' {
  return error instanceof BridgeError ? error.code : 'SYNC_FAILED';
}

function remoteFailureCode(error: unknown): BridgeErrorCode {
  switch (error) {
    case 'NOT_CONFIGURED': return 'BRIDGE_REMOTE_NOT_CONFIGURED';
    case 'STALE_REQUEST': return 'BRIDGE_REMOTE_STALE_REQUEST';
    case 'INVALID_REQUEST': return 'BRIDGE_REMOTE_INVALID_REQUEST';
    case 'INVALID_SIGNATURE': return 'BRIDGE_REMOTE_INVALID_SIGNATURE';
    case 'LEDGER_SHEET_NOT_FOUND': return 'BRIDGE_REMOTE_LEDGER_SHEET_NOT_FOUND';
    case 'SHEET_NOT_WRITTEN': return 'BRIDGE_REMOTE_SHEET_NOT_WRITTEN';
    case 'NOT_FOUND': return 'BRIDGE_REMOTE_NOT_FOUND';
    default: return 'BRIDGE_REMOTE_ERROR';
  }
}

export type BridgeAction = 'ledger.append' | 'ledger.receipt' | 'ledger.void' | 'ledger.list' | 'review.append' | 'review.status' | 'fanear.append';

export type FanearSheetStatus = 'pending' | 'pending_updated' | 'done' | 'error';

export interface FanearPayload {
  chunkId: string;
  date: string;
  dedupeId: string;
  error: string;
  eventType: string;
  payloadHash: string;
  rawJson: string;
  receivedAt: string;
  status: FanearSheetStatus;
  summary: string;
  title: string;
  todosJson: string;
  versionMs: number;
}

export interface FanearAppendResult {
  ok: boolean;
  action: 'created' | 'updated' | 'unchanged';
  created: boolean;
  updated: boolean;
  duplicate: boolean;
  row: number;
  dedupeId: string;
  status: FanearSheetStatus | string;
}

/** Fixed alphabetical field whitelist shared verbatim between canonicalFanear()
 * and Apps Script canonicalPayload_('fanear.append', payload). */
export const FANEAR_CANONICAL_FIELDS = [
  'chunkId',
  'date',
  'dedupeId',
  'error',
  'eventType',
  'payloadHash',
  'rawJson',
  'receivedAt',
  'status',
  'summary',
  'title',
  'todosJson',
  'versionMs',
] as const;

export interface CallBridgeOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export type BridgeEnv = Pick<Env, 'APPS_SCRIPT_WEB_APP_URL' | 'APPS_SCRIPT_SHARED_SECRET'>;

const DEFAULT_BRIDGE_TIMEOUT_MS = 15_000;

export function validateBridgeConfig(env: BridgeEnv): { bridgeUrl: string; secret: string } {
  const url = bridgeUrl(env.APPS_SCRIPT_WEB_APP_URL);
  if (!env.APPS_SCRIPT_SHARED_SECRET || env.APPS_SCRIPT_SHARED_SECRET.length < 32) throw new BridgeError('BRIDGE_CONFIG_ERROR');
  return { bridgeUrl: url, secret: env.APPS_SCRIPT_SHARED_SECRET };
}
export function canonicalLedger(p: LedgerPayload): string { return JSON.stringify({ id: p.id, date: p.date, type: p.type, category: p.category, amountCents: p.amountCents, account: p.account, content: p.content, note: p.note, counterpartyAccount: p.counterpartyAccount, recordedAt: p.recordedAt }); }
export function canonicalLedgerList(p: LedgerListPayload): string { return JSON.stringify({ since: p.since }); }
export function canonicalReview(p: ReviewPayload): string { return JSON.stringify({ id: p.id, date: p.date, content: p.content, recordedAt: p.recordedAt }); }
export function canonicalReviewStatus(p: ReviewStatusPayload): string { return JSON.stringify({ ids: p.ids }); }
export type BridgePayloadWithFanear = BridgePayload | FanearPayload;

export function canonicalFanear(payload: FanearPayload): string {
  const record = payload as unknown as Record<string, unknown>;
  const stringFields = [
    'chunkId', 'date', 'dedupeId', 'error', 'eventType', 'payloadHash',
    'rawJson', 'receivedAt', 'status', 'summary', 'title', 'todosJson',
  ] as const;
  for (const field of stringFields) {
    if (typeof record[field] !== 'string') throw new BridgeError('BRIDGE_REMOTE_INVALID_REQUEST');
  }
  const versionMs = record.versionMs;
  if (typeof versionMs !== 'number' || !Number.isFinite(versionMs) || !Number.isInteger(versionMs) || versionMs < 0) {
    throw new BridgeError('BRIDGE_REMOTE_INVALID_REQUEST');
  }
  // Insertion order strictly matches FANEAR_CANONICAL_FIELDS (alphabetical).
  const whitelisted: FanearPayload = {
    chunkId: record.chunkId as string,
    date: record.date as string,
    dedupeId: record.dedupeId as string,
    error: record.error as string,
    eventType: record.eventType as string,
    payloadHash: record.payloadHash as string,
    rawJson: record.rawJson as string,
    receivedAt: record.receivedAt as string,
    status: record.status as FanearSheetStatus,
    summary: record.summary as string,
    title: record.title as string,
    todosJson: record.todosJson as string,
    versionMs,
  };
  return JSON.stringify(whitelisted);
}

export function canonicalPayload(action: BridgeAction, payload: BridgePayloadWithFanear): string {
  if (action === 'fanear.append') return canonicalFanear(payload as FanearPayload);
  if (action === 'review.append') return canonicalReview(payload as ReviewPayload);
  if (action === 'review.status') return canonicalReviewStatus(payload as ReviewStatusPayload);
  if (action === 'ledger.list') return canonicalLedgerList(payload as LedgerListPayload);
  return canonicalLedger(payload as LedgerPayload);
}
export function canonicalMessage(timestamp: number, requestId: string, action: BridgeAction, payload: BridgePayloadWithFanear): string { return `${timestamp}\n${requestId}\n${action}\n${canonicalPayload(action, payload)}`; }
export async function signBridge(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(message))));
}
function bridgeUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'script.google.com' || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url.pathname)) throw new Error();
    return url.toString();
  } catch { throw new BridgeError('BRIDGE_CONFIG_ERROR'); }
}
function parseReviewStatuses(value: unknown, expectedIds: readonly string[]): Record<string, ReviewStatusItem> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BridgeError('BRIDGE_REMOTE_ERROR');
  const allowed = new Set(expectedIds);
  const raw = value as Record<string, unknown>;
  const statuses: Record<string, ReviewStatusItem> = {};
  for (const id of Object.keys(raw)) {
    if (!allowed.has(id) || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    const item = raw[id];
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BridgeError('BRIDGE_REMOTE_ERROR');
    const record = item as { state?: unknown; notionPageUrl?: unknown; error?: unknown };
    if (typeof record.state !== 'string') throw new BridgeError('BRIDGE_REMOTE_ERROR');
    statuses[id] = {
      state: record.state,
      notionPageUrl: typeof record.notionPageUrl === 'string' ? record.notionPageUrl : '',
      error: typeof record.error === 'string' ? record.error : '',
    };
  }
  return statuses;
}

function parseLedgerRows(value: unknown): LedgerRow[] {
  if (!Array.isArray(value)) throw new BridgeError('BRIDGE_REMOTE_ERROR');
  const rows: LedgerRow[] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== 9 || !row.every(cell => typeof cell === 'string')) throw new BridgeError('BRIDGE_REMOTE_ERROR');
    rows.push(row as LedgerRow);
  }
  return rows;
}

export function callBridge(env: Env, action: 'review.status', payload: ReviewStatusPayload): Promise<ReviewStatusResult>;
export function callBridge(env: Env, action: 'ledger.list', payload: LedgerListPayload): Promise<LedgerListResult>;
export function callBridge(env: Env, action: 'review.append', payload: ReviewPayload): Promise<void>;
export function callBridge(env: Env, action: 'ledger.append' | 'ledger.receipt' | 'ledger.void', payload: LedgerPayload): Promise<void>;
export function callBridge(env: Env, action: 'fanear.append', payload: FanearPayload, options?: CallBridgeOptions): Promise<FanearAppendResult>;
export async function callBridge(env: Env, action: BridgeAction, payload: BridgePayloadWithFanear, options: CallBridgeOptions = {}): Promise<ReviewStatusResult | LedgerListResult | FanearAppendResult | void> {
  const url = bridgeUrl(env.APPS_SCRIPT_WEB_APP_URL);
  if (!env.APPS_SCRIPT_SHARED_SECRET || env.APPS_SCRIPT_SHARED_SECRET.length < 32) throw new BridgeError('BRIDGE_CONFIG_ERROR');
  const timestamp = Date.now();
  // FanEar payloads carry no id: mint a fresh requestId per call, never reuse
  // inbound webhook metadata. Code.gs requires requestId to match
  // /^[A-Za-z0-9_-]{8,128}$/ and does NOT require dedupeId === requestId.
  const requestId = action === 'fanear.append' || action === 'review.status' || action === 'ledger.list' ? crypto.randomUUID() : (payload as LedgerPayload | ReviewPayload).id;
  let signature: string;
  try { signature = await signBridge(env.APPS_SCRIPT_SHARED_SECRET, canonicalMessage(timestamp, requestId, action, payload)); }
  catch { throw new BridgeError('BRIDGE_SIGN_ERROR'); }
  let response: Response;
  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    response = await fetchImpl(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ timestamp, requestId, action, payload, signature }), signal: controller.signal });
  } catch { throw new BridgeError('BRIDGE_FETCH_ERROR'); }
  finally { clearTimeout(timer); }
  if (!response.ok) throw new BridgeError('BRIDGE_HTTP_ERROR');
  let result: unknown;
  try { result = await response.json(); }
  catch { throw new BridgeError('BRIDGE_JSON_ERROR'); }
  // Map exact allowlisted values; never forward remote response context.
  if (!result || typeof result !== 'object') throw new BridgeError('BRIDGE_REMOTE_ERROR');
  if ((result as { ok?: unknown }).ok !== true) throw new BridgeError(remoteFailureCode((result as { error?: unknown }).error));
  if (action === 'fanear.append') {
    const data = result as Record<string, unknown>;
    const resultAction = data.action === 'created' || data.action === 'updated' || data.action === 'unchanged' ? data.action : 'created';
    return {
      ok: true,
      action: resultAction,
      created: Boolean(data.created),
      updated: Boolean(data.updated),
      duplicate: Boolean(data.duplicate),
      row: typeof data.row === 'number' ? data.row : 0,
      dedupeId: typeof data.dedupeId === 'string' ? data.dedupeId : (payload as FanearPayload).dedupeId,
      status: typeof data.status === 'string' ? data.status : (payload as FanearPayload).status,
    };
  }
  if (action === 'review.status') {
    return { ok: true, statuses: parseReviewStatuses((result as { statuses?: unknown }).statuses, (payload as ReviewStatusPayload).ids) };
  }
  if (action === 'ledger.list') {
    const rows = parseLedgerRows((result as { rows?: unknown }).rows);
    const ids = (result as { ids?: unknown }).ids;
    if (ids === undefined) return { ok: true, rows };
    if (!Array.isArray(ids) || ids.length !== rows.length ||
        !ids.every(id => id === null || (typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id)))) {
      throw new BridgeError('BRIDGE_REMOTE_ERROR');
    }
    return { ok: true, rows, ids };
  }
}
