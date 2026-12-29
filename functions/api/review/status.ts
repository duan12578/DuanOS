import { bridgeFailureCode, callBridge } from '../../_lib/bridge.ts';
import { json, sameOriginRead, sessionFor } from '../../_lib/security.ts';
import type { PagesHandler } from '../../_lib/types.ts';

function parseStatusIds(requestUrl: string): string[] {
  const params = new URL(requestUrl, 'https://duanos.local').searchParams.getAll('ids');
  if (params.length !== 1 || !params[0]) throw new Error();
  const ids = params[0].split(',');
  if (ids.length === 0 || ids.length > 100) throw new Error();
  for (const id of ids) {
    if (id === '__proto__' || id === 'constructor' || id === 'prototype' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw new Error();
    }
  }
  return ids;
}

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  if (!sameOriginRead(request)) return json({ ok: false, error: 'ORIGIN_REJECTED' }, 403);
  let session;
  try { session = await sessionFor(request, env); }
  catch { return json({ ok: false, error: 'LEDGER_SESSION_ERROR' }, 503); }
  if (!session) return json({ ok: false, error: 'UNAUTHENTICATED' }, 401);
  let ids: string[];
  try { ids = parseStatusIds(request.url); }
  catch { return json({ ok: false, error: 'INVALID_PAYLOAD' }, 400); }
  try {
    const { statuses } = await callBridge(env, 'review.status', { ids });
    return json({ ok: true, statuses });
  } catch (failure) {
    return json({ ok: false, error: bridgeFailureCode(failure) }, 502);
  }
};
