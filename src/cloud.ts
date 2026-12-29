import type { Entry } from './domain';
import { safeSyncErrorCode } from './sync-errors.ts';

export type CloudStatus = { ok: boolean; authenticated: boolean };
export type ReviewStatusItem = { state: string; notionPageUrl: string; error: string };
export type LedgerRow = { sourceId?: string } & [string, string, string, string, string, string, string, string, string];

export async function loginOwner(password: string): Promise<void> {
  const response = await fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ password }) });
  const result = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
  if (!response.ok || !result.ok) throw new Error(result.error || 'LOGIN_FAILED');
}

export async function logoutOwner(): Promise<void> {
  const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('LOGOUT_FAILED');
}

export function ledgerPayload(entry: Entry) {
  if (entry.kind !== 'ledger' || !entry.amountCents || !entry.account?.trim() || !entry.direction) throw new Error('INVALID_LEDGER_ENTRY');
  if (entry.direction === 'transfer' && (!entry.counterpartyAccount?.trim() || entry.account.trim() === entry.counterpartyAccount.trim())) throw new Error('INVALID_LEDGER_ENTRY');
  return {
    id: entry.id,
    date: entry.date,
    type: entry.direction === 'transfer' ? '转账' as const : entry.direction === 'income' ? '收入' as const : '支出' as const,
    category: '',
    amountCents: entry.amountCents,
    account: entry.account,
    content: entry.text,
    note: '',
    counterpartyAccount: entry.direction === 'transfer' ? entry.counterpartyAccount : '',
    recordedAt: entry.createdAt,
  };
}

export function reviewPayload(entry: Entry) {
  if (entry.kind !== 'review' || !entry.id?.trim() || !entry.date?.trim() || !entry.text?.trim() || !entry.createdAt?.trim()) {
    throw new Error('INVALID_PAYLOAD');
  }
  return {
    id: entry.id,
    date: entry.date,
    content: entry.text,
    recordedAt: entry.createdAt,
  };
}

export async function fetchCloudStatus(): Promise<CloudStatus> {
  const response = await fetch('/api/health', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('HEALTH_FAILED');
  return response.json();
}

export async function syncLedgerEntry(entry: Entry): Promise<{ receiptSent: boolean }> {
  // Build/validate before fetch so malformed local records retain their own code.
  const payload = ledgerPayload(entry);
  let response: Response;
  try { response = await fetch('/api/ledger', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) }); }
  catch { throw new Error('CLOUD_FETCH_ERROR'); }
  let result: { ok?: unknown; receiptSent?: unknown; error?: unknown } | null;
  try { result = await response.json(); }
  catch { throw new Error(response.ok ? 'CLOUD_JSON_ERROR' : 'CLOUD_HTTP_ERROR'); }
  if (!response.ok || result?.ok !== true) {
    const code = result?.error === undefined
      ? (response.ok ? 'CLOUD_RESPONSE_ERROR' : 'CLOUD_HTTP_ERROR')
      : safeSyncErrorCode(result.error);
    throw new Error(code);
  }
  return { receiptSent: result.receiptSent !== false };
}

export async function voidLedgerEntry(entry: Entry): Promise<{ voided: boolean }> {
  // Build/validate before fetch so malformed local records retain their own code.
  const payload = ledgerPayload(entry);
  let response: Response;
  try { response = await fetch('/api/ledger/void', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) }); }
  catch { throw new Error('CLOUD_FETCH_ERROR'); }
  let result: { ok?: unknown; voided?: unknown; error?: unknown } | null;
  try { result = await response.json(); }
  catch { throw new Error(response.ok ? 'CLOUD_JSON_ERROR' : 'CLOUD_HTTP_ERROR'); }
  if (!response.ok || result?.ok !== true) {
    const code = result?.error === undefined
      ? (response.ok ? 'CLOUD_RESPONSE_ERROR' : 'CLOUD_HTTP_ERROR')
      : safeSyncErrorCode(result.error);
    throw new Error(code);
  }
  return { voided: result.voided === true };
}

