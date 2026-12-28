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

export async function readProgress(token: string, fetcher: typeof fetch = fetch): Promise<Response> {
  if (!token || /[^\x21-\x7e]/.test(token)) return json({ok:false,error:'NOT_CONFIGURED'},503);
  try {
    const upstream = await fetcher(UPSTREAM, {
      method:'POST', headers:{'Authorization':'Bearer ' + token,'Accept':'application/json','Content-Type':'application/json'},
      body:'{}', redirect:'manual', signal:AbortSignal.timeout(12_000),
    });
    if (!upstream.ok) return json({ok:false,error:'UPSTREAM_ERROR',upstream_status:upstream.status},502);
    const body = await upstream.json() as {progress?:{finished?:unknown,total?:unknown,study_time?:unknown}};
    const progress = body?.progress;
    if (!progress || ![progress.finished,progress.total,progress.study_time].every(v=>typeof v==='number' && Number.isSafeInteger(v) && v>=0)) {
      return json({ok:false,error:'INVALID_UPSTREAM_RESPONSE'},502);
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
