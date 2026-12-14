// --- 2) functions/api/fanear/asr/v1/audio/transcriptions/[id].ts ---
import type { PagesContext } from '../../../../../../_lib/types.ts';
import { parseTranscribeResponse } from '../../../../transcribe.ts';
import {
  asrKvKey,
  authenticate,
  groupWordsToSegments,
  interactionStatus,
  openAiErrorResponse,
  parseOffsetSeconds,
  truncateDetail,
} from '../transcriptions.ts';

interface AsrJobRecord {
  interaction_id: string;
  created_at?: string;
}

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

  const kvRaw = await env.DUANOS_KV.get(asrKvKey(id));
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
    job = {
      interaction_id: interactionId,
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

    if (status === 'failed' || status === 'cancelled' || status === 'incomplete') {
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
