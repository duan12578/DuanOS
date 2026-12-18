import type { Env, PagesContext } from '../../../../../_lib/types.ts';
import { isSupportedMime, parseTranscribeResponse, type WordItem } from '../../../transcribe.ts';

export interface AsrSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

interface UploadedFileInfo {
  uri: string;
  mimeType: string;
  name: string;
  state: string;
}

const MAX_ASR_BYTES = 25 * 1024 * 1024;
const POLL_INTERVAL_MS = 2000;
const MAX_POLL_ATTEMPTS = 15;
const GAP_THRESHOLD_SECONDS = 1.0;
const ASR_KV_TTL_SECONDS = 86400;

const EXT_TO_MIME: Record<string, string> = {
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
};

const encoder = new TextEncoder();

export function transcriptionConfigForAttempt(attempt: number): Record<string, unknown> {
  if (attempt <= 1) return { language_codes: ['zh-CN'], mode: { type: 'verbatim', timestamp_granularities: ['word'] } };
  if (attempt === 2) return { language_codes: ['zh-CN'], mode: { type: 'verbatim' } };
  return { language_codes: ['zh-CN'], mode: 'smart' };
}

export function asrKvKey(id: string): string {
  return `asr:${id}`;
}

export function asrHashKvKey(hash: string): string {
  return `asr-hash:${hash}`;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 自动切片：15 分钟密集段整段提交会被 Gemini 以 interaction failed 拒绝，
// 默认切 3x300 秒逐段提交，子段失败再细切，用户无需手动重试。
export interface AsrSlice {
  start: number;
  end: number;
}

export const ASR_SLICE_SECONDS = 300;
// 2026-12-16 实测：75 秒最小片仍有 interaction failed（密集段/多段同时重试突发），
// 故细切下限降到 38 秒，配合 [id].ts 最小片多次重试自动恢复，不靠用户手动重试。
export const ASR_MIN_SLICE_SECONDS = 38;
export const ASR_ASSUMED_DURATION_SECONDS = 900;

export function initialSlicePlan(
  durationSeconds = ASR_ASSUMED_DURATION_SECONDS,
  sliceSeconds = ASR_SLICE_SECONDS,
): AsrSlice[] {
  const slices: AsrSlice[] = [];
  for (let start = 0; start < durationSeconds; start += sliceSeconds) {
    slices.push({ start, end: Math.min(durationSeconds, start + sliceSeconds) });
  }
  return slices.length > 0 ? slices : [{ start: 0, end: sliceSeconds }];
}

// 短段（如 10 秒尾段）若按 900 秒假设切片，end_offset 超出实际时长会被
// Gemini 拒绝而 failed。故先从容器头解析实际时长，解析不了才回退 900 秒。
export function probeAudioDurationSeconds(
  bytes: Uint8Array,
  mimeType?: string,
): number | null {
  try {
    const mime = (mimeType ?? '').toLowerCase();
    let duration: number | null = null;
    if (mime.includes('wav') || isRiffWave(bytes)) {
      duration = probeWavDurationSeconds(bytes);
    }
    if (duration === null && (mime.includes('mp4') || mime.includes('m4a') || !mime)) {
      duration = probeMp4DurationSeconds(bytes);
    }
    if (duration === null && !mime) {
      duration = probeWavDurationSeconds(bytes);
    }
    if (duration === null || !Number.isFinite(duration) || duration <= 0 || duration > 86400) {
      return null;
    }
    return duration;
  } catch {
    return null;
  }
}

function isRiffWave(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, 4) === 'RIFF' &&
    asciiAt(bytes, 8, 4) === 'WAVE'
  );
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(bytes[offset + i] ?? 0);
  return s;
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000 +
      ((bytes[offset + 1] ?? 0) << 16) +
      ((bytes[offset + 2] ?? 0) << 8) +
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function u32le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

// WAV: fmt chunk 的 byteRate + data chunk 大小 => 时长 = dataSize / byteRate
function probeWavDurationSeconds(bytes: Uint8Array): number | null {
  if (!isRiffWave(bytes)) return null;
  let byteRate = 0;
  let dataSize: number | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = asciiAt(bytes, offset, 4);
    const chunkSize = u32le(bytes, offset + 4);
    const body = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && body + 16 <= bytes.length) {
      byteRate = u32le(bytes, body + 8);
    } else if (chunkId === 'data') {
      // 流式录音可能写 0xFFFFFFFF 占位，此时以文件剩余字节为准
      dataSize =
        chunkSize === 0xffffffff ? bytes.length - body : Math.min(chunkSize, bytes.length - body);
      break;
    }
    if (chunkSize === 0xffffffff) break;
    offset = body + chunkSize + (chunkSize % 2);
  }
  if (!byteRate || dataSize === null || dataSize <= 0) return null;
  return dataSize / byteRate;
}

