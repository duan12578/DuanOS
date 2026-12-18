import type { PagesContext } from '../../../../../../_lib/types.ts';
import { parseTranscribeResponse } from '../../../../transcribe.ts';
import {
  asrKvKey,
  authenticate,
  groupWordsToSegments,
  initialSlicePlan,
  interactionStatus,
  mergeSliceTexts,
  openAiErrorResponse,
  parseInteractionId,
  parseOffsetSeconds,
  sliceInteractionPayload,
  splitSlice,
  truncateDetail,
  type AsrSlice,
} from '../transcriptions.ts';

interface AsrJobRecord {
  interaction_id: string;
  file_uri?: string;
  mime_type?: string;
  attempts: number;
  slices?: AsrSlice[];
  duration_seconds?: number;
  slice_index?: number;
  slice_attempts?: number;
  fail_count?: number;
  last_error?: string;
  next_retry_at?: number;
  completed_text?: string;
  texts?: string[];
  created_at?: string;
}

const ASR_KV_TTL_SECONDS = 86400;
const MAX_ATTEMPTS = 3;
const MAX_SLICE_ATTEMPTS = 4;
// 单任务失败总上限：防止上游持续拒绝时轮询无限重试烧 KV 写入配额
const MAX_JOB_FAILURES = 30;

