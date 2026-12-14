import type { PagesContext } from '../../../../../_lib/types.ts';
import { isSupportedMime, parseTranscribeResponse, type WordItem } from '../../../transcribe.ts';

export interface AsrSegment { id: number; start: number; end: number; text: string; }

const MAX_ASR_BYTES = 25 * 1024 * 1024;
const EXT_TO_MIME: Record<string, string> = {
  m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
  ogg: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm',
};
const encoder = new TextEncoder();

export function mimeFromFilename(name: string): string | null {
  if (!name || typeof name !== 'string') return null;
  const clean = name.split('?')[0].split('#')[0].trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot < 0 || dot === clean.length - 1) return null;
  return EXT_TO_MIME[clean.slice(dot + 1)] ?? null;
}

function parseOffsetSeconds(s?: string): number {
  if (typeof s !== 'string') return 0;
  const m = /^([+-]?\d+(?:\.\d+)?)s?$/i.exec(s.trim());
  if (!m) return 0;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) ? n : 0;
}

export function groupWordsToSegments(words: WordItem[]): AsrSegment[] {
  if (!Array.isArray(words) || words.length === 0) return [];
  const segments: AsrSegment[] = [];
  let cur: WordItem[] = [];
  let start = 0;
  let end = 0;
  const flush = () => {
    if (!cur.length) return;
    segments.push({ id: segments.length, start, end: Math.max(start, end), text: cur.map((w) => w.text ?? '').join('') });
    cur = [];
  };
  for (const w of words) {
    if (!w || typeof w !== 'object') continue;
    const ws = parseOffsetSeconds(w.start_offset);
    const we = w.end_offset !== undefined ? parseOffsetSeconds(w.end_offset) : ws;
    if (!cur.length) { cur.push(w); start = ws; end = Math.max(ws, we); }
    else if (ws - end > 1.0) { flush(); cur.push(w); start = ws; end = Math.max(ws, we); }
    else { cur.push(w); if (we > end) end = we; }
    if (/[。！？!?]\s*$/.test(w.text ?? '')) flush();
  }
  flush();
  return segments;
}

function errRes(message: string, status: number, type = 'invalid_request_error'): Response {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}
const redact = (t: string, k?: string) => (k ? t.split(k).join('***') : t).slice(0, 500);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sha256Bytes(v: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(v)));
}
function ctEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

