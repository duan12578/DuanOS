import type { PagesContext } from '../../../../../../_lib/types.ts';
import { parseTranscribeResponse } from '../../../../transcribe.ts';
import {
  asrKvKey,
  sha256Hex,
  authenticate,
  clearBreakerCount,
  isDailyQuotaError,
  isFreshJob,
  isTransientUpstreamStatus,
  noteBreakerShortCircuit,
  readBreakerCached,
  recordTransientHit,
  transientWaitUntil,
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
import { acquire, coordinator, reserve } from '../../../../../../_lib/recordings.ts';
import { budgetKvPut, budgetRetryAfterSeconds, isNewRecordingTask } from '../budget.ts';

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
  awaiting_submit?: boolean;
  quota_hits?: number;
  audio_hash?: string;
  priority?: string;
  created_at?: string;
  updated_at?: string;
  terminal_failed?: boolean;
  owner?: string;
}

// App 只认顶层 status 四值（queued/processing/completed/failed）：任务级终局
// 一律 200 + status failed + error_code 枚举，404 无 status 会让 App 停在
// 「对方拒绝」不自动重交（2026-12-22 截图实证）。鉴权 401/403 例外，
// 不改 200、不带业务 status；跨用户统一 404 防枚举（本服务单密钥，owner
// 字段预留，存在且不匹配时走 404）。
export type AsrErrorCode =
  | 'task_not_found' | 'invalid_task_record' | 'processing_timeout'
  | 'upstream_failed' | 'empty_transcript' | 'missing_slice' | 'missing_file';
const PROCESSING_TIMEOUT_MS = 3 * 3600_000; // 无进展 3h 转终局，App 重交新 task
const NO_STORE = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

const ASR_KV_TTL_SECONDS = 86400;
const MAX_ATTEMPTS = 3;
const MAX_SLICE_ATTEMPTS = 4;
// 单任务失败总上限：防止上游持续拒绝时轮询无限重试烧 KV 写入配额
const MAX_JOB_FAILURES = 12;

function processingResponse(id: string, retryAfterSeconds = 30): Response {
  const retry = Math.max(5, Math.ceil(retryAfterSeconds));
  return new Response(
    JSON.stringify({ id, status: 'processing', retry_after_seconds: retry }),
    { status: 200, headers: { ...NO_STORE, 'Retry-After': String(retry) } },
  );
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
    { status: 200, headers: NO_STORE },
  );
}