// MP4/M4A: moov/mvhd（或 trak/mdia/mdhd）的 timescale + duration
function probeMp4DurationSeconds(bytes: Uint8Array): number | null {
  const mvhd = findBox(bytes, 0, bytes.length, ['moov', 'mvhd']);
  const fromMvhd = mvhd ? durationFromMvhdLike(bytes, mvhd) : null;
  if (fromMvhd !== null) return fromMvhd;
  const mdhd = findBox(bytes, 0, bytes.length, ['moov', 'trak', 'mdia', 'mdhd']);
  return mdhd ? durationFromMvhdLike(bytes, mdhd) : null;
}

interface BoxRange {
  bodyStart: number;
  bodyEnd: number;
}

function findBox(
  bytes: Uint8Array,
  start: number,
  end: number,
  path: string[],
): BoxRange | null {
  let offset = start;
  while (offset + 8 <= end && offset + 8 <= bytes.length) {
    let size = u32be(bytes, offset);
    const type = asciiAt(bytes, offset + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      // 64 位 largesize；录音文件不会超过 2^53，取高低 32 位合成
      if (offset + 16 > bytes.length) return null;
      size = u32be(bytes, offset + 8) * 0x100000000 + u32be(bytes, offset + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset; // box 延伸到父容器末尾
    }
    if (size < headerSize) return null;
    const bodyStart = offset + headerSize;
    const bodyEnd = Math.min(end, offset + size, bytes.length);
    if (type === path[0]) {
      if (path.length === 1) return { bodyStart, bodyEnd };
      const nested = findBox(bytes, bodyStart, bodyEnd, path.slice(1));
      if (nested) return nested;
      // 同名容器可能有多个（如多条 trak），继续找下一个
    }
    offset += size;
  }
  return null;
}

function durationFromMvhdLike(bytes: Uint8Array, box: BoxRange): number | null {
  const { bodyStart, bodyEnd } = box;
  if (bodyStart + 4 > bodyEnd) return null;
  const version = bytes[bodyStart];
  let timescale: number;
  let duration: number;
  if (version === 1) {
    // version/flags(4) creation(8) modification(8) timescale(4) duration(8)
    if (bodyStart + 32 > bodyEnd) return null;
    timescale = u32be(bytes, bodyStart + 20);
    duration = u32be(bytes, bodyStart + 24) * 0x100000000 + u32be(bytes, bodyStart + 28);
  } else if (version === 0) {
    // version/flags(4) creation(4) modification(4) timescale(4) duration(4)
    if (bodyStart + 20 > bodyEnd) return null;
    timescale = u32be(bytes, bodyStart + 12);
    duration = u32be(bytes, bodyStart + 16);
  } else {
    return null;
  }
  if (!timescale || !duration) return null;
  return duration / timescale;
}

export function splitSlice(slice: AsrSlice): AsrSlice[] | null {
  const span = slice.end - slice.start;
  if (span <= ASR_MIN_SLICE_SECONDS) return null;
  const mid = slice.start + Math.floor(span / 2);
  return [
    { start: slice.start, end: mid },
    { start: mid, end: slice.end },
  ];
}

export function sliceInteractionPayload(
  fileUri: string,
  mimeType: string,
  slice: AsrSlice,
): Record<string, unknown> {
  return {
    model: 'gemini-transcribe-1',
    background: true,
    store: true,
    input: [
      {
        type: 'audio',
        uri: fileUri,
        mime_type: mimeType,
        processing: {
          type: 'static',
          start_offset: `${slice.start}s`,
          end_offset: `${slice.end}s`,
        },
      },
    ],
    generation_config: {
      transcription_config: transcriptionConfigForAttempt(2),
    },
  };
}

export function mergeSliceTexts(texts: string[]): string {
  return texts.map((t) => t.trim()).filter(Boolean).join('\n');
}

export function parseInteractionId(json: unknown): string | null {
  if (!json || typeof json !== 'object') return null;
  const obj = json as Record<string, unknown>;
  if (typeof obj.id === 'string' && obj.id.trim()) {
    return obj.id.trim();
  }
  if (typeof obj.name === 'string' && obj.name.trim()) {
    return obj.name.trim();
  }
  return null;
}

export function interactionStatus(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const obj = json as Record<string, unknown>;
  return typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
}

export function mimeFromFilename(name: string): string | null {
  if (!name || typeof name !== 'string') return null;
  const clean = name.split('?')[0]?.split('#')[0]?.trim().toLowerCase() ?? '';
  const dotIdx = clean.lastIndexOf('.');
  if (dotIdx < 0 || dotIdx === clean.length - 1) return null;
  const ext = clean.slice(dotIdx + 1);
  return EXT_TO_MIME[ext] ?? null;
}

export function parseOffsetSeconds(s?: string): number {
  if (typeof s !== 'string') return 0;
  const trimmed = s.trim();
  if (!trimmed) return 0;
  const match = /^([+-]?\d+(?:\.\d+)?)s?$/i.exec(trimmed);
  if (!match) return 0;
  const num = Number.parseFloat(match[1]);
  return Number.isFinite(num) ? num : 0;
}

export function groupWordsToSegments(words: WordItem[]): AsrSegment[] {
  if (!Array.isArray(words) || words.length === 0) return [];

  const segments: AsrSegment[] = [];
  let currentWords: WordItem[] = [];
  let currentStart = 0;
  let currentEnd = 0;

  const flush = () => {
    if (currentWords.length === 0) return;
    const text = currentWords.map((w) => w.text ?? '').join('');
    segments.push({
      id: segments.length,
      start: currentStart,
      end: Math.max(currentStart, currentEnd),
      text,
    });
    currentWords = [];
  };

  for (const w of words) {
    if (!w || typeof w !== 'object') continue;
    const wStart = parseOffsetSeconds(w.start_offset);
    const wEnd = w.end_offset !== undefined ? parseOffsetSeconds(w.end_offset) : wStart;
    const wText = typeof w.text === 'string' ? w.text : '';

    if (currentWords.length === 0) {
      currentWords.push(w);
      currentStart = wStart;
      currentEnd = Math.max(wStart, wEnd);
    } else {
      const gap = wStart - currentEnd;
      if (gap > GAP_THRESHOLD_SECONDS) {
        flush();
        currentWords.push(w);
        currentStart = wStart;
        currentEnd = Math.max(wStart, wEnd);
      } else {
        currentWords.push(w);
        if (wEnd > currentEnd) {
          currentEnd = wEnd;
        }
      }
    }

    if (/[。！？!?]\s*$/.test(wText)) {
      flush();
    }
  }

  flush();
  return segments;
}

export function openAiErrorResponse(
  message: string,
  status: number,
  type = 'invalid_request_error',
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
      },
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
      },
    },
  );
}