interface FileInfo { uri: string; mimeType: string; name: string; state: string; }
function normalizeFile(raw: unknown): FileInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const t = r.file && typeof r.file === 'object' ? (r.file as Record<string, unknown>) : r;
  const uri = typeof t.uri === 'string' ? t.uri : '';
  const name = typeof t.name === 'string' ? t.name : '';
  if (!uri || !name) return null;
  return {
    uri, name,
    mimeType: typeof t.mimeType === 'string' ? t.mimeType : '',
    state: typeof t.state === 'string' ? t.state : '',
  };
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;
  if (request.method !== 'POST') return errRes('Method not allowed', 405);
  const secret = env.FANEAR_WEBHOOK_SECRET;
  if (!secret || secret.length < 32) return errRes('Service not configured', 503, 'server_error');
  const match = /^Bearer\s+(\S+)$/.exec((request.headers.get('Authorization') ?? '').trim());
  if (!match) return errRes('Unauthorized', 401, 'authentication_error');
  const [ph, eh] = await Promise.all([sha256Bytes(match[1]), sha256Bytes(secret)]);
  if (!ctEqual(ph, eh)) return errRes('Unauthorized', 401, 'authentication_error');

  let form: any;
  try { form = await request.formData(); } catch { return errRes('Invalid multipart form data', 400); }
  const fileField = form.get('file');
  if (!fileField || typeof fileField !== 'object' || typeof (fileField as Blob).arrayBuffer !== 'function') {
    return errRes('Missing file field', 400);
  }
  const fileObj = fileField as Blob & { name?: string; type?: string };
  const fileName = typeof fileObj.name === 'string' ? fileObj.name : '';
  const rawType = typeof fileObj.type === 'string' ? fileObj.type.trim() : '';
  let mime: string | null = null;
  if (rawType) {
    if (!isSupportedMime(rawType)) return errRes('Unsupported audio format', 400);
    mime = rawType.split(';')[0].trim().toLowerCase();
  } else {
    const inferred = mimeFromFilename(fileName);
    if (!inferred || !isSupportedMime(inferred)) return errRes('Unsupported audio format', 400);
    mime = inferred;
  }
  const rfRaw = form.get('response_format');
  const responseFormat = typeof rfRaw === 'string' && rfRaw.trim() ? rfRaw.trim().toLowerCase() : 'json';
  const audioBuffer = await fileObj.arrayBuffer();
  if (audioBuffer.byteLength === 0) return errRes('Audio file is empty', 400);
  if (audioBuffer.byteLength > MAX_ASR_BYTES) return errRes('Audio file exceeds 25MB limit', 413);
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) return errRes('Service not configured', 503, 'server_error');

  try {
    const startRes = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(audioBuffer.byteLength),
        'X-Goog-Upload-Header-Content-Type': mime,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: fileName || 'fanear-asr' } }),
    });
    if (!startRes.ok) return errRes(`Upstream upload start failed (${startRes.status}): ${redact(await startRes.text(), apiKey)}`, 502, 'server_error');
    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) return errRes('Upstream upload start missing x-goog-upload-url', 502, 'server_error');
    const uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: { 'X-Goog-Upload-Command': 'upload, finalize', 'X-Goog-Upload-Offset': '0', 'Content-Length': String(audioBuffer.byteLength) },
      body: audioBuffer,
    });
    if (!uploadRes.ok) return errRes(`Upstream file upload failed (${uploadRes.status}): ${redact(await uploadRes.text(), apiKey)}`, 502, 'server_error');
    let fileInfo = normalizeFile(await uploadRes.json());
    if (!fileInfo) return errRes('Upstream upload response missing file metadata', 502, 'server_error');
    for (let poll = 0; fileInfo.state !== 'ACTIVE'; poll++) {
      if (fileInfo.state === 'FAILED') return errRes(`Upstream file entered FAILED state: ${fileInfo.name}`, 502, 'server_error');
      if (poll >= 15) return errRes(`Timed out waiting for file ${fileInfo.name} to become ACTIVE`, 502, 'server_error');
      await sleep(2000);
      const pollRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}`, {
        headers: { 'x-goog-api-key': apiKey },
      });
      if (!pollRes.ok) return errRes(`Upstream file poll failed (${pollRes.status}): ${redact(await pollRes.text(), apiKey)}`, 502, 'server_error');
      const updated = normalizeFile(await pollRes.json());
      if (updated) fileInfo = { ...fileInfo, ...updated, mimeType: updated.mimeType || fileInfo.mimeType || mime };
    }
    const body = JSON.stringify({
      model: 'gemini-transcribe-1',
      input: [{ type: 'audio', uri: fileInfo.uri, mime_type: fileInfo.mimeType || mime }],
      generation_config: { transcription_config: { language_codes: ['zh-CN'], mode: { type: 'verbatim', timestamp_granularities: ['word'] } } },
    });
    let res: Response | null = null;
    for (let attempt = 0; attempt <= 3; attempt++) {
      res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
        body,
      });
      if (res.status !== 429 && res.status !== 503) break;
      if (attempt < 3) await sleep([1000, 2000, 4000][attempt]);
    }
    if (!res || !res.ok) {
      const code = res ? res.status : 502;
      const text = res ? await res.text() : 'No response from interactions';
      return errRes(`Upstream transcription failed (${code}): ${redact(text, apiKey)}`, 502, 'server_error');
    }
    const { transcript, words } = parseTranscribeResponse(await res.json());
    if (responseFormat === 'text') {
      return new Response(transcript, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (responseFormat === 'verbose_json') {
      const last = words[words.length - 1];
      const duration = last ? parseOffsetSeconds(last.end_offset ?? last.start_offset) : 0;
      const segments = words.length ? groupWordsToSegments(words)
        : transcript ? [{ id: 0, start: 0, end: duration, text: transcript }] : [];
      return new Response(JSON.stringify({ task: 'transcribe', language: 'zh', duration, text: transcript, segments }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ text: transcript }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return errRes(`Upstream error: ${redact(err instanceof Error ? err.message : String(err), apiKey)}`, 502, 'server_error');
  }
}
