import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asrHashKvKey, groupWordsToSegments, sha256Hex, initialSlicePlan, mergeSliceTexts, mimeFromFilename, sliceInteractionPayload, splitSlice, transcriptionConfigForAttempt } from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';

test('mimeFromFilename', () => {
  assert.equal(mimeFromFilename('a.m4a'), 'audio/mp4');
  assert.equal(mimeFromFilename('A.MP3'), 'audio/mpeg');
  assert.equal(mimeFromFilename('a.txt'), null);
  assert.equal(mimeFromFilename('noext'), null);
});

test('groupWordsToSegments gap and punctuation', () => {
  const segs = groupWordsToSegments([
    { text: '你好', start_offset: '0s', end_offset: '0.5s' },
    { text: '。', start_offset: '0.5s', end_offset: '0.6s' },
    { text: '第二句', start_offset: '3s', end_offset: '4s' },
    { text: '继续', start_offset: '4.2s', end_offset: '5s' },
  ]);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].text, '你好。');
  assert.equal(segs[1].start, 3);
  assert.equal(segs[1].end, 5);
  assert.equal(groupWordsToSegments([]).length, 0);
});

test('transcriptionConfigForAttempt downgrade tiers', () => {
  assert.deepEqual((transcriptionConfigForAttempt(1) as any).mode, { type: 'verbatim', timestamp_granularities: ['word'] });
  assert.deepEqual((transcriptionConfigForAttempt(2) as any).mode, { type: 'verbatim' });
  assert.equal((transcriptionConfigForAttempt(3) as any).mode, 'smart');
  assert.equal((transcriptionConfigForAttempt(4) as any).mode, 'smart');
});

test('initialSlicePlan defaults to 3x300s', () => {
  assert.deepEqual(initialSlicePlan(), [
    { start: 0, end: 300 },
    { start: 300, end: 600 },
    { start: 600, end: 900 },
  ]);
});

test('splitSlice halves down to min slice', () => {
  assert.deepEqual(splitSlice({ start: 0, end: 300 }), [
    { start: 0, end: 150 },
    { start: 150, end: 300 },
  ]);
  assert.deepEqual(splitSlice({ start: 150, end: 300 }), [
    { start: 150, end: 225 },
    { start: 225, end: 300 },
  ]);
  assert.deepEqual(splitSlice({ start: 0, end: 75 }), [
    { start: 0, end: 37 },
    { start: 37, end: 75 },
  ]);
  assert.equal(splitSlice({ start: 0, end: 38 }), null);
});

test('sliceInteractionPayload uses static offsets verbatim', () => {
  const p = sliceInteractionPayload('https://example/file', 'audio/mp4', { start: 300, end: 600 }) as any;
  assert.equal(p.background, true);
  assert.deepEqual(p.input[0].processing, { type: 'static', start_offset: '300s', end_offset: '600s' });
  assert.deepEqual(p.generation_config.transcription_config.mode, { type: 'verbatim' });
});

test('mergeSliceTexts joins non-empty', () => {
  assert.equal(mergeSliceTexts([' 甲 ', '', '乙']), '甲\n乙');
});

// --- 短段切片修复：按容器实际时长切片 ---
import { probeAudioDurationSeconds } from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';

function box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function mvhdV0(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(20);
  const dv = new DataView(body.buffer);
  dv.setUint32(12, timescale); dv.setUint32(16, duration);
  return box('mvhd', body);
}
function mvhdV1(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(32);
  const dv = new DataView(body.buffer);
  body[0] = 1;
  dv.setUint32(20, timescale); dv.setUint32(28, duration);
  return box('mvhd', body);
}

test('probeAudioDurationSeconds parses m4a mvhd v0 short tail', () => {
  const m4a = concat(box('ftyp', new TextEncoder().encode('M4A ')), box('moov', mvhdV0(1000, 10250)));
  assert.equal(probeAudioDurationSeconds(m4a, 'audio/mp4'), 10.25);
  assert.deepEqual(initialSlicePlan(probeAudioDurationSeconds(m4a, 'audio/mp4') ?? undefined),
    [{ start: 0, end: 10.25 }]);
});

test('probeAudioDurationSeconds parses mvhd v1 and 900s segment', () => {
  const m4a = box('moov', mvhdV1(600, 540000));
  assert.equal(probeAudioDurationSeconds(m4a, 'audio/mp4'), 900);
  assert.equal(initialSlicePlan(900).length, 3);
});

