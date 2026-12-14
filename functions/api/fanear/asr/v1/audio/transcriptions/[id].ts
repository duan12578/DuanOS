import type { PagesContext } from '../../../../../../_lib/types.ts';
import { parseTranscribeResponse } from '../../../../transcribe.ts';
import {
  asrKvKey,
  authenticate,
  groupWordsToSegments,
  interactionStatus,
  openAiErrorResponse,
  parseInteractionId,
  parseOffsetSeconds,
  truncateDetail,
} from '../transcriptions.ts';

interface AsrJobRecord {
  interaction_id: string;
  file_uri?: string;
  mime_type?: string;
  attempts: number;
  created_at?: string;
}

const ASR_KV_TTL_SECONDS = 86400;
const MAX_ATTEMPTS = 3;

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;

  if (request.method !== 'GET') {
    return openAiErrorResponse('Method not allowed', 405, 'invalid_request_error');
  }

  const authErr = await authenticate(request, env);
  if (authErr) {
    return authErr;
  }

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
    const attempts =
      typeof rawAttempts === 'number' && Number.isInteger(rawAttempts) && rawAttempts >= 1
        ? rawAttempts
        : 1;
    job = {
      interaction_id: interactionId,
      file_uri: typeof parsed.file_uri === 'string' ? parsed.file_uri : undefined,
      mime_type: typeof parsed.mime_type === 'string' ? parsed.mime_type : undefined,
      attempts,
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : undefined,
    };
  } catch {
    return openAiErrorResponse('Transcription job not found', 404, 'invalid_request_error');
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(job.interaction_id)}`,
      {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
        },
      },
    );

    if (!res.ok) {
      return new Response(
        JSON.stringify({
          id,
          status: 'processing',
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    const json = await res.json();
    const status = interactionStatus(json);

    if (status === 'completed') {
      const { transcript, words } = parseTranscribeResponse(json);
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
        if (transcript.length > 0) {
          segments = [{ id: 0, start: 0, end: duration || 0, text: transcript }];
        } else {
          segments = [];
        }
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
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    if (status === 'incomplete' || status === 'failed') {
      if (job.attempts < MAX_ATTEMPTS && job.file_uri) {
        const nextAttempts = job.attempts + 1;
        // 先递增 attempts 写 KV 再提交新 interaction：
        // 若后续 fetch 抛异常或返回非 2xx，本次尝试仍已被计入，下次轮询不会因 attempts 未变而无限重试同一失败状态，从而防止死循环。
        await env.DUANOS_KV.put(
          kvKey,
          JSON.stringify({
            ...job,
            attempts: nextAttempts,
          }),
          { expirationTtl: ASR_KV_TTL_SECONDS },
        );

        try {
          const retryRes = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/interactions',
            {
              method: 'POST',
              headers: {
                'x-goog-api-key': apiKey,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                model: 'gemini-transcribe-1',
                background: true,
                store: true,
                input: [
                  {
                    type: 'audio',
                    uri: job.file_uri,
                    mime_type: job.mime_type || 'audio/mp4',
                  },
                ],
                generation_config: {
                  transcription_config: {
                    language_codes: ['zh-CN'],
                    mode: {
                      type: 'verbatim',
                      timestamp_granularities: ['word'],
                    },
                  },
                },
              }),
            },
          );

          if (retryRes.ok) {
            const retryJson = await retryRes.json();
            const newInteractionId = parseInteractionId(retryJson);
            if (newInteractionId) {
              await env.DUANOS_KV.put(
                kvKey,
                JSON.stringify({
                  ...job,
                  interaction_id: newInteractionId,
                  attempts: nextAttempts,
                }),
                { expirationTtl: ASR_KV_TTL_SECONDS },
              );
            }
          }
        } catch {
          // Swallow retry submit errors and return processing so client keeps polling
        }

        return new Response(
          JSON.stringify({
            id,
            status: 'processing',
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
            },
          },
        );
      }

      const rawErr =
        json && typeof json === 'object' && 'error' in json
          ? JSON.stringify((json as Record<string, unknown>).error)
          : `interaction ${status}`;

      return new Response(
        JSON.stringify({
          id,
          status: 'failed',
          error: {
            message: truncateDetail(rawErr, apiKey),
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        },
      );
    }

    if (status === 'cancelled') {
      const rawErr =
        json && typeof json === 'object' && 'error' in json
          ? JSON.stringify((json as Record<string, unknown>).error)
          : `interaction ${status}`;

      return new Response(
        JSON.stringify({
          id,
          status: 'failed',
          error: {
            message: truncateDetail(rawErr, apiKey),
          },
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
        id,
        status: 'processing',
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  } catch {
    return new Response(
      JSON.stringify({
        id,
        status: 'processing',
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    );
  }
}
