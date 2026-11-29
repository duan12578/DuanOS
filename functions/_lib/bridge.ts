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
};

export type BridgePayload = LedgerPayload | ReviewPayload | ReviewStatusPayload | LedgerListPayload;

class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  constructor(code: BridgeErrorCode) { super(code); this.code = code; }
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

export type BridgeAction = 'ledger.append' | 'ledger.receipt' | 'ledger.void' | 'ledger.list' | 'review.append' | 'review.status';
export function canonicalLedger(p: LedgerPayload): string { return JSON.stringify({ id: p.id, date: p.date, type: p.type, category: p.category, amountCents: p.amountCents, account: p.account, content: p.content, note: p.note, counterpartyAccount: p.counterpartyAccount, recordedAt: p.recordedAt }); }
export function canonicalLedgerList(p: LedgerListPayload): string { return JSON.stringify({ since: p.since }); }
export function canonicalReview(p: ReviewPayload): string { return JSON.stringify({ id: p.id, date: p.date, content: p.content, recordedAt: p.recordedAt }); }
export function canonicalReviewStatus(p: ReviewStatusPayload): string { return JSON.stringify({ ids: p.ids }); }
export function canonicalPayload(action: BridgeAction, payload: BridgePayload): string {
  if (action === 'review.append') return canonicalReview(payload as ReviewPayload);
  if (action === 'review.status') return canonicalReviewStatus(payload as ReviewStatusPayload);
  if (action === 'ledger.list') return canonicalLedgerList(payload as LedgerListPayload);
  return canonicalLedger(payload as LedgerPayload);
}
export function canonicalMessage(timestamp: number, requestId: string, action: BridgeAction, payload: BridgePayload): string { return `${timestamp}\n${requestId}\n${action}\n${canonicalPayload(action, payload)}`; }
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
export async function callBridge(env: Env, action: BridgeAction, payload: BridgePayload): Promise<ReviewStatusResult | LedgerListResult | void> {
  const url = bridgeUrl(env.APPS_SCRIPT_WEB_APP_URL);
  if (!env.APPS_SCRIPT_SHARED_SECRET || env.APPS_SCRIPT_SHARED_SECRET.length < 32) throw new BridgeError('BRIDGE_CONFIG_ERROR');
  const timestamp = Date.now();
  const requestId = action === 'review.status' || action === 'ledger.list' ? crypto.randomUUID() : (payload as LedgerPayload | ReviewPayload).id;
  let signature: string;
  try { signature = await signBridge(env.APPS_SCRIPT_SHARED_SECRET, canonicalMessage(timestamp, requestId, action, payload)); }
  catch { throw new BridgeError('BRIDGE_SIGN_ERROR'); }
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ timestamp, requestId, action, payload, signature }) });
  } catch { throw new BridgeError('BRIDGE_FETCH_ERROR'); }
  if (!response.ok) throw new BridgeError('BRIDGE_HTTP_ERROR');
  let result: unknown;
  try { result = await response.json(); }
  catch { throw new BridgeError('BRIDGE_JSON_ERROR'); }
  // Map exact allowlisted values; never forward remote response context.
  if (!result || typeof result !== 'object') throw new BridgeError('BRIDGE_REMOTE_ERROR');
  if ((result as { ok?: unknown }).ok !== true) throw new BridgeError(remoteFailureCode((result as { error?: unknown }).error));
  if (action === 'review.status') {
    return { ok: true, statuses: parseReviewStatuses((result as { statuses?: unknown }).statuses, (payload as ReviewStatusPayload).ids) };
  }
  if (action === 'ledger.list') {
    return { ok: true, rows: parseLedgerRows((result as { rows?: unknown }).rows) };
  }
}