test('probeAudioDurationSeconds parses wav byte rate', () => {
  const fmt = new Uint8Array(16);
  const dv = new DataView(fmt.buffer);
  dv.setUint16(0, 1, true); dv.setUint16(2, 1, true);
  dv.setUint32(4, 16000, true); dv.setUint32(8, 32000, true); // byteRate
  const data = new Uint8Array(32000 * 10);
  const riffBody = concat(new TextEncoder().encode('WAVE'),
    (() => { const c = new Uint8Array(8 + 16); c.set(new TextEncoder().encode('fmt ')); new DataView(c.buffer).setUint32(4, 16, true); c.set(fmt, 8); return c; })(),
    (() => { const c = new Uint8Array(8 + data.length); c.set(new TextEncoder().encode('data')); new DataView(c.buffer).setUint32(4, data.length, true); c.set(data, 8); return c; })());
  const wav = new Uint8Array(8 + riffBody.length);
  wav.set(new TextEncoder().encode('RIFF'));
  new DataView(wav.buffer).setUint32(4, riffBody.length, true);
  wav.set(riffBody, 8);
  assert.equal(probeAudioDurationSeconds(wav, 'audio/wav'), 10);
});

test('probeAudioDurationSeconds returns null on garbage (fallback 900)', () => {
  assert.equal(probeAudioDurationSeconds(new Uint8Array([1, 2, 3]), 'audio/mp4'), null);
  assert.equal(probeAudioDurationSeconds(new Uint8Array(64), 'audio/wav'), null);
  assert.equal(initialSlicePlan(undefined).length, 3);
});

test('asrHashKvKey namespaces dedupe key', () => {
  assert.equal(asrHashKvKey('abc'), 'asr-hash:abc');
});

test('sha256Hex stable for same audio bytes', async () => {
  const a = await sha256Hex(new TextEncoder().encode('same-audio').buffer as ArrayBuffer);
  const b = await sha256Hex(new TextEncoder().encode('same-audio').buffer as ArrayBuffer);
  const c = await sha256Hex(new TextEncoder().encode('other-audio').buffer as ArrayBuffer);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/);
});

// --- P0 止血：429/503 不计失败 + 全局熔断 ---
import {
  isDailyQuotaError, isFreshJob, isTransientUpstreamStatus, nextQuotaResetAt, parseRetryInMs,
  readBreaker, readBreakerCached, recordTransientHit, registerFreshJob, transientWaitUntil,
  ASR_BREAKER_KV_KEY, _resetAsrPollCacheForTest,
} from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';
import { onRequest as pollJob } from '../functions/api/fanear/asr/v1/audio/transcriptions/[id].ts';
import { _resetBudgetMemForTest } from '../functions/api/fanear/asr/v1/audio/budget.ts';

class MockKv {
  store = new Map<string, string>();
  puts = 0;
  async get(k: string) { return this.store.get(k) ?? null; }
  async put(k: string, v: string) { this.puts++; this.store.set(k, v); }
  async delete(k: string) { this.store.delete(k); }
}

test('nextQuotaResetAt is Pacific midnight (winter 16:00 Beijing, summer 15:00)', () => {
  assert.equal(new Date(nextQuotaResetAt(Date.parse('2026-12-20T05:00:00Z'))).toISOString(), '2026-12-20T08:00:00.000Z');
  assert.equal(new Date(nextQuotaResetAt(Date.parse('2026-07-01T05:00:00Z'))).toISOString(), '2026-07-01T07:00:00.000Z');
  // 刚过重置点则等次日
  assert.equal(new Date(nextQuotaResetAt(Date.parse('2026-12-20T08:00:01Z'))).toISOString(), '2026-12-21T08:00:00.000Z');
});

