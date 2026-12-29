import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CHECKS, RecordingCoordinator, type State } from '../workers/recordings/index.ts';
import { acquire, rpc, type RecordingNamespace } from '../functions/_lib/recordings.ts';
import type { Env } from '../functions/_lib/types.ts';
import { onRequest, importKvKey } from '../functions/api/fanear/import.ts';
import { _resetBudgetMemForTest, getPacificDayKey } from '../functions/api/fanear/asr/v1/audio/budget.ts';

function fixture() {
  _resetBudgetMemForTest();
  const kv = new Map<string, string>();
  const states = new Map<string, State>();
  const ns: RecordingNamespace = {
    idFromName: name => name,
    get: name => ({ fetch: (url, init) => object(String(name)).fetch(new Request(url, init)) }),
  };
  const env: Env & { RECORDING_COORDINATOR: RecordingNamespace } = {
    RECORDING_COORDINATOR: ns,
    DUANOS_KV: {
      get: async key => key.startsWith('session:') ? JSON.stringify({ expiresAt: Date.now() + 60000 }) : kv.get(key) ?? null,
      put: async (k, v) => { kv.set(k, v); },
      delete: async () => { throw new Error('unexpected delete'); },
    },
    APPS_SCRIPT_WEB_APP_URL: 'https://script.google.com/macros/s/test/exec',
    APPS_SCRIPT_SHARED_SECRET: 'x'.repeat(40), DUANOS_OWNER_PASSWORD_HASH: '', GEMINI_API_KEY: 'test-only-value',
  };
  function object(name: string) {
    if (!states.has(name)) {
      const data = new Map<string, unknown>();
      let queue = Promise.resolve();
      states.set(name, {
        blockConcurrencyWhile<T>(fn: () => Promise<T>) {
          const result = queue.then(fn);
          queue = result.then(() => {}, () => {});
          return result;
        },
        storage: {
          get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
          put: async (k, v) => { data.set(k, structuredClone(v)); },
          setAlarm: async at => { data.set('alarm', at); },
        },
      });
    }
    return new RecordingCoordinator(states.get(name)!, env);
  }
  return { kv, env, ns, object, states };
}

test('two callers compete for last daily slot across instance restarts', async () => {
  const { ns, kv, states } = fixture();
  const day = getPacificDayKey(Date.now());
  kv.set('asr-budget:' + day, JSON.stringify({ day, total: 249, backlog: 60 }));
  const submit = (priority: string) => rpc<{ allowed: boolean }>(ns, 'budget', 'reserve', { priority });
  assert.equal((await submit('backlog')).allowed, false);
  const results = await Promise.all([submit('new'), submit('new')]);
  assert.equal(results.filter(x => x.allowed).length, 1);
  assert.equal((await states.get('budget')!.storage.get<{ total: number }>('counter'))?.total, 250);
  assert.equal((await submit('new')).allowed, false);
});

test('concurrent upload and stale transition cannot both acquire the same snapshot', async () => {
  const { env } = fixture();
  for (const key of ['upload:test', 'transition:test']) {
    const [a, b] = await Promise.all([acquire(env, key), acquire(env, key)]);
    assert.ok(a);
    assert.equal(b, null);
    await a.finish(true);
    assert.equal(await acquire(env, key), null);
  }
});

test('POST then alarm without browser GET commits once, including replay', async t => {
  const { kv, object, env, states } = fixture();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const replies = [
    new Response(null, { headers: { 'x-goog-upload-url': 'https://example.invalid/upload' } }),
    Response.json({ file: { uri: 'test', name: 'files/test', state: 'ACTIVE' } }),
    Response.json({ id: 'interaction' }),
    Response.json({ status: 'completed', output_text: 'test' }),
    Response.json({ ok: true, action: 'created', row: 42 }),
  ];
  const calls = t.mock.method(globalThis, 'fetch', async () => replies.shift()!);
  const origin = 'https://example.invalid';
  const request = new Request(origin + '/api/fanear/import', {
    method: 'POST', body: 'test',
    headers: { origin, cookie: '__Host-duanos_session=' + 'x'.repeat(48), 'content-type': 'audio/mp4', 'x-recorded-at': new Date(now).toISOString() },
  });
  const response = await onRequest({ request, env });
  assert.equal(response.status, 200);
  const { import_id } = await response.json() as { import_id: string };
  const name = 'import:' + import_id;
  assert.equal(await states.get(name)?.storage.get('alarm'), now + 5000);
  t.mock.method(Date, 'now', () => now + 5001);
  await object(name).alarm();
  await object(name).alarm();
  const result = JSON.parse(kv.get(importKvKey(import_id))!);
  assert.equal(result.status, 'done');
  assert.equal(result.row, 42);
  assert.equal(calls.mock.callCount(), 5);
});

test('browser does not advance a scheduled import and failures stop after 60 attempts', async t => {
  const { kv, env, ns, object } = fixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  kv.set(importKvKey('test'), JSON.stringify({ status: 'processing', interaction_id: 'test', recorded_at: new Date().toISOString() }));
  const origin = 'https://example.invalid';
  const request = new Request(origin + '/api/fanear/import?id=test', { headers: { origin, cookie: '__Host-duanos_session=' + 'x'.repeat(48) } });
  assert.equal((await onRequest({ request, env })).status, 200);
  assert.equal(calls.mock.callCount(), 0);
  for (let i = 0; i <= MAX_CHECKS; i++) {
    now += 61000;
    await object('import:test').alarm();
  }
  assert.equal(calls.mock.callCount(), MAX_CHECKS);
  assert.equal(await rpc(ns, 'import:test', 'status'), 'timeout');
  assert.equal((await onRequest({ request, env })).status, 504);
});
