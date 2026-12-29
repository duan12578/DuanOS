import type { Entry, ReviewState, SyncState } from './domain';
import { ledgerEntryFromRow, normalizeAccount } from './domain.ts';
import type { LedgerRow } from './cloud';
import type { ReviewStatusItem } from './cloud';

function beijingDateTime(iso: string): string {
  // Format an ISO timestamp as Beijing 'yyyy-MM-dd HH:mm:ss'.
  return new Date(new Date(iso).getTime() + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}

export function ledgerRowMatches(entry: Entry, row: LedgerRow): boolean {
  if (entry.kind !== 'ledger' || !entry.amountCents || !entry.account || !entry.direction) return false;
  const type = entry.direction === 'transfer' ? '转账' : entry.direction === 'income' ? '收入' : '支出';
  if (entry.date !== row[0].trim()) return false;
  if (type !== row[1].trim()) return false;
  // Category (col 2) and note (col 6) are not stored on the local entry, so they
  // cannot be compared here. A sheet row recorded elsewhere (e.g. via chat) often
  // carries a category like '餐饮'; requiring it to be empty would make every
  // pull report a spurious update for such rows.
  const amount = parseFloat(row[3]);
  if (!Number.isFinite(amount) || Math.abs(entry.amountCents / 100 - amount) > 0.004) return false;
  if (normalizeAccount(entry.account) !== normalizeAccount(row[4])) return false;
  if (entry.text.trim() !== row[5].trim()) return false;
  if (entry.direction === 'transfer') {
    if (normalizeAccount(entry.counterpartyAccount ?? '') !== normalizeAccount(row[7])) return false;
  } else if (row[7].trim() !== '') return false;
  const parsed = ledgerEntryFromRow(row, entry.id);
  if (!parsed || beijingDateTime(entry.createdAt) !== beijingDateTime(parsed.createdAt)) return false;
  return true;
}

function ledgerLooseMatches(entry: Entry, parsed: Entry): boolean {
  if (entry.kind !== 'ledger' || parsed.kind !== 'ledger') return false;
  if (entry.direction !== parsed.direction) return false;
  if (entry.direction === 'transfer' &&
      normalizeAccount(entry.counterpartyAccount ?? '') !== normalizeAccount(parsed.counterpartyAccount ?? '')) return false;
  if (entry.date !== parsed.date) return false;
  if (entry.amountCents !== parsed.amountCents) return false;
  if (normalizeAccount(entry.account ?? '') !== normalizeAccount(parsed.account ?? '')) return false;
  // recordedAt to the second (sheet stores seconds; local ISO has milliseconds).
  return entry.createdAt.slice(0, 19) === parsed.createdAt.slice(0, 19);
}

export function mergeLedgerRows(entries: Entry[], rows: LedgerRow[], makeId: () => string = () => crypto.randomUUID()): { next: Entry[]; imported: number; updated: number; skipped: number } {
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  // Dedupe identical rows within the sheet list first (same 9 fields).
  const seen = new Set<string>();
  const uniqueRows: LedgerRow[] = [];
  for (const row of rows) {
    const key = JSON.stringify(row.map(cell => cell.trim()));
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueRows.push(row);
  }
  const next = [...entries];
  const incoming = uniqueRows.flatMap(row => {
    const parsed = ledgerEntryFromRow(row, row.sourceId ?? makeId());
    if (!parsed) { skipped++; return []; }
    return [{ row, parsed }];
  });
  for (const { row, parsed } of incoming) {
    // Match against the original snapshot, never a row imported in this pull.
    const exact = entries.findIndex(entry => ledgerRowMatches(entry, row));
    if (exact >= 0) {
      if (row.sourceId && entries[exact].syncState === 'synced' &&
          !next.some(entry => entry.id === row.sourceId) &&
          !entries.some((e, i) => i !== exact && ledgerRowMatches(e, row))) {
        next[exact] = { ...next[exact], id: row.sourceId };
        updated++;
      }
      continue;
    }
    if (row.sourceId && next.some(entry => entry.id === row.sourceId)) { skipped++; continue; }
    const looseIdx = entries.findIndex(entry => ledgerLooseMatches(entry, parsed));
    // Only a one-to-one match can safely use the legacy sheet text correction.
    if (!row.sourceId && looseIdx >= 0 && entries[looseIdx].syncState === 'synced' &&
        !entries.some((entry, index) => index !== looseIdx && ledgerLooseMatches(entry, parsed)) &&
        !incoming.some(other => other.parsed !== parsed && ledgerLooseMatches(other.parsed, parsed))) {
      next[looseIdx] = { ...next[looseIdx], text: parsed.text, date: parsed.date, amountCents: parsed.amountCents, account: parsed.account, counterpartyAccount: parsed.counterpartyAccount, direction: parsed.direction };
      updated++;
      continue;
    }
    next.push(parsed);
    imported++;
  }
  return { next, imported, updated, skipped };
}

type ReviewPatch = Partial<Pick<Entry, 'reviewState' | 'notionPageUrl' | 'reviewError'>>;

export function updateSync(entries: Entry[], id: string, syncState: SyncState, syncError?: string, reviewPatch?: ReviewPatch): Entry[] {
  return entries.map(entry => entry.id === id ? { ...entry, syncState, syncError, ...(reviewPatch ?? {}) } : entry);
}

export function pendingSyncCount(entries: Entry[]): number {
  return entries.filter(entry =>
    (entry.kind === 'ledger' && entry.syncState !== 'synced')
    || (entry.kind === 'review' && (entry.syncState === 'syncing' || entry.syncState === 'error'))
  ).length;
}

export function recoverStuckSync(entries: Entry[]): Entry[] {
  if (!entries.some(entry => entry.syncState === 'syncing')) return entries;
  return entries.map(entry =>
    entry.syncState === 'syncing'
      ? { ...entry, syncState: 'error', syncError: entry.syncError || 'CLOUD_FETCH_ERROR' }
      : entry
  );
}

function mapReviewPatch(entry: Entry, item: ReviewStatusItem): ReviewPatch | null {
  let reviewState: ReviewState;
  let notionPageUrl = entry.notionPageUrl;
  let reviewError: string | undefined;
  switch (item.state) {
    case 'organized':
    case 'processed':
      reviewState = 'organized';
      notionPageUrl = item.notionPageUrl || entry.notionPageUrl;
      reviewError = undefined;
      break;
    case 'ai_error':
    case 'failed':
    case 'error':
      reviewState = 'ai_error';
      reviewError = item.error || undefined;
      break;
    case 'skipped':
      reviewState = 'ai_error';
      reviewError = item.error || '已跳过（未写入 Notion）';
      break;
    case 'pending':
    case 'processing':
    case 'pending_ai':
      reviewState = 'pending_ai';
      reviewError = undefined;
      break;
    default:
      return null;
  }
  if (entry.reviewState === reviewState && entry.notionPageUrl === notionPageUrl && entry.reviewError === reviewError) {
    return null;
  }
  return { reviewState, notionPageUrl, reviewError };
}

export function applyReviewStatuses(entries: Entry[], statuses: Record<string, ReviewStatusItem>): Entry[] {
  let changed = false;
  const next = entries.map(entry => {
    if (entry.kind !== 'review' || entry.syncState !== 'synced') return entry;
    if (!Object.prototype.hasOwnProperty.call(statuses, entry.id)) return entry;
    const patch = mapReviewPatch(entry, statuses[entry.id]);
    if (!patch) return entry;
    changed = true;
    return { ...entry, ...patch };
  });
  return changed ? next : entries;
}