test('quota error classification', () => {
  assert.equal(isTransientUpstreamStatus(429), true);
  assert.equal(isTransientUpstreamStatus(503), true);
  assert.equal(isTransientUpstreamStatus(400), false);
  assert.equal(isDailyQuotaError(429, 'Rate limit exceeded for model gemini-transcribe-1 (limit: 300 requests per day on Free Tier)'), true);
  assert.equal(isDailyQuotaError(429, 'too many requests per minute'), false);
  assert.equal(isDailyQuotaError(503, 'daily quota'), false);
  // P0.1：每分钟限流（RPM/TPM）文本含 rate limit exceeded for model / quota，
  // 不得误判为日限额（2026-12-20 熔断误开到次日的根因）
  assert.equal(isDailyQuotaError(429, 'Rate limit exceeded for model gemini-transcribe-1 (limit: 30 requests per minute on Free Tier), retry in 12s'), false);
  assert.equal(isDailyQuotaError(429, 'Rate limit exceeded for model gemini-transcribe-1 (limit: 100000 tokens per minute on Free Tier)'), false);
  assert.equal(isDailyQuotaError(429, 'Quota exceeded for quota metric'), false);
  assert.equal(isDailyQuotaError(429, 'daily limit reached'), true);
  const now = Date.parse('2026-12-20T05:00:00Z');
  assert.equal(transientWaitUntil(true, 1, now), nextQuotaResetAt(now));
  // 普通类短退避：60 秒起、翻倍、上限 5 分钟，不再 30 分钟起步
  assert.equal(transientWaitUntil(false, 1, now), now + 60_000);
  assert.equal(transientWaitUntil(false, 2, now), now + 120_000);
  assert.equal(transientWaitUntil(false, 9, now), now + 5 * 60_000);
  // 上游 retry in 优先（+5 秒缓冲）
  assert.equal(transientWaitUntil(false, 1, now, 'retry in 90s'), now + 95_000);
  assert.equal(parseRetryInMs('retry in ~2h56m'), (2 * 3600 + 56 * 60) * 1000);
  assert.equal(parseRetryInMs('no hint'), null);
});

test('breaker: daily hit opens until reset, ordinary needs 3 consecutive', async () => {
  const kv = new MockKv();
  const now = Date.parse('2026-12-20T05:00:00Z');
  assert.equal(await recordTransientHit(kv as any, { daily: false, nowMs: now }), 0);
  assert.equal(await recordTransientHit(kv as any, { daily: false, nowMs: now + 1000 }), 0);
  assert.equal(await readBreaker(kv as any, now + 2000), null);
  const until = await recordTransientHit(kv as any, { daily: false, nowMs: now + 2000 });
  assert.equal(until, now + 2000 + 5 * 60_000); // P0.1 普通类短熔断 5 分钟
  assert.ok(await readBreaker(kv as any, now + 3000));
  assert.equal(await readBreaker(kv as any, until + 1), null);

  const kv2 = new MockKv();
  const until2 = await recordTransientHit(kv2 as any, { daily: true, nowMs: now });
  assert.equal(until2, nextQuotaResetAt(now));
  assert.ok(await readBreaker(kv2 as any, until2 - 1));
  assert.equal(await readBreaker(kv2 as any, until2 + 1), null);
});

const SECRET = 'x'.repeat(40);
function pollCtx(kv: MockKv, id: string): any {
  return {
    request: new Request(`https://example.com/api/fanear/asr/v1/audio/transcriptions/${id}`, {
      headers: { Authorization: `Bearer ${SECRET}` },
    }),
    env: { DUANOS_KV: kv, FANEAR_WEBHOOK_SECRET: SECRET, GEMINI_API_KEY: 'test-key' },
    params: { id },
  };
}

