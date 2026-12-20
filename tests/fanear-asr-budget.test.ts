import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetBudgetMemForTest, budgetKvPut, checkBudget, getMsUntilNextPacificMidnight,
  getPacificDayKey, isNewRecordingTask, recordSubmission,
} from '../functions/api/fanear/asr/v1/audio/budget.ts';
import { onRequest as pollJob } from '../functions/api/fanear/asr/v1/audio/transcriptions/[id].ts';

class MockKv {
  store = new Map<string, string>();
  puts = 0;
  async get(k: string) { return this.store.get(k) ?? null; }
  async put(k: string, v: string) { this.puts++; this.store.set(k, v); }
  async delete(k: string) { this.store.delete(k); }
}

const NOW = Date.parse('2026-12-20T12:00:00Z'); // 北京20:00，太平洋04:00
function seedBudget(kv: MockKv, s: { total?: number; backlog?: number; kvPuts?: number }, nowMs = NOW) {
  const day = getPacificDayKey(nowMs);
  kv.store.set(`asr-budget:${day}`, JSON.stringify({
    day, total: s.total ?? 0, backlog: s.backlog ?? 0, kvPuts: s.kvPuts ?? 0, updated_at: nowMs,
  }));
}

test('pacific day key and midnight across DST', () => {
  assert.equal(getPacificDayKey(Date.parse('2026-12-20T07:59:00Z')), '2026-12-19');
  assert.equal(getPacificDayKey(Date.parse('2026-12-20T08:01:00Z')), '2026-12-20');
  assert.equal(getMsUntilNextPacificMidnight(Date.parse('2026-12-20T05:00:00Z')), 3 * 3600_000);
  assert.equal(getMsUntilNextPacificMidnight(Date.parse('2026-07-01T05:00:00Z')), 2 * 3600_000);
});

test('backlog pool 60 denies backlog but new recording still allowed (priority)', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  seedBudget(kv, { total: 100, backlog: 60 });
  const backlog = await checkBudget(kv as any, { priority: 'backlog', nowMs: NOW });
  assert.equal(backlog.allowed, false);
  assert.equal(backlog.reason, 'backlog-pool-60');
  assert.ok((backlog.retryAt ?? 0) > NOW + 3600_000); // 等太平洋重置
  const fresh = await checkBudget(kv as any, { priority: 'new', nowMs: NOW });
  assert.equal(fresh.allowed, true);
});

test('daily hard 250 denies both pools', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  seedBudget(kv, { total: 250, backlog: 10 });
  assert.equal((await checkBudget(kv as any, { priority: 'new', nowMs: NOW })).reason, 'daily-hard-250');
  assert.equal((await checkBudget(kv as any, { priority: 'backlog', nowMs: NOW })).allowed, false);
});

test('KV write tiers 700/900/980', async () => {
  for (const [kvPuts, backlogReason, newAllowed] of [
    [700, 'kv-stop-backlog-700', true],
    [900, 'kv-new-only-900', true],
    [980, 'kv-hard-980', false],
  ] as const) {
    _resetBudgetMemForTest();
    const kv = new MockKv();
    seedBudget(kv, { kvPuts });
    const backlog = await checkBudget(kv as any, { priority: 'backlog', nowMs: NOW });
    assert.equal(backlog.reason, backlogReason);
    assert.equal((await checkBudget(kv as any, { priority: 'new', nowMs: NOW })).allowed, newAllowed);
  }
});

test('minute soft limit and min interval deny with >=15s wait', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  await recordSubmission(kv as any, { priority: 'new', nowMs: NOW });
  const interval = await checkBudget(kv as any, { priority: 'new', nowMs: NOW + 1000 });
  assert.equal(interval.reason, 'min-interval');
  assert.ok((interval.retryAt ?? 0) - (NOW + 1000) >= 15_000);

  _resetBudgetMemForTest();
  const kv2 = new MockKv();
  for (let i = 0; i < 25; i++) {
    await recordSubmission(kv2 as any, { priority: 'new', nowMs: NOW + i * 2400 });
  }
  const minute = await checkBudget(kv2 as any, { priority: 'new', nowMs: NOW + 24 * 2400 + 3600 });
  assert.equal(minute.reason, 'minute-soft-20');
  assert.ok((minute.retryAt ?? 0) - (NOW + 24 * 2400 + 3600) >= 15_000);
});

