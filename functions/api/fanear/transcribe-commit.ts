    // --- 【1】functions/api/fanear/transcribe-commit.ts ---
    import type { Env, PagesContext } from '../../_lib/types.ts';
    import {
      callBridge,
      validateBridgeConfig,
      type FanearPayload,
      type FanearAppendResult,
    } from '../../_lib/bridge.ts';
    import { dedupKey } from './transcribe.ts';
    
    export interface MergeSegmentInput {
      index: number;
      transcript: string;
      empty?: boolean;
      words?: unknown[];
      engine?: string;
    }
    
    export interface MergedWordItem {
      text?: string;
      start_offset?: string;
      end_offset?: string;
      speaker?: string;
      segment_index: number;
      global_start_s: number;
      [key: string]: unknown;
    }
    
    export interface MergedSegmentsResult {
      transcript: string;
      words: MergedWordItem[];
    }
    
    export interface CommitRecordingArgs {
      recording_id: string;
      segment_count: number;
      recorded_at: string;
      fallback_segments?: Record<string, string>;
    }
    
    export type CommitRecordingResult =
      | {
          ok: true;
          chars: number;
          row: number;
          action: string;
          deduped: boolean;
        }
      | {
          ok: false;
          error: 'INCOMPLETE';
          missing: number[];
        }
      | {
          ok: false;
          error: 'BRIDGE';
          detail: string;
        };
    
    interface CommittedSegment {
      index: number;
      transcript: string;
      empty: boolean;
      words: unknown[];
      engine: string;
    }
    
    const SEGMENT_DURATION_SECONDS = 480;
    const MAX_RAW_JSON_CHARS = 45_000;
    const MAX_SUMMARY_CHARS = 10_000;
    
    const encoder = new TextEncoder();
    
    function jsonResponse(data: unknown, status = 200): Response {
      return new Response(JSON.stringify(data), {
        status,
        headers: {
          'Content-Type': 'application/json',
        },
      });
    }
    
    async function sha256Bytes(value: string): Promise<Uint8Array> {
      const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
      return new Uint8Array(digest);
    }
    
    async function sha256Hex(value: string): Promise<string> {
      const bytes = await sha256Bytes(value);
      let hex = '';
      for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return hex;
    }
    
    function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
      if (a.length !== b.length) return false;
      let diff = 0;
      for (let i = 0; i < a.length; i++) {
        diff |= a[i] ^ b[i];
      }
      return diff === 0;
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
    
    export function businessDate(iso: string): string {
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) {
        throw new Error(`Invalid ISO timestamp: ${iso}`);
      }
      const dateObj = new Date(ms);
    
      const partsFormatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false,
      });
    
      const parts = partsFormatter.formatToParts(dateObj);
      let year = '';
      let month = '';
      let day = '';
      let hourStr = '';
    
      for (const p of parts) {
        if (p.type === 'year') year = p.value;
        else if (p.type === 'month') month = p.value;
        else if (p.type === 'day') day = p.value;
        else if (p.type === 'hour') hourStr = p.value;
      }
    
      let hour = Number.parseInt(hourStr, 10);
      if (hour === 24) hour = 0;
    
      let y = Number.parseInt(year, 10);
      let m = Number.parseInt(month, 10);
      let d = Number.parseInt(day, 10);
    
      if (hour < 4) {
        const utcMidnight = new Date(Date.UTC(y, m - 1, d));
        utcMidnight.setUTCDate(utcMidnight.getUTCDate() - 1);
        y = utcMidnight.getUTCFullYear();
        m = utcMidnight.getUTCMonth() + 1;
        d = utcMidnight.getUTCDate();
      }
    
      const yy = String(y).padStart(4, '0');
      const mm = String(m).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      return `${yy}-${mm}-${dd}`;
    }
    
    export function mergeSegments(
      segments: Array<{
        index: number;
        transcript: string;
        empty?: boolean;
        words?: unknown[];
        engine?: string;
      }>,
    ): MergedSegmentsResult {
      const sorted = [...segments].sort((a, b) => a.index - b.index);
      const nonEmptyTranscripts: string[] = [];
      const globalWords: MergedWordItem[] = [];
    
      for (const seg of sorted) {
        const segIndex = typeof seg.index === 'number' && Number.isFinite(seg.index) ? seg.index : 0;
        const segText = typeof seg.transcript === 'string' ? seg.transcript : '';
        if (segText.trim().length > 0) {
          nonEmptyTranscripts.push(segText);
        }
    
        const segOffsetBase = segIndex * SEGMENT_DURATION_SECONDS;
        const rawWords = Array.isArray(seg.words) ? seg.words : [];
        for (const w of rawWords) {
          if (!w || typeof w !== 'object') continue;
          const wObj = w as Record<string, unknown>;
          const startOffsetStr =
            typeof wObj.start_offset === 'string' ? wObj.start_offset : undefined;
          const offsetSec = parseOffsetSeconds(startOffsetStr);
          globalWords.push({
            ...wObj,
            segment_index: segIndex,
            global_start_s: segOffsetBase + offsetSec,
          });
        }
      }
    
      return {
        transcript: nonEmptyTranscripts.join('\n'),
        words: globalWords,
      };
    }
    
    export async function commitRecording(
      env: Env,
      args: CommitRecordingArgs,
    ): Promise<CommitRecordingResult> {
      const {
        recording_id: recordingId,
        segment_count: segmentCount,
        recorded_at: recordedAt,
        fallback_segments: fallbackSegments,
      } = args;
      const versionMs = Date.parse(recordedAt);
    
      const missing: number[] = [];
      const segments: CommittedSegment[] = [];
    
      for (let i = 0; i < segmentCount; i++) {
        const kvKey = dedupKey(recordingId, i);
        const raw = await env.DUANOS_KV.get(kvKey);
        let parsed: Record<string, unknown> | null = null;
    
        if (raw) {
          try {
            const tmp = JSON.parse(raw);
            if (tmp && typeof tmp === 'object') {
              parsed = tmp as Record<string, unknown>;
            }
          } catch {
            parsed = null;
          }
        }
    
        const isMissingOrProcessing = !parsed || parsed.processing === true;
        if (isMissingOrProcessing) {
          const fbText =
            fallbackSegments && typeof fallbackSegments[String(i)] === 'string'
              ? fallbackSegments[String(i)]
              : undefined;
          if (fbText !== undefined) {
            segments.push({
              index: i,
              transcript: fbText,
              empty: fbText.trim() === '',
              words: [],
              engine: 'apple-local',
            });
          } else {
            missing.push(i);
          }
          continue;
        }
    
        const segTranscript = typeof parsed!.transcript === 'string' ? parsed!.transcript : '';
        const segWords = Array.isArray(parsed!.words) ? parsed!.words : [];
        const segEmpty =
          typeof parsed!.empty === 'boolean'
            ? parsed!.empty
            : segTranscript === '' && segWords.length === 0;
        const segEngine =
          typeof parsed!.engine === 'string' && parsed!.engine ? parsed!.engine : 'gemini-transcribe-1';
    
        segments.push({
          index: i,
          transcript: segTranscript,
          empty: segEmpty,
          words: segWords,
          engine: segEngine,
        });
      }
    
      if (missing.length > 0) {
        return { ok: false, error: 'INCOMPLETE', missing };
      }
    
      const { transcript: mergedTranscript, words: globalWords } = mergeSegments(segments);
      const date = businessDate(recordedAt);
    
      let rawJson = JSON.stringify({
        source: 'gemini-transcribe-1',
        recording_id: recordingId,
        recorded_at: recordedAt,
        segments,
        words: globalWords,
      });
    
      if (rawJson.length > MAX_RAW_JSON_CHARS) {
        const compactSegments = segments.map((s) => ({
          index: s.index,
          transcript: s.transcript,
          empty: s.empty,
          engine: s.engine,
        }));
        rawJson = JSON.stringify({
          source: 'gemini-transcribe-1',
          recording_id: recordingId,
          recorded_at: recordedAt,
          truncated: true,
          segments: compactSegments,
          words: [],
        });
    
        if (rawJson.length > MAX_RAW_JSON_CHARS) {
          const trimmedSegments = compactSegments.map((s) => ({
            ...s,
            transcript: s.transcript.slice(0, 2000),
          }));
          rawJson = JSON.stringify({
            source: 'gemini-transcribe-1',
            recording_id: recordingId,
            recorded_at: recordedAt,
            truncated: true,
            segments: trimmedSegments,
            words: [],
          });
        }
      }
    
      const [dedupeId, payloadHash] = await Promise.all([
        sha256Hex(`gemini-transcribe-v1|${recordingId}`),
        sha256Hex(rawJson),
      ]);
    
      const payload: FanearPayload = {
        chunkId: recordingId,
        date,
        dedupeId,
        error: '',
        eventType: 'transcript',
        payloadHash,
        rawJson,
        receivedAt: new Date().toISOString(),
        status: 'pending',
        summary: mergedTranscript.slice(0, MAX_SUMMARY_CHARS),
        title: `Gemini转写 ${recordingId}`,
        todosJson: '[]',
        versionMs,
      };
    
      let result: FanearAppendResult;
      try {
        validateBridgeConfig(env);
        result = await callBridge(env, 'fanear.append', payload);
      } catch (err) {
        return {
          ok: false,
          error: 'BRIDGE',
          detail: String(err).slice(0, 500),
        };
      }
    
      return {
        ok: true,
        chars: mergedTranscript.length,
        row: result.row,
        action: result.action,
        deduped: result.action !== 'created',
      };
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
      if (!match) {
        return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
      }
    
      const [providedHash, expectedHash] = await Promise.all([
        sha256Bytes(match[1]),
        sha256Bytes(secret),
      ]);
      if (!constantTimeEqual(providedHash, expectedHash)) {
        return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
      }
    
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonResponse(
          { ok: false, error: 'BAD_REQUEST', detail: 'Invalid JSON body' },
          400,
        );
      }
    
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse(
          { ok: false, error: 'BAD_REQUEST', detail: 'Request body must be an object' },
          400,
        );
      }
    
      const reqObj = body as Record<string, unknown>;
      const recordingId =
        typeof reqObj.recording_id === 'string' ? reqObj.recording_id.trim() : '';
      if (!recordingId || recordingId.length > 128) {
        return jsonResponse(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'recording_id must be a non-empty string with length <= 128',
          },
          400,
        );
      }
    
      const segmentCount = reqObj.segment_count;
      if (
        typeof segmentCount !== 'number' ||
        !Number.isInteger(segmentCount) ||
        segmentCount < 1 ||
        segmentCount > 200
      ) {
        return jsonResponse(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'segment_count must be an integer between 1 and 200',
          },
          400,
        );
      }
    
      const recordedAt = typeof reqObj.recorded_at === 'string' ? reqObj.recorded_at.trim() : '';
      const versionMs = recordedAt ? Date.parse(recordedAt) : Number.NaN;
      if (!recordedAt || !Number.isFinite(versionMs)) {
        return jsonResponse(
          {
            ok: false,
            error: 'BAD_REQUEST',
            detail: 'recorded_at must be a valid date string',
          },
          400,
        );
      }
    
      let fallbackSegments: Record<string, string> | undefined;
      if (reqObj.fallback_segments !== undefined) {
        if (
          !reqObj.fallback_segments ||
          typeof reqObj.fallback_segments !== 'object' ||
          Array.isArray(reqObj.fallback_segments)
        ) {
          return jsonResponse(
            {
              ok: false,
              error: 'BAD_REQUEST',
              detail: 'fallback_segments must be a plain object mapping string keys to string values',
            },
            400,
          );
        }
        const fbEntries = Object.entries(reqObj.fallback_segments as Record<string, unknown>);
        const normalizedFb: Record<string, string> = {};
        for (const [k, v] of fbEntries) {
          if (typeof v !== 'string') {
            return jsonResponse(
              {
                ok: false,
                error: 'BAD_REQUEST',
                detail: `fallback_segments["${k}"] must be a string`,
              },
              400,
            );
          }
          normalizedFb[k] = v;
        }
        fallbackSegments = normalizedFb;
      }
    
      const committed = await commitRecording(env, {
        recording_id: recordingId,
        segment_count: segmentCount,
        recorded_at: recordedAt,
        fallback_segments: fallbackSegments,
      });
    
      if (!committed.ok) {
        if (committed.error === 'INCOMPLETE') {
          return jsonResponse(
            { ok: false, error: 'INCOMPLETE', missing: committed.missing },
            409,
          );
        }
        return jsonResponse(
          { ok: false, error: 'BRIDGE', detail: committed.detail },
          502,
        );
      }
    
      return jsonResponse(
        {
          ok: true,
          recording_id: recordingId,
          segments: segmentCount,
          chars: committed.chars,
          row: committed.row,
          action: committed.action,
          deduped: committed.deduped,
        },
        200,
      );
    }
    