test('poll: 429 daily does not increment fail_count; breaker poll is read-only; recovers after reset', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  const job = {
    interaction_id: 'pending-quota', file_uri: 'https://example/file', mime_type: 'audio/mp4',
    attempts: 1, slices: [{ start: 0, end: 300 }], slice_index: 0, slice_attempts: 0,
    texts: [], awaiting_submit: true, fail_count: 5, created_at: new Date().toISOString(),
  };
  kv.store.set('asr:job1', JSON.stringify(job));
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response('Rate limit exceeded for model gemini-transcribe-1 (limit: 300 requests per day on Free Tier), retry in 2h', { status: 429 });
    }) as any;
    const res = await pollJob(pollCtx(kv, 'job1'));
    assert.equal((await res.json() as any).status, 'processing');
    const saved = JSON.parse(kv.store.get('asr:job1')!);
    assert.equal(saved.fail_count, 5); // 429 不计失败
    assert.equal(saved.quota_hits, 1);
    assert.ok(saved.next_retry_at > Date.now());
    assert.ok(kv.store.get(ASR_BREAKER_KV_KEY));

    // 熔断+等待期轮询：不查上游、不写 KV
    const putsBefore = kv.puts;
    const callsBefore = fetchCalls;
    const res2 = await pollJob(pollCtx(kv, 'job1'));
    assert.equal((await res2.json() as any).status, 'processing');
    assert.equal(fetchCalls, callsBefore);
    assert.equal(kv.puts, putsBefore);

    // 模拟额度重置后：清等待与熔断，提交成功恢复推进（预算进程内状态一并重置，模拟时间已过）
    _resetBudgetMemForTest();
    _resetAsrPollCacheForTest(); // 模拟熔断缓存已过期/新 isolate
    const after = { ...saved, next_retry_at: Date.now() - 1000 };
    kv.store.set('asr:job1', JSON.stringify(after));
    kv.store.delete(ASR_BREAKER_KV_KEY);
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ id: 'interaction-123' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as any;
    const res3 = await pollJob(pollCtx(kv, 'job1'));
    assert.equal((await res3.json() as any).status, 'processing');
    const recovered = JSON.parse(kv.store.get('asr:job1')!);
    assert.equal(recovered.interaction_id, 'interaction-123');
    assert.equal(recovered.awaiting_submit, undefined);
    assert.equal(recovered.fail_count, 5);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('poll: per-minute 429 is not daily - short wait, no fail_count, no day-long breaker', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  const job = {
    interaction_id: 'pending-quota', file_uri: 'https://example/file', mime_type: 'audio/mp4',
    attempts: 1, slices: [{ start: 0, end: 300 }], slice_index: 0, slice_attempts: 0,
    texts: [], awaiting_submit: true, fail_count: 7, created_at: new Date().toISOString(),
  };
  kv.store.set('asr:job2', JSON.stringify(job));
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(
      'Rate limit exceeded for model gemini-transcribe-1 (limit: 30 requests per minute on Free Tier), retry in 20s',
      { status: 429 },
    )) as any;
    const before = Date.now();
    const res = await pollJob(pollCtx(kv, 'job2'));
    assert.equal((await res.json() as any).status, 'processing');
    const saved = JSON.parse(kv.store.get('asr:job2')!);
    assert.equal(saved.fail_count, 7);
    assert.ok(saved.next_retry_at >= before + 60_000);
    assert.ok(saved.next_retry_at < before + 10 * 60_000); // 分钟级，不是等到次日重置
    const breakerRaw = kv.store.get(ASR_BREAKER_KV_KEY);
    if (breakerRaw) assert.ok(JSON.parse(breakerRaw).until < before + 10 * 60_000);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- 治 KV 读放大：熔断缓存 30s + 积压轮询短路零读 + fresh 保读 ---
class CountingKv extends MockKv {
  gets = new Map<string, number>();
  async get(k: string) { this.gets.set(k, (this.gets.get(k) ?? 0) + 1); return super.get(k); }
  getsOf(k: string) { return this.gets.get(k) ?? 0; }
}

test('poll short-circuit: breaker open + backlog job = zero task-key reads, 200 processing + Retry-After', async () => {
  _resetBudgetMemForTest(); _resetAsrPollCacheForTest();
  const kv = new CountingKv();
  kv.store.set('asr:old1', JSON.stringify({ interaction_id: 'pending-quota', awaiting_submit: true, slices: [{ start: 0, end: 300 }] }));
  kv.store.set(ASR_BREAKER_KV_KEY, JSON.stringify({ count: 3, until: Date.now() + 3600_000, updated_at: Date.now() }));
  for (let i = 0; i < 5; i++) {
    const res = await pollJob(pollCtx(kv as any, 'old1'));
    assert.equal(res.status, 200);
    assert.equal((await res.json() as any).status, 'processing');
    assert.ok(Number(res.headers.get('Retry-After')) >= 60);
  }
  assert.equal(kv.getsOf('asr:old1'), 0); // 任务键零读
  assert.equal(kv.getsOf(ASR_BREAKER_KV_KEY), 1); // 熔断键 30s 缓存只读一次
  assert.equal(kv.puts, 0);
  // 未知 id 同样短路（不回 404 触发 App 报错重试）
  const res = await pollJob(pollCtx(kv as any, 'unknown-id'));
  assert.equal((await res.json() as any).status, 'processing');
  assert.equal(kv.getsOf('asr:unknown-id'), 0);
});

