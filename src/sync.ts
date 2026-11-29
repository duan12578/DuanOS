import type { Entry, ReviewState, SyncState } from './domain';
import type { ReviewStatusItem } from './cloud';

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
