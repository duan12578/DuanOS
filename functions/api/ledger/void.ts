import { bridgeFailureCode, callBridge } from '../../_lib/bridge.ts';
import { validateLedgerPayload } from '../../_lib/ledger.ts';
import { json, sameOrigin, sessionFor } from '../../_lib/security.ts';
import type { PagesHandler } from '../../_lib/types.ts';

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  if (!sameOrigin(request)) return json({ ok: false, error: 'ORIGIN_REJECTED' }, 403);
  let session;
  try { session = await sessionFor(request, env); }
  catch { return json({ ok: false, error: 'LEDGER_SESSION_ERROR' }, 503); }
  if (!session) return json({ ok: false, error: 'UNAUTHENTICATED' }, 401);
  let payload; try { payload = validateLedgerPayload(await request.json()); } catch { return json({ ok: false, error: 'INVALID_PAYLOAD' }, 400); }
  const key = `ledger:${payload.id}`;
  // The bridge is the source of truth: it only clears a row it previously wrote
  // for this id, and reports NOT_FOUND otherwise. No KV pre-check, so a lost KV
  // entry cannot block undoing a row that is still in the sheet.
  try { await callBridge(env, 'ledger.void', payload); }
  catch (failure) { return json({ ok: false, error: bridgeFailureCode(failure) }, 502); }
  // Drop the terminal state so the same id can sync again if the user re-adds it.
  // A cleanup failure must not override the confirmed void.
  try { await env.DUANOS_KV.delete(key); }
  catch { console.error('LEDGER_VOID_STATE_DELETE_ERROR'); }
  return json({ ok: true, voided: true });
};
