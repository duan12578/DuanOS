import type { Env, PagesContext } from '../../_lib/types.ts';

export interface WordItem {
  text: string;
  start_offset?: string;
  end_offset?: string;
  speaker?: string;
}

export interface ParsedTranscribe {
  transcript: string;
  words: WordItem[];
}

interface UploadedFileInfo {
  uri: string;
  mimeType: string;
  name: string;
  state: string;
}

const SUPPORTED_MIMES = new Set([
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/aac',
  'audio/ogg',
  'audio/flac',
  'audio/x-m4a',
]);

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const KV_TTL_SECONDS = 86400;
const POLL_INTERVAL_MS = 2000;
const MAX_POLL_ATTEMPTS = 15;
const RATE_LIMIT_BACKOFFS_MS = [1000, 2000, 4000];

const encoder = new TextEncoder();

export function dedupKey(recordingId: string, segmentIndex: number): string {
  return `transcribe:${recordingId}:${segmentIndex}`;
}

export function isSupportedMime(contentType: string | null): boolean {
  if (!contentType) return false;
  const base = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return SUPPORTED_MIMES.has(base);
}

export function parseTranscribeResponse(json: unknown): ParsedTranscribe {
  if (!json || typeof json !== 'object') {
    return { transcript: '', words: [] };
  }
  const obj = json as Record<string, unknown>;
  const rawOutputText = typeof obj.output_text === 'string' ? obj.output_text : '';
  const words: WordItem[] = [];
  const contentTexts: string[] = [];
  const steps = Array.isArray(obj.steps) ? obj.steps : [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const contents = Array.isArray((step as Record<string, unknown>).content)
      ? ((step as Record<string, unknown>).content as unknown[])
      : [];
    for (const item of contents) {
      if (!item || typeof item !== 'object') continue;
      // verbatim 无词级时间戳时（异步切片 attempt2），正文在 content[].text，
      // output_text 为空且无 word_info 注解；旧解析器只读这两处导致整片文本丢失。
      const itemText = (item as Record<string, unknown>).text;
      if (typeof itemText === 'string' && itemText) contentTexts.push(itemText);
      const annotations = Array.isArray((item as Record<string, unknown>).annotations)
        ? ((item as Record<string, unknown>).annotations as unknown[])
        : [];
      for (const ann of annotations) {
        if (!ann || typeof ann !== 'object') continue;
        const annObj = ann as Record<string, unknown>;
        if (annObj.type === 'word_info') {
          const text = typeof annObj.text === 'string' ? annObj.text : '';
          const word: WordItem = { text };
          if (typeof annObj.start_offset === 'string') word.start_offset = annObj.start_offset;
          if (typeof annObj.end_offset === 'string') word.end_offset = annObj.end_offset;
          if (typeof annObj.speaker === 'string') word.speaker = annObj.speaker;
          words.push(word);
        }
      }
    }
  }
  const transcript = rawOutputText || contentTexts.join('') || words.map((w) => w.text).join('');
  return { transcript, words };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function redactKey(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join('***');
}

function truncateDetail(raw: string, apiKey?: string): string {
  return redactKey(raw, apiKey).slice(0, 500);
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(digest);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUploadedFile(raw: unknown): UploadedFileInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const target = r.file && typeof r.file === 'object' ? (r.file as Record<string, unknown>) : r;
  const uri = typeof target.uri === 'string' ? target.uri : '';
  const mimeType = typeof target.mimeType === 'string' ? target.mimeType : '';
  const name = typeof target.name === 'string' ? target.name : '';
  const state = typeof target.state === 'string' ? target.state : '';
  if (!uri || !name) return null;
  return { uri, mimeType, name, state };
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;
  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
  }
  const secret = env.FANEAR_WEBHOOK_SECRET;
  if (!secret || secret.length < 32) {
    return jsonResponse({ ok: false, error: 'NOT_CONFIGURED' }, 503);
  }
  const authHeader = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  const [providedHash, expectedHash] = await Promise.all([
    sha256Bytes(match[1]),
    sha256Bytes(secret),
  ]);
  if (!constantTimeEqual(providedHash, expectedHash)) {
    return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  }
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) return jsonResponse({ ok: false, error: 'NOT_CONFIGURED' }, 503);

  const recordingId = request.headers.get('x-recording-id')?.trim() ?? '';
  if (!recordingId || recordingId.length > 128) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST', detail: 'Invalid or missing x-recording-id header (must be non-empty and <= 128 chars)' }, 400);
  }
  const rawSegmentIndex = request.headers.get('x-segment-index')?.trim() ?? '';
  if (!/^\d+$/.test(rawSegmentIndex)) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST', detail: 'Invalid or missing x-segment-index header (must be integer >= 0)' }, 400);
  }
  const segmentIndex = Number.parseInt(rawSegmentIndex, 10);
  if (!Number.isSafeInteger(segmentIndex) || segmentIndex < 0) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST', detail: 'Invalid x-segment-index header (must be integer >= 0)' }, 400);
  }
  const contentTypeHeader = request.headers.get('Content-Type');
  if (!isSupportedMime(contentTypeHeader)) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST', detail: 'Unsupported Content-Type' }, 400);
  }
  const mime = contentTypeHeader!.split(';')[0].trim().toLowerCase();
  const audioBuffer = await request.arrayBuffer();
  const byteLength = audioBuffer.byteLength;
  if (byteLength === 0) {
    return jsonResponse({ ok: false, error: 'BAD_REQUEST', detail: 'Empty audio body' }, 400);
  }
  if (byteLength > MAX_AUDIO_BYTES) {
    return jsonResponse({ ok: false, error: 'TOO_LARGE' }, 413);
  }

  const key = dedupKey(recordingId, segmentIndex);
  let lockOwned = false;
  const releaseLock = async (): Promise<void> => {
    if (lockOwned) {
      lockOwned = false;
      try { await env.DUANOS_KV.delete(key); } catch { /* ignore */ }
    }
  };
  const cachedRaw = await env.DUANOS_KV.get(key);
  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw) as Record<string, unknown>;
      if ('transcript' in parsed) {
        return jsonResponse({ ...parsed, deduped: true }, 200);
      }
      if (parsed.processing === true && typeof parsed.started_at === 'number'
          && Date.now() - parsed.started_at < 600_000) {
        return jsonResponse({ ok: false, error: 'PROCESSING', retryable: true }, 409);
      }
    } catch {
      // Fall through if cached value is malformed
    }
  }
  await env.DUANOS_KV.put(key, JSON.stringify({ processing: true, started_at: Date.now() }), { expirationTtl: 600 });
  lockOwned = true;

  const startedAt = Date.now();
  try {
    const startRes = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(byteLength),
        'X-Goog-Upload-Header-Content-Type': mime,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: key } }),
    });
    if (!startRes.ok) {
      const errText = await startRes.text();
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', status: startRes.status, detail: truncateDetail(errText, apiKey) }, 502);
    }
    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) {
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: 'Missing x-goog-upload-url header in resumable upload start response' }, 502);
    }
    const uploadRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Command': 'upload, finalize',
        'X-Goog-Upload-Offset': '0',
        'Content-Length': String(byteLength),
      },
      body: audioBuffer,
    });
    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', status: uploadRes.status, detail: truncateDetail(errText, apiKey) }, 502);
    }
    let uploadJson: unknown;
    try {
      uploadJson = await uploadRes.json();
    } catch {
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: 'Invalid JSON in file upload response' }, 502);
    }
    let fileInfo = normalizeUploadedFile(uploadJson);
    if (!fileInfo) {
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: 'Missing file metadata in upload response' }, 502);
    }
    let pollCount = 0;
    while (fileInfo.state !== 'ACTIVE') {
      if (fileInfo.state === 'FAILED') {
        await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: `Uploaded file entered FAILED state: ${fileInfo.name}` }, 502);
      }
      if (pollCount >= MAX_POLL_ATTEMPTS) {
        await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: `Timed out waiting for file ${fileInfo.name} to become ACTIVE (last state: ${fileInfo.state})` }, 502);
      }
      await sleep(POLL_INTERVAL_MS);
      pollCount++;
      const pollRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}`, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
      });
      if (!pollRes.ok) {
        const errText = await pollRes.text();
        await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', status: pollRes.status, detail: truncateDetail(errText, apiKey) }, 502);
      }
      const pollJson = await pollRes.json();
      const updated = normalizeUploadedFile(pollJson);
      if (updated) {
        fileInfo = { ...fileInfo, ...updated, mimeType: updated.mimeType || fileInfo.mimeType || mime };
      }
    }
    const effectiveMime = fileInfo.mimeType || mime;
    const interactionBody = JSON.stringify({
      model: 'gemini-transcribe-1',
      input: [{ type: 'audio', uri: fileInfo.uri, mime_type: effectiveMime }],
      generation_config: {
        transcription_config: {
          language_codes: ['zh-CN'],
          mode: { type: 'verbatim', timestamp_granularities: ['word'] },
        },
      },
    });
    let interactRes: Response | null = null;
    for (let attempt = 0; attempt <= RATE_LIMIT_BACKOFFS_MS.length; attempt++) {
      interactRes = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
        body: interactionBody,
      });
      if (interactRes.status !== 429 && interactRes.status !== 503) break;
      if (attempt < RATE_LIMIT_BACKOFFS_MS.length) await sleep(RATE_LIMIT_BACKOFFS_MS[attempt]);
    }
    if (!interactRes) {
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: 'No response received from interactions endpoint' }, 502);
    }
    if (interactRes.status === 429) {
      await releaseLock(); return jsonResponse({ ok: false, error: 'RATE_LIMITED', retryable: true }, 429);
    }
    if (!interactRes.ok) {
      const errText = await interactRes.text();
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', status: interactRes.status, detail: truncateDetail(errText, apiKey) }, 502);
    }
    let interactJson: unknown;
    try {
      interactJson = await interactRes.json();
    } catch {
      await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: 'Invalid JSON in interactions response' }, 502);
    }
    const { transcript, words } = parseTranscribeResponse(interactJson);
    const payload = {
      ok: true,
      engine: 'gemini-transcribe-1',
      recording_id: recordingId,
      segment_index: segmentIndex,
      transcript,
      empty: transcript === '' && words.length === 0,
      words,
      deduped: false,
      elapsed_ms: Date.now() - startedAt,
    };
    await env.DUANOS_KV.put(key, JSON.stringify(payload), { expirationTtl: KV_TTL_SECONDS });
    lockOwned = false;
    return jsonResponse(payload, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await releaseLock(); return jsonResponse({ ok: false, error: 'UPSTREAM', detail: truncateDetail(message, apiKey) }, 502);
  }
}
