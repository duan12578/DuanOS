    // --- 【2】functions/api/fanear/import.ts ---
    import { coordinator, reserve, rpc } from '../../_lib/recordings.ts';
    import { json, sameOriginRead, sessionFor } from '../../_lib/security.ts';
    import type { Env, PagesContext } from '../../_lib/types.ts';
    import { dedupKey, isSupportedMime, parseTranscribeResponse } from './transcribe.ts';
    import { commitRecording } from './transcribe-commit.ts';
    
    const MAX_AUDIO_BYTES = 90 * 1024 * 1024;
    const IMPORT_KV_TTL_SECONDS = 604_800;
    const SEGMENT_KV_TTL_SECONDS = 86_400;
    const POLL_INTERVAL_MS = 2_000;
    const MAX_POLL_ATTEMPTS = 30;
    const RATE_LIMIT_BACKOFFS_MS = [1000, 2000, 4000];
    
    export function importKvKey(id: string): string {
      return `import:${id}`;
    }
    
    export function makeImportId(nowMs: number, rand: number): string {
      return `imp-${nowMs}-${rand.toString(36).slice(2, 8)}`;
    }
    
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
    
    interface UploadedFileInfo {
      uri: string;
      name: string;
      mimeType: string;
      state: string;
    }
    
    function sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
    
    function redactKey(text: string, apiKey?: string): string {
      if (!apiKey) return text;
      return text.split(apiKey).join('***');
    }
    
    function truncateDetail(raw: string, apiKey?: string): string {
      return redactKey(raw, apiKey).slice(0, 500);
    }
    
    function normalizeUploadedFile(raw: unknown): UploadedFileInfo | null {
      if (!raw || typeof raw !== 'object') return null;
      const r = raw as Record<string, unknown>;
      const target =
        r.file && typeof r.file === 'object' ? (r.file as Record<string, unknown>) : r;
      const uri = typeof target.uri === 'string' ? target.uri : '';
      const name = typeof target.name === 'string' ? target.name : '';
      const mimeType = typeof target.mimeType === 'string' ? target.mimeType : '';
      const state = typeof target.state === 'string' ? target.state : '';
      if (!uri || !name) return null;
      return { uri, name, mimeType, state };
    }
    
    async function authenticate(
      context: PagesContext,
    ): Promise<{ ok: true } | { ok: false; response: Response }> {
      if (!sameOriginRead(context.request)) {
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
    
    async function handlePost(context: PagesContext): Promise<Response> {
      const { request, env } = context;
    
      const recordedAt = request.headers.get('x-recorded-at')?.trim() ?? '';
      if (!recordedAt || !Number.isFinite(Date.parse(recordedAt))) {
        return json(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'Invalid or missing x-recorded-at header',
          },
          400,
        );
      }
    
      const rawFileName = request.headers.get('x-file-name')?.trim() ?? '';
      const fileName = rawFileName.slice(0, 200);
    
      const contentTypeHeader = request.headers.get('Content-Type');
      if (!isSupportedMime(contentTypeHeader)) {
        return json(
          {
            ok: false,
            error: 'UNSUPPORTED_MEDIA_TYPE',
            detail: 'Unsupported Content-Type',
          },
          415,
        );
      }
      const mime = contentTypeHeader!.split(';')[0].trim().toLowerCase();
    
      const audioBuffer = await request.arrayBuffer();
      const byteLength = audioBuffer.byteLength;
      if (byteLength === 0) {
        return json(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'Empty audio body',
          },
          400,
        );
      }
      if (byteLength > MAX_AUDIO_BYTES) {
        return json({ ok: false, error: 'TOO_LARGE' }, 413);
      }
    
      const apiKey = env.GEMINI_API_KEY;
      if (!apiKey || apiKey.length < 10) {
        return json({ ok: false, error: 'NOT_CONFIGURED' }, 503);
      }
    
      const importId = makeImportId(Date.now(), Math.random());
    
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
                display_name: importId,
              },
            }),
          },
        );
    
        if (!startRes.ok) {
          const errText = await startRes.text();
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: truncateDetail(errText, apiKey),
            },
            502,
          );
        }
    
        const uploadUrl = startRes.headers.get('x-goog-upload-url');
        if (!uploadUrl) {
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: 'Missing x-goog-upload-url header in resumable upload start response',
            },
            502,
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
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: truncateDetail(errText, apiKey),
            },
            502,
          );
        }
    
        let uploadJson: unknown;
        try {
          uploadJson = await uploadRes.json();
        } catch {
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: 'Invalid JSON in file upload response',
            },
            502,
          );
        }
    
        let fileInfo = normalizeUploadedFile(uploadJson);
        if (!fileInfo) {
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: 'Missing file metadata in upload response',
            },
            502,
          );
        }
    
        let pollCount = 0;
        while (fileInfo.state !== 'ACTIVE') {
          if (fileInfo.state === 'FAILED') {
            return json(
              {
                ok: false,
                error: 'UPSTREAM',
                detail: `Uploaded file entered FAILED state: ${fileInfo.name}`,
              },
              502,
            );
          }
          if (pollCount >= MAX_POLL_ATTEMPTS) {
            return json(
              {
                ok: false,
                error: 'UPSTREAM',
                detail: `Timed out waiting for file ${fileInfo.name} to become ACTIVE (last state: ${fileInfo.state})`,
              },
              502,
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
            return json(
              {
                ok: false,
                error: 'UPSTREAM',
                detail: truncateDetail(errText, apiKey),
              },
              502,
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
        const interactionBody = JSON.stringify({
          model: 'gemini-transcribe-1',
          background: true,
          store: true,
          input: [
            {
              type: 'audio',
              uri: fileInfo.uri,
              mime_type: effectiveMime,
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
        });
    
        let interactRes: Response | null = null;
        for (let attempt = 0; attempt <= RATE_LIMIT_BACKOFFS_MS.length; attempt++) {
          if (coordinator(env) && !(await reserve(env, 'new')).allowed) {
            return json({ ok: false, error: 'BUDGET_WAIT' }, 429);
          }
          interactRes = await fetch(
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
    
          const shouldRetry = interactRes.status === 429 || interactRes.status === 503;
          if (!shouldRetry) break;
          if (attempt < RATE_LIMIT_BACKOFFS_MS.length) {
            await sleep(RATE_LIMIT_BACKOFFS_MS[attempt]);
          }
        }
    
        if (!interactRes) {
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: 'No response received from interactions endpoint',
            },
            502,
          );
        }
    
        if (!interactRes.ok) {
          const errText = await interactRes.text();
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: truncateDetail(errText, apiKey),
            },
            502,
          );
        }
    
        let interactJson: unknown;
        try {
          interactJson = await interactRes.json();
        } catch {
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: 'Invalid JSON in interactions response',
            },
            502,
          );
        }
    
        const interactObj =
          interactJson && typeof interactJson === 'object'
            ? (interactJson as Record<string, unknown>)
            : {};
        const interactionId = typeof interactObj.id === 'string' ? interactObj.id : '';
        if (!interactionId) {
          return json(
            {
              ok: false,
              error: 'UPSTREAM',
              detail: 'Missing interaction id in response',
            },
            502,
          );
        }
    
        const record: ImportRecord = {
          interaction_id: interactionId,
          recorded_at: recordedAt,
          file_name: fileName,
          status: 'processing',
          created_at: new Date().toISOString(),
        };
    
        await env.DUANOS_KV.put(importKvKey(importId), JSON.stringify(record), {
          expirationTtl: IMPORT_KV_TTL_SECONDS,
        });
    
        const ns = coordinator(env);
        if (ns) {
          try {
            await rpc(ns, 'import:' + importId, 'schedule', { id: importId });
          } catch {
            // The POST already succeeded. Return its ID so GET can repair scheduling.
            return json({ ok: true, import_id: importId, status: 'processing', background: false }, 200);
          }
        }
        return json({ ok: true, import_id: importId, status: 'processing' }, 200);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return json(
          {
            ok: false,
            error: 'UPSTREAM',
            detail: truncateDetail(message, apiKey),
          },
          502,
        );
      }
    }
    
    async function handleGet(context: PagesContext): Promise<Response> {
      const { request, env } = context;
      const url = new URL(request.url);
      const importId = url.searchParams.get('id')?.trim() ?? '';
    
      if (!importId) {
        return json(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'Missing id query parameter',
          },
          400,
        );
      }
    
      return advanceImport(env, importId, true);
    }

    export async function advanceImport(env: Env, importId: string, fromBrowser = false): Promise<Response> {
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
        return json(
          {
            ok: true,
            status: 'done',
            chars: rec.chars,
            row: rec.row,
            action: rec.action,
            fallback: !!rec.fallback,
          },
          200,
        );
      }
    
      if (rec.status === 'failed') {
        return json(
          {
            ok: true,
            status: 'failed',
            error: rec.error,
          },
          200,
        );
      }
    
      const ns = coordinator(env);
      if (fromBrowser && ns) {
        const stage = await rpc<string>(ns, 'import:' + importId, 'schedule', { id: importId });
        if (stage === 'timeout') return json({ ok: false, error: 'BACKGROUND_TIMEOUT' }, 504);
        return json({ ok: true, status: 'processing' }, 200);
      }
      const apiKey = env.GEMINI_API_KEY;
      if (!apiKey || apiKey.length < 10) {
        return json({ ok: false, error: 'NOT_CONFIGURED' }, 503);
      }

      let pollRes: Response;
      try {
        pollRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/interactions/${rec.interaction_id}`,
          {
            method: 'GET',
            headers: {
              'x-goog-api-key': apiKey,
            },
          },
        );
      } catch {
        return json({ ok: true, status: 'processing' }, 200);
      }
    
      if (!pollRes.ok) {
        return json({ ok: true, status: 'processing' }, 200);
      }
    
      let pollJson: unknown;
      try {
        pollJson = await pollRes.json();
      } catch {
        return json({ ok: true, status: 'processing' }, 200);
      }
    
      const pollObj =
        pollJson && typeof pollJson === 'object' ? (pollJson as Record<string, unknown>) : {};
      const status = typeof pollObj.status === 'string' ? pollObj.status : '';
    
      if (status === 'completed') {
        const { transcript, words } = parseTranscribeResponse(pollJson);
        const empty = transcript === '' && words.length === 0;
    
        const payload = {
          ok: true,
          engine: 'gemini-transcribe-1',
          recording_id: importId,
          segment_index: 0,
          transcript,
          empty,
          words,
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
            status: 'done',
            chars: committed.chars,
            row: committed.row,
            action: committed.action,
            fallback: !!rec.fallback,
          },
          200,
        );
      }
    
      if (status === 'failed' || status === 'cancelled' || status === 'incomplete') {
        const errorMsg = `interaction ${status}`;
        const updated: ImportRecord = {
          ...rec,
          status: 'failed',
          error: errorMsg,
        };
    
        await env.DUANOS_KV.put(importKvKey(importId), JSON.stringify(updated), {
          expirationTtl: IMPORT_KV_TTL_SECONDS,
        });
    
        return json(
          {
            ok: true,
            status: 'failed',
            error: errorMsg,
          },
          200,
        );
      }
    
      return json({ ok: true, status: 'processing' }, 200);
    }
    
    export async function onRequest(context: PagesContext): Promise<Response> {
      const auth = await authenticate(context);
      if (!auth.ok) return auth.response;
    
      if (context.request.method === 'POST') {
        return handlePost(context);
      }
      if (context.request.method === 'GET') {
        return handleGet(context);
      }
      return json({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
    }
    