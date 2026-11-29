import { bridgeFailureCode, callBridge, type ReviewPayload } from '../_lib/bridge.ts';
import { json, sameOrigin, sessionFor } from '../_lib/security.ts';
import type { PagesHandler } from '../_lib/types.ts';

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function validateReviewPayload(input: unknown): ReviewPayload {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
  const raw = input as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(raw.id)) throw new Error();
  if (raw.requestId !== undefined && raw.requestId !== raw.id) throw new Error();
  if (typeof raw.date !== 'string' || !isValidDate(raw.date)) throw new Error();
  if (typeof raw.content !== 'string' || raw.content.length > 4000 || raw.content.trim().length === 0) throw new Error();
  if (typeof raw.recordedAt !== 'string' || raw.recordedAt.length > 4000 || !Number.isFinite(Date.parse(raw.recordedAt))) throw new Error();
  return { id: raw.id, date: raw.date, content: raw.content, recordedAt: raw.recordedAt };
}

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  if (!sameOrigin(request)) return json({ ok: false, error: 'ORIGIN_REJECTED' }, 403);
  let session;
  try { session = await sessionFor(request, env); }
  catch { return json({ ok: false, error: 'LEDGER_SESSION_ERROR' }, 503); }
  if (!session) return json({ ok: false, error: 'UNAUTHENTICATED' }, 401);
  let payload: ReviewPayload;
  try { payload = validateReviewPayload(await request.json()); }
  catch { return json({ ok: false, error: 'INVALID_PAYLOAD' }, 400); }
  try { await callBridge(env, 'review.append', payload); }
  catch (failure) { return json({ ok: false, error: bridgeFailureCode(failure) }, 502); }
  return json({ ok: true });
};