function failedResponse(id: string, message: string, errorCode: AsrErrorCode = 'upstream_failed'): Response {
  return new Response(
    JSON.stringify({ id, status: 'failed', error_code: errorCode, error: { message, code: errorCode } }),
    { status: 200, headers: NO_STORE },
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

  // 治 KV 读放大：熔断开且非 fresh（新段 120s 保读）时，在读任务键之前
  // 短路回 200 processing + Retry-After，零 KV 读（熔断状态走 30s 内存缓存）。
  // 未知 id 同样短路：已完成段熔断期拿不到文本，解除后首轮恢复，可接受。
  const breaker = await readBreakerCached(env.DUANOS_KV);
  if (breaker && !isFreshJob(id)) {
    noteBreakerShortCircuit();
    const retryAfter = Math.min(3600, Math.max(60, Math.ceil((breaker.until - Date.now()) / 1000)));
    return processingResponse(id, retryAfter);
  }

  const kvKey = asrKvKey(id);
  const kvRaw = await env.DUANOS_KV.get(kvKey);
  if (!kvRaw) {
    // TTL 过期/从未存在：终局 failed，App 据此重交新 task_id，不再卡 404
    return failedResponse(id, 'Transcription job not found or expired', 'task_not_found');
  }

  let job: AsrJobRecord;
  try {
    const parsed = JSON.parse(kvRaw) as Record<string, unknown>;
    const interactionId =
      typeof parsed.interaction_id === 'string' ? parsed.interaction_id.trim() : '';
    if (!interactionId) {
      return failedResponse(id, 'Transcription job record invalid', 'invalid_task_record');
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
      awaiting_submit: parsed.awaiting_submit === true ? true : undefined,
      quota_hits: typeof parsed.quota_hits === 'number' ? parsed.quota_hits : undefined,
      audio_hash: typeof parsed.audio_hash === 'string' ? parsed.audio_hash : undefined,
      priority: typeof parsed.priority === 'string' ? parsed.priority : undefined,
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : undefined,
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : undefined,
      terminal_failed: parsed.terminal_failed === true ? true : undefined,
      owner: typeof parsed.owner === 'string' ? parsed.owner : undefined,
    };
    // 跨用户统一 404（不带业务 status）防枚举；单密钥服务暂无 owner 写入
    if (job.owner && job.owner !== 'owner') {
      return openAiErrorResponse('Transcription job not found', 404, 'invalid_request_error');
    }
    if (job.terminal_failed) {
      return failedResponse(id, job.last_error ?? 'Transcription failed', 'upstream_failed');
    }
  } catch {
    return failedResponse(id, 'Transcription job record invalid', 'invalid_task_record');
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return openAiErrorResponse('Service not configured', 503, 'server_error');
  }

  // 已完成任务直接返回落盘结果，避免 KV 最终一致下重复推进切片/重复提交
  if (typeof job.completed_text === 'string' && job.completed_text.trim()) {
    const dur = job.slices?.[job.slices.length - 1]?.end ?? job.duration_seconds ?? 0;
    return completedResponse(id, job.completed_text, dur);
  }
  // processing 服务端超时转终局：卡上游 interaction 无进展超 3h（熔断/退避/
  // awaiting_submit 预算排队不算，积压段排队数日是正常路径）
  // 在超时判定前返回 processing）。终局后 App 重交新 task_id，失败任务
  // 不参与哈希幂等复用（transcriptions.ts 去重侧同步排除）。
  const lastProgress = Date.parse(job.updated_at ?? job.created_at ?? '');
  const inBackoff = Boolean(job.next_retry_at && Date.now() < job.next_retry_at);
  if (!breaker && !inBackoff && !job.awaiting_submit && Number.isFinite(lastProgress) && Date.now() - lastProgress > PROCESSING_TIMEOUT_MS) {
    return failedResponse(id, 'Transcription processing timeout', 'processing_timeout');
  }
  // 失败退避期内只回 processing + Retry-After，不查上游不重提不写 KV。
  // 旧 next_retry_at 已过期则忽略不卡任务：直接走推进路径（预算 deny 时
  // 零写回 processing，见下），不因存量字段把任务永久挡住。
  if (job.next_retry_at && Date.now() < job.next_retry_at) {
    return processingResponse(id, budgetRetryAfterSeconds(job.next_retry_at));
  }
  // 全局熔断期轮询纯只读：不查上游、不提交、不写 KV，重置后自动恢复推进
  // （fresh 段走到这里：已读任务键保真实状态，但仍不推进）
  if (breaker) {
    const retryAfter = Math.min(3600, Math.max(60, Math.ceil((breaker.until - Date.now()) / 1000)));
    return processingResponse(id, retryAfter);
  }

  const lease = coordinator(env)
    ? await acquire(env, 'transition:' + await sha256Hex(new TextEncoder().encode(id + ':' + kvRaw).buffer as ArrayBuffer))
    : undefined;
  if (lease === null) return processingResponse(id, 20);
  let changed = false;
  const saveJob = async (next: AsrJobRecord): Promise<void> => {
    changed = true;
    await budgetKvPut(env.DUANOS_KV, kvKey, JSON.stringify({ ...next, updated_at: new Date().toISOString() }), {
      expirationTtl: ASR_KV_TTL_SECONDS,
    });
  };

  // 提交失败必须带回 HTTP 状态：旧版只回 null，429 配额耗尽与 400 参数错误
  // 无法区分，排障时看不到上游到底拒绝了什么。
  const submitInteraction = async (
    payload: Record<string, unknown>,
  ): Promise<{ id: string | null; error?: string; status?: number; detail?: string; budgetReason?: string; budgetRetryAt?: number }> => {
    // 预算网关：新录音优先、积压池 60/天；deny 只排队，不计失败不终局
    const priority = isNewRecordingTask(job) ? 'new' : 'backlog';
    const budget = await reserve(env, priority);
    if (!budget.allowed) {
      return { id: null, error: `budget:${budget.reason}`, budgetReason: budget.reason, budgetRetryAt: budget.retryAt };
    }
    changed = true;
    try {
      const res = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/interactions',
        {
          method: 'POST',
          headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const detail = truncateDetail(await res.text().catch(() => ''), apiKey);
        return { id: null, error: `submit HTTP ${res.status}: ${detail}`, status: res.status, detail };
      }
      const id = parseInteractionId(await res.json());
      if (id) await clearBreakerCount(env.DUANOS_KV);
      return id ? { id } : { id: null, error: 'submit response missing id' };
    } catch (err) {
      return { id: null, error: `submit error: ${err instanceof Error ? err.message : String(err)}` };
    }
  };
  const backoffUntil = (failCount: number): number =>
    Date.now() + Math.min(600_000, 30_000 * 2 ** Math.min(failCount, 5));

  // transient（429/503）提交失败：不计 fail_count、不终局，记录熔断并等额度。
  // 返回应写入的字段；非 transient 返回 null，调用方走原失败计数路径。
  const transientFields = async (
    submitted: { status?: number; detail?: string; error?: string },
  ): Promise<{ quota_hits: number; next_retry_at: number; last_error?: string } | null> => {
    if (!submitted.status || !isTransientUpstreamStatus(submitted.status)) return null;
    const daily = isDailyQuotaError(submitted.status, submitted.detail ?? '');
    await recordTransientHit(env.DUANOS_KV, { daily });
    const hits = (job.quota_hits ?? 0) + 1;
    return { quota_hits: hits, next_retry_at: transientWaitUntil(daily, hits, Date.now(), submitted.detail ?? ''), last_error: submitted.error };
  };

  // 预算 deny（治写放大 A）：不写任务键、不落 next_retry_at，只回
  // 200 processing + Retry-After（固定窗口）。旧版每次 deny saveJob 写
  // next_retry_at，App 高频轮询把 KV 写配额烧满（2026-12-21 实测超限）。
  // 例外：分支已有进度（texts/slices 推进）必须落盘一次防重复拼接，
  // 那次保存不带 next_retry_at，之后轮询走 awaiting 分支 deny 零写。
  const budgetDeny = (
    submitted: { budgetReason?: string; budgetRetryAt?: number },
  ): { retryAfterSeconds: number; last_error: string } | null =>
    submitted.budgetReason
      ? { retryAfterSeconds: budgetRetryAfterSeconds(submitted.budgetRetryAt), last_error: `budget:${submitted.budgetReason}` }
      : null;

  try {
    // awaiting_submit：上一片已完成并落盘、但下一片提交失败。此时绝不能再查
    // 旧 interaction（它已 completed，会把同一片文本重复拼接并推进切片——
    // 2026-12-18 实测 3 条完成文本逐片复制多遍）。只重提当前 slice_index。
    if (job.awaiting_submit && job.file_uri && Array.isArray(job.slices)) {
      const index = job.slice_index ?? 0;
      const current = job.slices[index];
      if (!current) return failedResponse(id, job.last_error ?? 'missing slice', 'missing_slice');
      const submitted = await submitInteraction(
        sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', current),
      );
      if (submitted.id) {
        await saveJob({ ...job, interaction_id: submitted.id, awaiting_submit: undefined, slice_attempts: 1, next_retry_at: undefined });
      } else {
        const bf = budgetDeny(submitted);
        if (bf) {
          // 纯排队 deny 零写：任务状态不变，只回 Retry-After
          return processingResponse(id, bf.retryAfterSeconds);
        }
        const tf = await transientFields(submitted);
        if (tf) {
          await saveJob({ ...job, ...tf });
        } else {
          const failCount = (job.fail_count ?? 0) + 1;
          if (failCount > MAX_JOB_FAILURES) return failedResponse(id, submitted.error ?? 'submit failed');
          await saveJob({ ...job, fail_count: failCount, last_error: submitted.error, next_retry_at: backoffUntil(failCount) });
        }
      }
      return processingResponse(id);
    }

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(job.interaction_id)}`,
      { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
    );
    if (!res.ok) {
      const detail = truncateDetail(await res.text().catch(() => ''), apiKey);
      const lastError = `poll HTTP ${res.status}: ${detail}`;
      const tf = await transientFields({ status: res.status, detail, error: lastError });
      if (tf) {
        await saveJob({ ...job, ...tf });
        return processingResponse(id);
      }
      const failCount = (job.fail_count ?? 0) + 1;
      if (failCount > MAX_JOB_FAILURES) return failedResponse(id, lastError);
      await saveJob({ ...job, fail_count: failCount, last_error: lastError, next_retry_at: backoffUntil(failCount) });
      return processingResponse(id);
    }

    const json = await res.json();
    const status = interactionStatus(json);
    const sliced = Array.isArray(job.slices) && job.slices.length > 0;

    if (status === 'completed') {
      const { transcript, words } = parseTranscribeResponse(json);

      if (!sliced) {
        if (!transcript.trim()) {
          return failedResponse(id, 'empty transcript', 'empty_transcript');
        }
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
          { status: 200, headers: NO_STORE },
        );
      }

      const slices = job.slices as AsrSlice[];
      const index = job.slice_index ?? 0;
      // 空文本不当成功：completed 但 transcript 为空多为上游异常/解析丢失，
      // 旧逻辑直接拼接并判完成（2026-12-18 实测 2 条空文本 completed）。
      // 转入失败路径细切/重试；切到最小仍空才判 failed，绝不回空成功。
      if (!transcript.trim()) {
        const failCount = (job.fail_count ?? 0) + 1;
        const lastError = `empty transcript slice ${index} (${slices[index]?.start}-${slices[index]?.end}s)`;
        const current = slices[index];
        const halves = current ? splitSlice(current) : null;
        const sliceAttempts = job.slice_attempts ?? 1;
        if (!job.file_uri || !current || failCount > MAX_JOB_FAILURES || (!halves && sliceAttempts >= MAX_SLICE_ATTEMPTS)) {
          return failedResponse(id, lastError);
        }
        const nextSlices = halves
          ? [...slices.slice(0, index), ...halves, ...slices.slice(index + 1)]
          : slices;
        const submitted = await submitInteraction(
          sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', nextSlices[index]),
        );
        const bf = submitted.id ? null : budgetDeny(submitted);
        const tf = submitted.id || bf ? null : await transientFields(submitted);
        await saveJob({
          ...job,
          interaction_id: submitted.id ?? job.interaction_id,
          slices: submitted.id ? nextSlices : slices,
          awaiting_submit: submitted.id ? undefined : true,
          slice_index: index,
          slice_attempts: submitted.id ? (halves ? 1 : sliceAttempts + 1) : sliceAttempts,
          fail_count: failCount,
          quota_hits: tf?.quota_hits ?? job.quota_hits,
          last_error: submitted.error ?? lastError,
          next_retry_at: bf ? undefined : tf?.next_retry_at ?? backoffUntil(failCount),
        });
        return processingResponse(id, bf?.retryAfterSeconds);
      }
      const texts = [...(job.texts ?? []), transcript];
      const nextIndex = index + 1;

      if (nextIndex >= slices.length) {
        const duration = slices[slices.length - 1]?.end ?? 0;
        const merged = mergeSliceTexts(texts);
        await saveJob({ ...job, slice_index: nextIndex, texts, completed_text: merged });
        return completedResponse(id, merged, duration);
      }

      // 提交下一切片。失败时落盘 awaiting_submit：进度与文本只记一次，
      // 下次轮询只重提下一片，不再查旧 completed interaction 重复拼接。
      const submitted = job.file_uri
        ? await submitInteraction(
            sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', slices[nextIndex]),
          )
        : { id: null, error: 'missing file_uri' };
      const bf = submitted.id ? null : budgetDeny(submitted);
      const tf = submitted.id || bf ? null : await transientFields(submitted);
      const failCount = submitted.id || tf || bf ? job.fail_count : (job.fail_count ?? 0) + 1;
      await saveJob({
        ...job,
        interaction_id: submitted.id ?? job.interaction_id,
        awaiting_submit: submitted.id ? undefined : true,
        slice_index: nextIndex,
        slice_attempts: submitted.id ? 1 : 0,
        texts,
        fail_count: failCount,
        quota_hits: tf?.quota_hits ?? job.quota_hits,
        last_error: submitted.error ?? job.last_error,
        next_retry_at: submitted.id || bf ? undefined : tf?.next_retry_at ?? backoffUntil(failCount ?? 1),
      });
      return processingResponse(id, bf?.retryAfterSeconds);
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
          const submitted = await submitInteraction(
            sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', slices[0]),
          );
          const bf = submitted.id ? null : budgetDeny(submitted);
          const tf = submitted.id || bf ? null : await transientFields(submitted);
          await saveJob({
            ...job,
            interaction_id: submitted.id ?? job.interaction_id,
            awaiting_submit: submitted.id ? undefined : true,
            attempts: bf ? job.attempts : job.attempts + 1,
            slices,
            slice_index: 0,
            slice_attempts: submitted.id ? 1 : 0,
            texts: [],
            quota_hits: tf?.quota_hits ?? job.quota_hits,
            last_error: submitted.error ?? job.last_error,
            next_retry_at: submitted.id || bf ? undefined : tf?.next_retry_at ?? backoffUntil((job.fail_count ?? 0) + 1),
          });
          return processingResponse(id, bf?.retryAfterSeconds);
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
      const submitted = await submitInteraction(
        sliceInteractionPayload(job.file_uri, job.mime_type || 'audio/mp4', target),
      );
      // 提交失败也必须计数并保留原切片，且置 awaiting_submit：下次只重提，
      // 不再查旧 failed interaction 把同一失败重复计数烧 KV。
      const bf = submitted.id ? null : budgetDeny(submitted);
      const tf = submitted.id || bf ? null : await transientFields(submitted);
      await saveJob({
        ...job,
        interaction_id: submitted.id ?? job.interaction_id,
        awaiting_submit: submitted.id ? undefined : true,
        slices: submitted.id ? nextSlices : slices,
        slice_index: index,
        slice_attempts: submitted.id ? (halves ? 1 : sliceAttempts + 1) : bf ? sliceAttempts : sliceAttempts + 1,
        fail_count: failCount,
        quota_hits: tf?.quota_hits ?? job.quota_hits,
        last_error: submitted.error ?? lastError,
        next_retry_at: bf ? undefined : tf?.next_retry_at ?? backoffUntil(failCount),
      });
      return processingResponse(id, bf?.retryAfterSeconds);
    }

    return processingResponse(id);
  } catch {
    return processingResponse(id);
  } finally {
    await lease?.finish(changed);
  }
}
