    // --- 【3】functions/api/fanear/import-fallback.ts ---
    import { json, sameOrigin, sessionFor } from '../../_lib/security.ts';
    import type { Env, PagesContext } from '../../_lib/types.ts';
    import { dedupKey } from './transcribe.ts';
    import { commitRecording } from './transcribe-commit.ts';
    import { importKvKey } from './import.ts';
    
    const IMPORT_KV_TTL_SECONDS = 604_800;
    const SEGMENT_KV_TTL_SECONDS = 86_400;
    const MAX_TRANSCRIPT_CHARS = 200_000;
    
    interface ImportRecord {
      interaction_id: string;
      recorded_at: string;
      file_name: string;
      status: 'processing' | 'done' | 'failed';
      created_at: string;
      chars?: number;
      row?: number;
      action?: string;
      fallback?: boolean;
      error?: string;
    }
    
    async function authenticate(
      context: PagesContext,
    ): Promise<{ ok: true } | { ok: false; response: Response }> {
      if (!sameOrigin(context.request)) {
        return {
          ok: false,
          response: json({ ok: false, error: 'ORIGIN_REJECTED' }, 403),
        };
      }
      let session: unknown;
      try {
        session = await sessionFor(context.request, context.env);
      } catch {
        return {
          ok: false,
          response: json({ ok: false, error: 'NOT_CONFIGURED' }, 503),
        };
      }
      if (!session) {
        return {
          ok: false,
          response: json({ ok: false, error: 'UNAUTHENTICATED' }, 401),
        };
      }
      return { ok: true };
    }
    
    export async function onRequest(context: PagesContext): Promise<Response> {
      const auth = await authenticate(context);
      if (!auth.ok) return auth.response;
    
      const { request, env } = context;
    
      if (request.method !== 'POST') {
        return json({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
      }
    
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json(
          { ok: false, error: 'BAD_REQUEST', detail: 'Invalid JSON body' },
          400,
        );
      }
    
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json(
          { ok: false, error: 'BAD_REQUEST', detail: 'Request body must be an object' },
          400,
        );
      }
    
      const reqObj = body as Record<string, unknown>;
      const importId = typeof reqObj.import_id === 'string' ? reqObj.import_id.trim() : '';
      if (!importId || importId.length > 128) {
        return json(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'import_id must be a non-empty string with length <= 128',
          },
          400,
        );
      }
    
      const transcript = reqObj.transcript;
      if (typeof transcript !== 'string' || transcript.length > MAX_TRANSCRIPT_CHARS) {
        return json(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'transcript must be a string with length <= 200000',
          },
          400,
        );
      }
    
      const raw = await env.DUANOS_KV.get(importKvKey(importId));
      if (!raw) {
        return json({ ok: false, error: 'NOT_FOUND' }, 404);
      }
    
      let rec: ImportRecord;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        rec = {
          interaction_id: typeof parsed.interaction_id === 'string' ? parsed.interaction_id : '',
          recorded_at: typeof parsed.recorded_at === 'string' ? parsed.recorded_at : '',
          file_name: typeof parsed.file_name === 'string' ? parsed.file_name : '',
          status:
            parsed.status === 'done' || parsed.status === 'failed' || parsed.status === 'processing'
              ? parsed.status
              : 'processing',
          created_at: typeof parsed.created_at === 'string' ? parsed.created_at : '',
          chars: typeof parsed.chars === 'number' ? parsed.chars : undefined,
          row: typeof parsed.row === 'number' ? parsed.row : undefined,
          action: typeof parsed.action === 'string' ? parsed.action : undefined,
          fallback: parsed.fallback === true,
          error: typeof parsed.error === 'string' ? parsed.error : undefined,
        };
      } catch {
        return json({ ok: false, error: 'NOT_FOUND' }, 404);
      }
    
      if (rec.status === 'done') {
        return json({ ok: true, deduped: true, row: rec.row }, 200);
      }
    
      const payload = {
        ok: true,
        engine: 'apple-local',
        recording_id: importId,
        segment_index: 0,
        transcript,
        empty: transcript.trim() === '',
        words: [],
        deduped: false,
      };
    
      await env.DUANOS_KV.put(dedupKey(importId, 0), JSON.stringify(payload), {
        expirationTtl: SEGMENT_KV_TTL_SECONDS,
      });
    
      const committed = await commitRecording(env, {
        recording_id: importId,
        segment_count: 1,
        recorded_at: rec.recorded_at,
      });
    
      if (!committed.ok) {
        const detail =
          committed.error === 'BRIDGE'
            ? committed.detail
            : `INCOMPLETE: missing ${committed.missing.join(',')}`;
        return json({ ok: false, error: 'BRIDGE', detail }, 502);
      }
    
      const updated: ImportRecord = {
        ...rec,
        status: 'done',
        fallback: true,
        chars: committed.chars,
        row: committed.row,
        action: committed.action,
      };
    
      await env.DUANOS_KV.put(importKvKey(importId), JSON.stringify(updated), {
        expirationTtl: IMPORT_KV_TTL_SECONDS,
      });
    
      return json(
        {
          ok: true,
          row: committed.row,
          chars: committed.chars,
          deduped: committed.action !== 'created',
        },
        200,
      );
    }
    