test('pacific cross-day resets counters via new day key', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  const beforeReset = Date.parse('2026-12-20T07:00:00Z'); // 太平洋12-19 23:00
  seedBudget(kv, { total: 250, backlog: 60 }, beforeReset);
  assert.equal((await checkBudget(kv as any, { priority: 'new', nowMs: beforeReset })).allowed, false);
  const afterReset = Date.parse('2026-12-20T08:05:00Z'); // 太平洋12-20 00:05
  assert.equal((await checkBudget(kv as any, { priority: 'backlog', nowMs: afterReset })).allowed, true);
});

test('merge stale KV does not roll back or double count', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  seedBudget(kv, { total: 10, backlog: 5, kvPuts: 10 });
  // 本 isolate 提交 3 次触发 flush（脏>=3）：KV 应为 13 而非双计
  for (let i = 0; i < 3; i++) {
    await recordSubmission(kv as any, { priority: 'backlog', nowMs: NOW + i * 4000 });
  }
  const flushed = JSON.parse(kv.store.get(`asr-budget:${getPacificDayKey(NOW)}`)!);
  assert.equal(flushed.total, 13);
  assert.equal(flushed.backlog, 8);
  // KV 最终一致读到旧值（stale）时 snapshot 不倒退：再提交后总数继续涨
  seedBudget(kv, { total: 10, backlog: 5, kvPuts: 10 });
  await recordSubmission(kv as any, { priority: 'new', nowMs: NOW + 40_000 }); // 超刷新间隔，触发重读合并
  const decision = await checkBudget(kv as any, { priority: 'new', nowMs: NOW + 50_000 });
  assert.equal(decision.allowed, true);
  // 其他 isolate 已推进 KV 到 249 时合并吸收，下一次提交后撞硬上限
  seedBudget(kv, { total: 249, backlog: 0, kvPuts: 10 });
  await recordSubmission(kv as any, { priority: 'new', nowMs: NOW + 80_000 });
  assert.equal((await checkBudget(kv as any, { priority: 'new', nowMs: NOW + 90_000 })).reason, 'daily-hard-250');
});

test('isNewRecordingTask: priority new same pacific day; overnight becomes backlog', () => {
  const created = new Date(NOW).toISOString();
  assert.equal(isNewRecordingTask({ priority: 'new', created_at: created }, NOW), true);
  assert.equal(isNewRecordingTask({ priority: 'new', created_at: created }, NOW + 24 * 3600_000), false);
  assert.equal(isNewRecordingTask({ priority: 'backlog', created_at: created }, NOW), false);
  assert.equal(isNewRecordingTask({ created_at: created }, NOW), true); // 存量当日
  assert.equal(isNewRecordingTask({ created_at: new Date(NOW - 48 * 3600_000).toISOString() }, NOW), false);
});

test('budgetKvPut tracks kv puts', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  seedBudget(kv, { kvPuts: 979 });
  await budgetKvPut(kv as any, 'asr:x', '{}', undefined, NOW);
  // 979+1=980 撞硬停（dirty 未 flush 也计入 effective）
  assert.equal((await checkBudget(kv as any, { priority: 'new', nowMs: NOW + 4000 })).reason, 'kv-hard-980');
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

test('poll: backlog over pool queues without upstream call or fail_count; waiting poll zero puts', async () => {
  _resetBudgetMemForTest();
  const kv = new MockKv();
  seedBudget(kv, { total: 100, backlog: 60 }, Date.now());
  const job = {
    interaction_id: 'pending-quota', file_uri: 'https://example/file', mime_type: 'audio/mp4',
    attempts: 1, slices: [{ start: 0, end: 300 }], slice_index: 0, slice_attempts: 0,
    texts: [], awaiting_submit: true, fail_count: 5,
    created_at: new Date(Date.now() - 48 * 3600_000).toISOString(), // 旧段=积压
  };
  kv.store.set('asr:job-budget', JSON.stringify(job));
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => { fetchCalls++; throw new Error('should not call upstream'); }) as any;
    const res = await pollJob(pollCtx(kv, 'job-budget'));
    assert.equal((await res.json() as any).status, 'processing');
    assert.equal(fetchCalls, 0);
    const saved = JSON.parse(kv.store.get('asr:job-budget')!);
    assert.equal(saved.fail_count, 5);
    assert.equal(saved.last_error, 'budget:backlog-pool-60');
    assert.ok(saved.next_retry_at > Date.now() + 3600_000);
    // 等待期轮询：零上游、零 KV put
    const putsBefore = kv.puts;
    const res2 = await pollJob(pollCtx(kv, 'job-budget'));
    assert.equal((await res2.json() as any).status, 'processing');
    assert.equal(fetchCalls, 0);
    assert.equal(kv.puts, putsBefore);
  } finally {
    globalThis.fetch = realFetch;
  }
});