async function requestCloudJson(request: () => Promise<Response>): Promise<Record<string, unknown>> {
  let response: Response;
  try { response = await request(); }
  catch { throw new Error('CLOUD_FETCH_ERROR'); }
  let result: Record<string, unknown> | null;
  try { result = await response.json(); }
  catch { throw new Error(response.ok ? 'CLOUD_JSON_ERROR' : 'CLOUD_HTTP_ERROR'); }
  if (!response.ok || result?.ok !== true) {
    const code = result?.error === undefined
      ? (response.ok ? 'CLOUD_RESPONSE_ERROR' : 'CLOUD_HTTP_ERROR')
      : safeSyncErrorCode(result.error);
    throw new Error(code);
  }
  return result;
}

export async function fetchLedgerRows(since?: string): Promise<LedgerRow[]> {
  const query = since ? `?since=${encodeURIComponent(since)}` : '';
  const result = await requestCloudJson(() => fetch(`/api/ledger/list${query}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  }));
  const rows = result.rows;
  if (!Array.isArray(rows)) throw new Error('CLOUD_RESPONSE_ERROR');
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 9 || !row.every(cell => typeof cell === 'string')) {
      throw new Error('CLOUD_RESPONSE_ERROR');
    }
  }
  const ids = result.ids;
  if (Array.isArray(ids) && ids.length === rows.length) {
    rows.forEach((row, i) => {
      const id = ids[i];
      if (typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id)) {
        Object.defineProperty(row, 'sourceId', { value: id });
      }
    });
  }
  return rows as LedgerRow[];
}

export async function syncReviewEntry(entry: Entry): Promise<void> {
  // Build/validate before fetch so malformed local records retain their own code.
  const payload = reviewPayload(entry);
  await requestCloudJson(() => fetch('/api/review', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  }));
}

export async function fetchReviewStatuses(ids: string[]): Promise<Record<string, ReviewStatusItem>> {
  const cleanIds = Array.from(new Set(ids.map(id => id.trim()).filter(Boolean)));
  if (cleanIds.length === 0) return {};
  const merged: Record<string, ReviewStatusItem> = {};
  for (let i = 0; i < cleanIds.length; i += 100) {
    const chunk = cleanIds.slice(i, i + 100);
    const query = chunk.map(encodeURIComponent).join(',');
    const result = await requestCloudJson(() => fetch(`/api/review/status?ids=${query}`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    }));
    const statuses = result.statuses;
    if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) {
      throw new Error('CLOUD_RESPONSE_ERROR');
    }
    for (const [id, item] of Object.entries(statuses as Record<string, unknown>)) {
      if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('CLOUD_RESPONSE_ERROR');
      const record = item as { state?: unknown; notionPageUrl?: unknown; error?: unknown };
      if (typeof record.state !== 'string') throw new Error('CLOUD_RESPONSE_ERROR');
      merged[id] = {
        state: record.state,
        notionPageUrl: typeof record.notionPageUrl === 'string' ? record.notionPageUrl : '',
        error: typeof record.error === 'string' ? record.error : '',
      };
    }
  }
  return merged;
}

export type ImportStatus = { ok: true; status: 'processing' | 'done' | 'failed'; chars?: number; row?: number; action?: string; fallback?: boolean; error?: string };

async function importJson(res: Response): Promise<any> {
  let data: any = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const code = data && typeof data.error === 'string' && data.error ? data.error : `HTTP_${res.status}`;
    const err = new Error(code) as Error & { code?: string };
    err.code = code;
    throw err;
  }
  return data;
}

export async function importRecording(file: Blob, recordedAt: string, fileName: string): Promise<{ import_id: string }> {
  const res = await fetch('/api/fanear/import', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': file.type || 'audio/mp4', 'x-recorded-at': recordedAt, 'x-file-name': encodeURIComponent(fileName) },
    body: file,
  });
  const data = await importJson(res);
  return { import_id: String(data?.import_id ?? '') };
}

export async function fetchImportStatus(id: string): Promise<ImportStatus> {
  const res = await fetch(`/api/fanear/import?id=${encodeURIComponent(id)}`, { method: 'GET', credentials: 'same-origin' });
  return importJson(res) as Promise<ImportStatus>;
}

export async function submitImportFallback(id: string, transcript: string): Promise<{ row?: number; chars?: number; deduped?: boolean }> {
  const res = await fetch('/api/fanear/import-fallback', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ import_id: id, transcript }),
  });
  const data = await importJson(res);
  return { row: data?.row, chars: data?.chars, deduped: data?.deduped };
}
