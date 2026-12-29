import { bridgeFailureCode, callBridge } from '../../_lib/bridge.ts';
import { json, sameOriginRead, sessionFor } from '../../_lib/security.ts';
import type { PagesHandler } from '../../_lib/types.ts';

function defaultSince(): string {
  const d = new Date(Date.now() - 90 * 86400000);
  return d.toISOString().slice(0, 10);
}

function parseSince(requestUrl: string): string {
  const raw = new URL(requestUrl, 'https://duanos.local').searchParams.get('since');
  if (raw === null) return defaultSince();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error();
  const d = new Date(raw + 'T00:00:00.000Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) throw new Error();
  return raw;
}

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  if (!sameOriginRead(request)) return json({ ok: false, error: 'ORIGIN_REJECTED' }, 403);
  let session;
  try { session = await sessionFor(request, env); }
  catch { return json({ ok: false, error: 'LEDGER_SESSION_ERROR' }, 503); }
  if (!session) return json({ ok: false, error: 'UNAUTHENTICATED' }, 401);
  let since: string;
  try { since = parseSince(request.url); }
  catch { return json({ ok: false, error: 'INVALID_PAYLOAD' }, 400); }
  try {
    const { rows, ids } = await callBridge(env, 'ledger.list', { since });
    return json({ ok: true, rows, ids });
  } catch (failure) {
    return json({ ok: false, error: bridgeFailureCode(failure) }, 502);
  }
};