test('poll short-circuit: fresh job (120s) still reads task key and returns real state', async () => {
  _resetBudgetMemForTest(); _resetAsrPollCacheForTest();
  const kv = new CountingKv();
  kv.store.set('asr:fresh1', JSON.stringify({
    interaction_id: 'i1', slices: [{ start: 0, end: 300 }], slice_index: 1,
    texts: ['你好'], completed_text: '你好',
  }));
  kv.store.set(ASR_BREAKER_KV_KEY, JSON.stringify({ count: 3, until: Date.now() + 3600_000, updated_at: Date.now() }));
  registerFreshJob('fresh1');
  assert.equal(isFreshJob('fresh1'), true);
  assert.equal(isFreshJob('fresh1', Date.now() + 121_000), false);
  const res = await pollJob(pollCtx(kv as any, 'fresh1'));
  const body = await res.json() as any;
  assert.equal(body.status, 'completed');
  assert.equal(body.text, '你好');
  assert.equal(kv.getsOf('asr:fresh1'), 1);
});

test('breaker cache: 30s TTL, expiry re-reads, breaker lift recovers polling', async () => {
  _resetAsrPollCacheForTest();
  const kv = new CountingKv();
  const t0 = Date.now();
  kv.store.set(ASR_BREAKER_KV_KEY, JSON.stringify({ count: 3, until: t0 + 3600_000, updated_at: t0 }));
  assert.ok(await readBreakerCached(kv as any, t0));
  assert.ok(await readBreakerCached(kv as any, t0 + 10_000));
  assert.equal(kv.getsOf(ASR_BREAKER_KV_KEY), 1); // 缓存期内不重读
  // 熔断解除后缓存过期重读到 null
  kv.store.delete(ASR_BREAKER_KV_KEY);
  assert.ok(await readBreakerCached(kv as any, t0 + 20_000)); // 未过期仍旧值
  assert.equal(await readBreakerCached(kv as any, t0 + 31_000), null);
  assert.equal(kv.getsOf(ASR_BREAKER_KV_KEY), 2);
});

test('poll: unknown/invalid id = 200 status failed + error_code + no-store (not 404)', async () => {
  _resetBudgetMemForTest(); _resetAsrPollCacheForTest();
  const kv = new MockKv();
  const res = await pollJob(pollCtx(kv, 'no-such-id'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const body = await res.json() as any;
  assert.equal(body.status, 'failed');
  assert.equal(body.error_code, 'task_not_found');
  kv.store.set('asr:bad1', 'not-json');
  const res2 = await pollJob(pollCtx(kv, 'bad1'));
  assert.equal(res2.status, 200);
  assert.equal((await res2.json() as any).error_code, 'invalid_task_record');
  kv.store.set('asr:bad2', JSON.stringify({ attempts: 1 }));
  const res3 = await pollJob(pollCtx(kv, 'bad2'));
  assert.equal((await res3.json() as any).status, 'failed');
});

test('poll: auth failure stays 401 without business status', async () => {
  const kv = new MockKv();
  const ctx = pollCtx(kv, 'x1');
  ctx.request = new Request('https://example.com/x', { headers: { Authorization: 'Bearer wrong' } });
  const res = await pollJob(ctx);
  assert.equal(res.status, 401);
  assert.equal((await res.json() as any).status, undefined);
});

test('poll: stale processing (>3h no progress) -> failed processing_timeout; backoff exempt', async () => {
  _resetBudgetMemForTest(); _resetAsrPollCacheForTest();
  const kv = new MockKv();
  const old = new Date(Date.now() - 4 * 3600_000).toISOString();
  kv.store.set('asr:stale1', JSON.stringify({ interaction_id: 'i1', slices: [{ start: 0, end: 300 }], created_at: old }));
  const res = await pollJob(pollCtx(kv, 'stale1'));
  const body = await res.json() as any;
  assert.equal(body.status, 'failed');
  assert.equal(body.error_code, 'processing_timeout');
  kv.store.set('asr:stale2', JSON.stringify({ interaction_id: 'i1', slices: [{ start: 0, end: 300 }], created_at: old, next_retry_at: Date.now() + 600_000 }));
  const res2 = await pollJob(pollCtx(kv, 'stale2'));
  assert.equal((await res2.json() as any).status, 'processing');
  assert.ok(Number(res2.headers.get('Retry-After')) > 0);
  assert.equal(res2.headers.get('Cache-Control'), 'no-store');
});