export function redactKey(text: string, apiKey?: string): string {
  if (!apiKey) return text;
  return text.split(apiKey).join('***');
}

export function truncateDetail(raw: string, apiKey?: string): string {
  return redactKey(raw, apiKey).slice(0, 500);
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(digest);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function authenticate(request: Request, env: Env): Promise<Response | null> {
  const secret = env.FANEAR_WEBHOOK_SECRET;
  if (!secret || secret.length < 32) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  const authHeader = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) {
    return openAiErrorResponse('Unauthorized', 401, 'authentication_error');
  }

  const [providedHash, expectedHash] = await Promise.all([
    sha256Bytes(match[1]),
    sha256Bytes(secret),
  ]);
  if (!constantTimeEqual(providedHash, expectedHash)) {
    return openAiErrorResponse('Unauthorized', 401, 'authentication_error');
  }

  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUploadedFile(raw: unknown): UploadedFileInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const target =
    r.file && typeof r.file === 'object' ? (r.file as Record<string, unknown>) : r;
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
    return openAiErrorResponse('Method not allowed', 405, 'invalid_request_error');
  }

  const authErr = await authenticate(request, env);
  if (authErr) {
    return authErr;
  }

  let formData: any;
  try {
    formData = await request.formData();
  } catch {
    return openAiErrorResponse('Invalid multipart form data', 400, 'invalid_request_error');
  }

  const fileField = formData.get('file');
  if (
    !fileField ||
    typeof fileField !== 'object' ||
    typeof (fileField as Blob).arrayBuffer !== 'function'
  ) {
    return openAiErrorResponse('Missing file field', 400, 'invalid_request_error');
  }

  const fileObj = fileField as Blob & { name?: string; type?: string; size?: number };
  const fileName = typeof fileObj.name === 'string' ? fileObj.name : '';
  const rawType = typeof fileObj.type === 'string' ? fileObj.type.trim() : '';

  let mime: string | null = null;
  if (rawType && isSupportedMime(rawType)) {
    mime = rawType.split(';')[0].trim().toLowerCase();
  } else {
    const inferred = mimeFromFilename(fileName);
    if (inferred && isSupportedMime(inferred)) {
      mime = inferred;
    } else {
      return openAiErrorResponse('Unsupported audio format', 400, 'invalid_request_error');
    }
  }

  const responseFormatRaw = formData.get('response_format');
  const responseFormat =
    typeof responseFormatRaw === 'string' && responseFormatRaw.trim()
      ? responseFormatRaw.trim().toLowerCase()
      : 'json';

  const preferHeader = request.headers.get('Prefer') ?? '';
  const wantsAsync =
    preferHeader.toLowerCase().includes('respond-async') && Boolean(env.DUANOS_KV);

  const audioBuffer = await fileObj.arrayBuffer();
  const byteLength = audioBuffer.byteLength;
  if (byteLength === 0) {
    return openAiErrorResponse('Audio file is empty', 400, 'invalid_request_error');
  }
  if (byteLength > MAX_ASR_BYTES) {
    return openAiErrorResponse('Audio file exceeds 25MB limit', 413, 'invalid_request_error');
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  // 音频哈希去重（上传前查）：App 在失败/空文本时反复重交同一段，
  // 2026-12-18 一天建了 101 个任务打爆免费档与 KV。同一音频已有未终局
  // 或已完成的任务时直接回原 job id，不再上传、不再新建。
  let audioHash: string | undefined;
  if (wantsAsync && env.DUANOS_KV) {
    audioHash = await sha256Hex(audioBuffer);
    try {
      const existingId = await env.DUANOS_KV.get(asrHashKvKey(audioHash));
      if (existingId) {
        const existingRaw = await env.DUANOS_KV.get(asrKvKey(existingId));
        if (existingRaw) {
          const existing = JSON.parse(existingRaw) as Record<string, unknown>;
          const done = typeof existing.completed_text === 'string' && existing.completed_text.trim();
          const fails = typeof existing.fail_count === 'number' ? existing.fail_count : 0;
          const ageMs = Date.now() - Date.parse(String(existing.created_at ?? ''));
          // 已完成或 1 小时内未撞失败上限的任务复用；终局失败/过旧才允许新建
          if (done || (fails <= 12 && ageMs < 3600_000)) {
            return new Response(
              JSON.stringify({ id: existingId, status: done ? 'completed' : 'processing' }),
              { status: 202, headers: { 'Content-Type': 'application/json' } },
            );
          }
        }
      }
    } catch {
      // KV 读失败不阻断转写，继续新建
    }
  }

  try {
    const startRes = await fetch(
      'https://generativelanguage.googleapis.com/upload/v1beta/files',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(byteLength),
          'X-Goog-Upload-Header-Content-Type': mime,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          file: {
            display_name: fileName || 'fanear-asr',
          },
        }),
      },
    );

    if (!startRes.ok) {
      const errText = await startRes.text();
      return openAiErrorResponse(
        `Upstream upload start failed (${startRes.status}): ${truncateDetail(errText, apiKey)}`,
        502,
        'server_error',
      );
    }

    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) {
      return openAiErrorResponse(
        'Upstream upload start missing x-goog-upload-url',
        502,
        'server_error',
      );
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
      return openAiErrorResponse(
        `Upstream file upload failed (${uploadRes.status}): ${truncateDetail(errText, apiKey)}`,
        502,
        'server_error',
      );
    }

    const uploadJson = await uploadRes.json();
    let fileInfo = normalizeUploadedFile(uploadJson);
    if (!fileInfo) {
      return openAiErrorResponse(
        'Upstream upload response missing file metadata',
        502,
        'server_error',
      );
    }

    let pollCount = 0;
    while (fileInfo.state !== 'ACTIVE') {
      if (fileInfo.state === 'FAILED') {
        return openAiErrorResponse(
          `Upstream file entered FAILED state: ${fileInfo.name}`,
          502,
          'server_error',
        );
      }
      if (pollCount >= MAX_POLL_ATTEMPTS) {
        return openAiErrorResponse(
          `Timed out waiting for file ${fileInfo.name} to become ACTIVE`,
          502,
          'server_error',
        );
      }

      await sleep(POLL_INTERVAL_MS);
      pollCount++;

      const pollRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}`,
        {
          method: 'GET',
          headers: {
            'x-goog-api-key': apiKey,
          },
        },
      );

      if (!pollRes.ok) {
        const errText = await pollRes.text();
        return openAiErrorResponse(
          `Upstream file poll failed (${pollRes.status}): ${truncateDetail(errText, apiKey)}`,
          502,
          'server_error',
        );
      }

      const pollJson = await pollRes.json();
      const updated = normalizeUploadedFile(pollJson);
      if (updated) {
        fileInfo = {
          ...fileInfo,
          ...updated,
          mimeType: updated.mimeType || fileInfo.mimeType || mime,
        };
      }
    }

    const effectiveMime = fileInfo.mimeType || mime;
    const probedDuration = probeAudioDurationSeconds(new Uint8Array(audioBuffer), effectiveMime);
    const slicePlan = initialSlicePlan(probedDuration ?? ASR_ASSUMED_DURATION_SECONDS);
    const interactionPayload: Record<string, unknown> = wantsAsync
      ? sliceInteractionPayload(fileInfo.uri, effectiveMime, slicePlan[0])
      : {
          model: 'gemini-transcribe-1',
          input: [
            {
              type: 'audio',
              uri: fileInfo.uri,
              mime_type: effectiveMime,
            },
          ],
          generation_config: {
            transcription_config: transcriptionConfigForAttempt(1),
          },
        };

    const interactionBody = JSON.stringify(interactionPayload);

    // 不在请求内对 429/503 立即重试：配额耗尽时 1/2/4 秒重试只会加剧风暴，
    // 直接把上游状态回给 App，由其退避后重交（哈希去重保证不重复建任务）。
    const interactRes: Response = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: interactionBody,
      },
    );

    if (!interactRes.ok) {
      const statusCode = interactRes.status;
      const errText = await interactRes.text();
      return openAiErrorResponse(
        `Upstream transcription failed (${statusCode}): ${truncateDetail(errText, apiKey)}`,
        502,
        'server_error',
      );
    }

    const interactJson = await interactRes.json();

    if (wantsAsync) {
      const interactionId = parseInteractionId(interactJson);
      if (!interactionId) {
        return openAiErrorResponse(
          'Upstream async interaction response missing id',
          502,
          'server_error',
        );
      }

      const jobId = crypto.randomUUID();
      try {
        await env.DUANOS_KV.put(
          asrKvKey(jobId),
          JSON.stringify({
            interaction_id: interactionId,
            file_uri: fileInfo.uri,
            mime_type: effectiveMime,
            attempts: 1,
            slices: slicePlan,
            duration_seconds: probedDuration ?? undefined,
            slice_index: 0,
            slice_attempts: 1,
            texts: [],
            audio_hash: audioHash,
            created_at: new Date().toISOString(),
          }),
          { expirationTtl: ASR_KV_TTL_SECONDS },
        );
      } catch {
        // KV 写入超限等：回 503 让 App 退避，不要假装已受理
        return openAiErrorResponse('KV write failed, retry later', 503, 'server_error');
      }
      if (audioHash) {
        try {
          await env.DUANOS_KV.put(asrHashKvKey(audioHash), jobId, {
            expirationTtl: ASR_KV_TTL_SECONDS,
          });
        } catch {
          // 去重键写失败不影响本次任务
        }
      }

      return new Response(
        JSON.stringify({
          id: jobId,
          status: 'processing',
        }),
        {
          status: 202,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    const { transcript, words } = parseTranscribeResponse(interactJson);
    if (!transcript.trim()) {
      return openAiErrorResponse('Upstream returned empty transcript', 502, 'server_error');
    }

    if (responseFormat === 'text') {
      return new Response(transcript, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }

    if (responseFormat === 'verbose_json') {
      let segments = groupWordsToSegments(words);
      let duration = 0;
      if (words.length > 0) {
        const lastWord = words[words.length - 1];
        const endVal =
          lastWord.end_offset !== undefined
            ? parseOffsetSeconds(lastWord.end_offset)
            : parseOffsetSeconds(lastWord.start_offset);
        duration = endVal;
      }

      if (words.length === 0) {
        if (transcript.length > 0) {
          segments = [{ id: 0, start: 0, end: duration || 0, text: transcript }];
        } else {
          segments = [];
        }
      }

      return new Response(
        JSON.stringify({
          task: 'transcribe',
          language: 'zh',
          duration,
          text: transcript,
          segments,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    return new Response(
      JSON.stringify({
        text: transcript,
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return openAiErrorResponse(
      `Upstream error: ${truncateDetail(message, apiKey)}`,
      502,
      'server_error',
    );
  }
}
