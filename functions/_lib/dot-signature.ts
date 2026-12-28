import { utf8 } from './security.ts';
import { dotPublicKey } from './maimemo-dot-public.ts';
const MAX_SKEW_MS = 60_000;

export async function verifySignedGet(request: Request, domain: string, target: string, key: JsonWebKey = dotPublicKey, now = Date.now()): Promise<boolean> {
  const timestamp = request.headers.get('X-Dot-Timestamp') ?? '';
  const signature = request.headers.get('X-Dot-Signature') ?? '';
  if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > MAX_SKEW_MS ||
      !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const raw = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/') + '=='), c => c.charCodeAt(0));
    const publicKey = await crypto.subtle.importKey('jwk', key, {name:'ECDSA', namedCurve:'P-256'}, false, ['verify']);
    return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, publicKey, raw, utf8.encode(domain + '\nGET\n' + target + '\n' + timestamp));
  } catch { return false; }
}