function processingResponse(id: string): Response {
  return new Response(JSON.stringify({ id, status: 'processing' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function completedResponse(id: string, text: string, duration: number): Response {
  return new Response(
    JSON.stringify({
      id,
      status: 'completed',
      task: 'transcribe',
      language: 'zh',
      duration,
      text,
      segments: text ? [{ id: 0, start: 0, end: duration, text }] : [],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function failedResponse(id: string, message: string): Response {
  return new Response(
    JSON.stringify({ id, status: 'failed', error: { message } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;

  if (request.method !== 'GET') {
    return openAiErrorResponse('Method not allowed', 405, 'invalid_request_error');
  }

  const authErr = await authenticate(request, env);
  if (authErr) return authErr;

  const ctxWithParams = context as PagesContext & {
    params?: Record<string, string | undefined>;
  };
  const rawId = ctxWithParams.params?.id;
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) {
    return openAiErrorResponse('Missing transcription job id', 400, 'invalid_request_error');
  }
  if (!env.DUANOS_KV) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  const kvKey = asrKvKey(id);
  const kvRaw = await env.DUANOS_KV.get(kvKey);
  if (!kvRaw) {
    return openAiErrorResponse('Transcription job not found', 404, 'invalid_request_error');
  }

  let job: AsrJobRecord;
  try {
    const parsed = JSON.parse(kvRaw) as Record<string, unknown>;
    const interactionId =
      typeof parsed.interaction_id === 'string' ? parsed.interaction_id.trim() : '';
    if (!interactionId) {
      return openAiErrorResponse('Transcription job not found', 404, 'invalid_request_error');
    }
    const rawAttempts = parsed.attempts;
    job = {
      interaction_id: interactionId,
      file_uri: typeof parsed.file_uri === 'string' ? parsed.file_uri : undefined,
      mime_type: typeof parsed.mime_type === 'string' ? parsed.mime_type : undefined,
      attempts:
        typeof rawAttempts === 'number' && Number.isInteger(rawAttempts) && rawAttempts >= 1
          ? rawAttempts
          : 1,
      slices: Array.isArray(parsed.slices) ? (parsed.slices as AsrSlice[]) : undefined,
      duration_seconds:
        typeof parsed.duration_seconds === 'number' && parsed.duration_seconds > 0
          ? parsed.duration_seconds
          : undefined,
      slice_index: typeof parsed.slice_index === 'number' ? parsed.slice_index : undefined,
      slice_attempts:
        typeof parsed.slice_attempts === 'number' ? parsed.slice_attempts : undefined,
      fail_count: typeof parsed.fail_count === 'number' ? parsed.fail_count : undefined,
      last_error: typeof parsed.last_error === 'string' ? parsed.last_error : undefined,
      next_retry_at: typeof parsed.next_retry_at === 'number' ? parsed.next_retry_at : undefined,
      completed_text: typeof parsed.completed_text === 'string' ? parsed.completed_text : undefined,
      texts: Array.isArray(parsed.texts) ? (parsed.texts as string[]) : undefined,
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : undefined,
    };
  } catch {
    return openAiErrorResponse('Transcription job not found', 404, 'invalid_request_error');
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  // 已完成任务直接返回落盘结果，避免 KV 最终一致下重复推进切片/重复提交
  if (typeof job.completed_text === 'string') {
    const dur = job.slices?.[job.slices.length - 1]?.end ?? job.duration_seconds ?? 0;
    return completedResponse(id, job.completed_text, dur);
  }
  // 失败退避期内只回 processing，不查上游不重提不写 KV，防重试风暴
  if (job.next_retry_at && Date.now() < job.next_retry_at) {
    return processingResponse(id);
  }

  const saveJob = async (next: AsrJobRecord): Promise<void> => {
    await env.DUANOS_KV.put(kvKey, JSON.stringify(next), {
      expirationTtl: ASR_KV_TTL_SECONDS,
    });
  };

  const submitInteraction = async (
    payload: Record<string, unknown>,
  ): Promise<string | null> => {
    try {
      const res = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/interactions',
        {
          method: 'POST',
          headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) return null;
      return parseInteractionId(await res.json());
    } catch {
      return null;
    }
  };

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(job.interaction_id)}`,
      { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
    );
    if (!res.ok) return processingResponse(id);

    const json = await res.json();
    const status = interactionStatus(json);
    const sliced = Array.isArray(job.slices) && job.slices.length > 0;

    if (status === 'completed') {
      const { transcript, words } = parseTranscribeResponse(json);

      if (!sliced) {
        // 旧版整段任务兼容
        let segments = groupWordsToSegments(words);
        let duration = 0;
        if (words.length > 0) {
          const lastWord = words[words.length - 1];
          duration =
            lastWord.end_offset !== undefined
              ? parseOffsetSeconds(lastWord.end_offset)
              : parseOffsetSeconds(lastWord.start_offset);
        }
        if (words.length === 0) {
          segments = transcript
            ? [{ id: 0, start: 0, end: duration || 0, text: transcript }]
            : [];
        }
        return new Response(
          JSON.stringify({
            id,
            status: 'completed',
            task: 'transcribe',
            language: 'zh',
            duration,
            text: transcript,
            segments,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const slices = job.slices as AsrSlice[];
      const index = job.slice_index ?? 0;
      const texts = [...(job.texts ?? []), transcript];
      const nextIndex = index + 1;

      if (nextIndex >= slices.length) {
        const duration = slices[slices.length - 1]?.end ?? 0;
        const merged = mergeSliceTexts(texts);
        await saveJob({ ...job, slice_index: nextIndex, texts, completed_text: merged });
        return completedResponse(id, merged, duration);
      }

      // 提交下一切片；提交失败也先落盘进度，下次轮询凭 slice_attempts 重提
      const nextInteractionId = job.file_uri
        ? await submitInteraction(
            sliceInteractionPayload(
              job.file_uri,
              job.mime_type || 'audio/mp4',
              slices[nextIndex],
            ),
          )
        : null;
      await saveJob({
        ...job,
        interaction_id: nextInteractionId ?? job.interaction_id,
        slice_index: nextIndex,
        slice_attempts: nextInteractionId ? 1 : 0,
        texts,
      });
      return processingResponse(id);
    }

    if (status === 'incomplete' || status === 'failed' || status === 'cancelled') {
      const rawErr =
        json && typeof json === 'object' && 'error' in json
          ? JSON.stringify((json as Record<string, unknown>).error)
          : `interaction ${status}`;

      if (!sliced) {
        // 旧版整段任务：失败后自动转入切片流程，不再整段降级重试
        if (job.file_uri && job.attempts < MAX_ATTEMPTS) {
          const slices = initialSlicePlan(job.duration_seconds);
          const nextInteractionId = await submitInteraction(
            sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', slices[0]),
          );
          await saveJob({
            ...job,
            interaction_id: nextInteractionId ?? job.interaction_id,
            attempts: job.attempts + 1,
            slices,
            slice_index: 0,
            slice_attempts: nextInteractionId ? 1 : 0,
            texts: [],
          });
          return processingResponse(id);
        }
        return failedResponse(id, truncateDetail(rawErr, apiKey));
      }

      const slices = [...(job.slices as AsrSlice[])];
      const index = job.slice_index ?? 0;
      const current = slices[index];
      const sliceAttempts = job.slice_attempts ?? 1;
      const failCount = (job.fail_count ?? 0) + 1;
      const lastError = truncateDetail(rawErr, apiKey);

      if (!job.file_uri || !current || failCount > MAX_JOB_FAILURES) {
        return failedResponse(id, lastError);
      }

      // 先细切（300->150->75->38），切到最小仍失败再同段重试，全部自动完成。
      // 失败摘要只存进任务记录（随 saveJob 一次写入），不再单独写 asr-fail 键：
      // 2026-12-17 失败风暴中 asr-fail 单独键一天写了约 470 次，占满 KV 配额。
      const halves = splitSlice(current);
      if (!halves && sliceAttempts >= MAX_SLICE_ATTEMPTS) {
        return failedResponse(id, lastError);
      }
      const nextSlices = halves
        ? [...slices.slice(0, index), ...halves, ...slices.slice(index + 1)]
        : slices;

      const target = nextSlices[index];
      const nextInteractionId = await submitInteraction(
        sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', target),
      );
      // 提交失败也必须计数并保留原切片：旧逻辑把 slice_attempts 重置为 0，
      // 上游持续拒绝提交时最小片无限重试、每次轮询写 2 次 KV（单任务曾失败 101 次）。
      await saveJob({
        ...job,
        interaction_id: nextInteractionId ?? job.interaction_id,
        slices: nextInteractionId ? nextSlices : slices,
        slice_index: index,
        slice_attempts: nextInteractionId
          ? halves
            ? 1
            : sliceAttempts + 1
          : sliceAttempts + 1,
        fail_count: failCount,
        last_error: lastError,
        next_retry_at: Date.now() + Math.min(300_000, 15_000 * 2 ** Math.min(failCount, 5)),
      });
      return processingResponse(id);
    }

    // slice_attempts=0 表示上次提交下一切片失败，借本次轮询自动重提
    if (sliced && (job.slice_attempts ?? 1) === 0 && job.file_uri) {
      const slices = job.slices as AsrSlice[];
      const index = job.slice_index ?? 0;
      const current = slices[index];
      if (current) {
        const nextInteractionId = await submitInteraction(
          sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', current),
        );
        if (nextInteractionId) {
          await saveJob({ ...job, interaction_id: nextInteractionId, slice_attempts: 1 });
        }
      }
    }

    return processingResponse(id);
  } catch {
    return processingResponse(id);
  }
}
