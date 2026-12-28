import type { PagesContext } from '../../_lib/types.ts';
import { json, utf8 } from '../../_lib/security.ts';
import { dotPublicKey } from '../../_lib/maimemo-dot-public.ts';

const UPSTREAM = 'https://open.maimemo.com/open/api/v1/memo/study/get_study_progress';
const PATH = '/api/maimemo/progress';
const MAX_SKEW_MS = 60_000;

export async function verifyDot(request: Request, key: JsonWebKey = dotPublicKey, now = Date.now()): Promise<boolean> {
  const timestamp = request.headers.get('X-Dot-Timestamp') ?? '';
  const signature = request.headers.get('X-Dot-Signature') ?? '';
  if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > MAX_SKEW_MS ||
      !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const raw = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/') + '=='), c => c.charCodeAt(0));
    const publicKey = await crypto.subtle.importKey('jwk', key, {name:'ECDSA', namedCurve:'P-256'}, false, ['verify']);
    return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, publicKey, raw, utf8.encode('duanos-maimemo-v1\nGET\n' + PATH + '\n' + timestamp));
  } catch { return false; }
}

function record(value: unknown): Record<string,unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string,unknown> : undefined;
}

function kind(value: unknown) {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? 'uint' : 'invalid_number';
  return typeof value;
}

// Only fixed keys and type labels may leave the bridge on a schema failure.
function progressShape(value: unknown) {
  const p = record(value);
  return {type:kind(value),finished:kind(p?.finished),total:kind(p?.total),study_time:kind(p?.study_time)};
}

export async function readProgress(token: string, fetcher: typeof fetch = fetch): Promise<Response> {
  if (!token || /[^\x21-\x7e]/.test(token)) return json({ok:false,error:'NOT_CONFIGURED'},503);
  try {
    const upstream = await fetcher(UPSTREAM, {
      method:'POST', headers:{'Authorization':'Bearer ' + token,'Accept':'application/json','Content-Type':'application/json'},
      body:'{}', redirect:'manual', signal:AbortSignal.timeout(12_000),
    });
    if (!upstream.ok) return json({ok:false,error:'UPSTREAM_ERROR',upstream_status:upstream.status},502);
    const raw: unknown = await upstream.json();
    const body = record(raw);
    const nested = record(body?.data)?.progress;
    const wrapped = nested !== undefined;
    const direct = record(body?.progress);
    const progress = wrapped ? record(nested) : direct;
    const fields = ['finished','total','study_time'];
    const conflict = wrapped && body?.progress !== undefined
      && fields.some(key=>direct?.[key] !== progress?.[key]);
    const errors = body?.errors;
    const failed = body?.success === false || (Array.isArray(errors) && errors.length > 0)
      || !!body?.error;
    if (failed || (body?.success !== undefined && body.success !== true)
        || (errors !== undefined && !Array.isArray(errors))
        || (wrapped && (body?.success !== true || !Array.isArray(errors) || body.error !== undefined))
        || conflict || !progress || !fields.every(key=>kind(progress[key])==='uint')) {
      return json({ok:false,error:failed?'UPSTREAM_BUSINESS_ERROR':'INVALID_UPSTREAM_RESPONSE',
        shape:{
          root:kind(raw),success:kind(body?.success),errors:kind(errors),error:kind(body?.error),
          progress:progressShape(body?.progress),
          data:kind(body?.data),data_progress:progressShape(record(body?.data)?.progress),
          result:kind(body?.result),result_progress:progressShape(record(body?.result)?.progress),
        }},502);
    }
    return json({ok:true,source:'maimemo',checked_at:new Date().toISOString(),progress:{
      finished:progress.finished,total:progress.total,study_time:progress.study_time,
    }});
  } catch { return json({ok:false,error:'UPSTREAM_UNAVAILABLE'},502); }
}

export async function onRequest({request,env}:PagesContext):Promise<Response> {
  const url = new URL(request.url);
  if(request.method !== 'GET') return json({ok:false,error:'METHOD_NOT_ALLOWED'},405);
  if(url.pathname !== PATH || url.search) return json({ok:false,error:'INVALID_REQUEST'},400);
  if(!await verifyDot(request)) return json({ok:false,error:'UNAUTHORIZED'},401);
  return readProgress(env.MAIMEMO_API_TOKEN?.trim() ?? '');
}
