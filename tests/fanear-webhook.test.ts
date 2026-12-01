// FanEar webhook tests — node:test style (repo runs: node --experimental-strip-types --test tests/*.test.ts)
// No vitest in this repo. Handler exports used here are the real ones:
// handleFanearWebhook, normalizeEvent, computeShanghaiBusinessDate,
// escapeFormulaCell, truncateByCodePoints.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleFanearWebhook,
  normalizeEvent,
  extractRawEvents,
  computeShanghaiBusinessDate,
  escapeFormulaCell,
  truncateByCodePoints,
} from '../functions/api/fanear/webhook.ts';

const SECRET = 'a'.repeat(32);
const BRIDGE_SECRET = 'b'.repeat(32);

function makeKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string, type?: string) {
      const v = store.get(key);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
  };
}

function makeEnv(kv: any) {
  return {
    DUANOS_KV: kv,
    APPS_SCRIPT_WEB_APP_URL: 'https://script.google.com/macros/s/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/exec',
    APPS_SCRIPT_SHARED_SECRET: BRIDGE_SECRET,
    DUANOS_OWNER_PASSWORD_HASH: 'x'.repeat(32),
    FANEAR_WEBHOOK_SECRET: SECRET,
  };
}

function bridgeFetch(action = 'created') {
  let calls = 0;
  const fn = async () => {
    calls++;
    return new Response(JSON.stringify({
      ok: true, action, created: action === 'created', updated: action === 'updated',
      duplicate: action === 'unchanged', row: 2, dedupeId: 'd', status: 'pending',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  fn.calls = () => calls;
  return fn;
}

function req(body: any, headers: Record<string, string> = {}) {
  return new Request('https://duanos.pages.dev/api/fanear/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function ctx(request: Request, env: any) { return { request, env }; }

describe('fanear webhook auth and validation', () => {
  it('rejects missing or wrong Bearer with 401', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const r1 = await handleFanearWebhook(ctx(req({ chunkId: 'c1' }, { authorization: '' }), env));
    assert.equal(r1.status, 401);
    const r2 = await handleFanearWebhook(ctx(req({ chunkId: 'c1' }, { authorization: 'Bearer wrong' }), env));
    assert.equal(r2.status, 401);
  });

  it('rejects non-POST with 405 (GET is now the authenticated debug read)', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const r = await handleFanearWebhook(ctx(new Request('https://duanos.pages.dev/api/fanear/webhook', { method: 'DELETE' }), env));
    assert.equal(r.status, 405);
  });

  it('rejects non-JSON with 400', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const r = await handleFanearWebhook(ctx(new Request('https://duanos.pages.dev/api/fanear/webhook', {
      method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'text/plain' }, body: 'not json',
    }), env));
    assert.equal(r.status, 400);
  });

  it('rejects missing chunk_id with MISSING_CHUNK_ID', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const fetchFn = bridgeFetch();
    const r = await handleFanearWebhook(ctx(req({ eventType: 'chunk', conversationId: 'conv1' }), env), { bridgeOptions: { fetchFn } });
    const json = await r.json();
    assert.equal(json.results[0].error, 'MISSING_CHUNK_ID');
    assert.equal(fetchFn.calls(), 0);
  });
});

describe('versionMs (rev3: hash never orders)', () => {
  it('no stable timestamp -> versionMs 0, incomparable true', async () => {
    const n = await normalizeEvent(
      { raw: { chunkId: 'c1', eventType: 'chunk', title: 't' }, defaultEventType: 'chunk' },
      { nowMs: Date.parse('2026-12-01T00:00:00+08:00'), receivedAt: '2026-11-30T16:00:00.000Z', envelope: null, headers: new Headers() },
    );
    assert.equal(n.versionMs, 0);
    assert.equal(n.incomparable, true);
    assert.equal(n.bridgePayload.versionMs, 0);
  });

  it('stable timestamp -> versionMs is that timestamp, incomparable false', async () => {
    const ts = Date.parse('2026-11-30T22:47:35+08:00');
    const n = await normalizeEvent(
      { raw: { chunkId: 'c1', eventType: 'chunk', updatedAt: ts, title: 't' }, defaultEventType: 'chunk' },
      { nowMs: Date.parse('2026-12-01T00:00:00+08:00'), receivedAt: '2026-11-30T16:00:00.000Z', envelope: null, headers: new Headers() },
    );
    assert.equal(n.versionMs, ts);
    assert.equal(n.incomparable, false);
  });

  it('second incomparable event is not rejected as stale', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const fetchFn = bridgeFetch('created');
    const body = { chunkId: 'c1', eventType: 'chunk', title: 'first' };
    const r1 = await handleFanearWebhook(ctx(req(body), env), { bridgeOptions: { fetchFn } });
    assert.equal((await r1.json()).results[0].ok, true);
    const r2 = await handleFanearWebhook(ctx(req({ ...body, title: 'second' }), env), { bridgeOptions: { fetchFn } });
    const j2 = await r2.json();
    assert.equal(j2.results[0].ok, true);
    assert.notEqual(j2.results[0].outcome, 'stale');
    assert.equal(fetchFn.calls(), 2);
  });

  it('real timestamps: older event after newer is stale', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const fetchFn = bridgeFetch('created');
    const newer = { chunkId: 'c1', eventType: 'chunk', updatedAt: Date.parse('2026-11-30T23:00:00+08:00'), title: 'new' };
    const older = { chunkId: 'c1', eventType: 'chunk', updatedAt: Date.parse('2026-11-30T22:00:00+08:00'), title: 'old' };
    await handleFanearWebhook(ctx(req(newer), env), { bridgeOptions: { fetchFn } });
    const r2 = await handleFanearWebhook(ctx(req(older), env), { bridgeOptions: { fetchFn } });
    const j2 = await r2.json();
    assert.equal(j2.results[0].outcome, 'stale');
    assert.equal(j2.results[0].status, 409);
    assert.equal(fetchFn.calls(), 1);
  });

  it('identical resend is a duplicate and does not call the bridge again', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const fetchFn = bridgeFetch('created');
    const body = { chunkId: 'c1', eventType: 'chunk', title: 'same' };
    await handleFanearWebhook(ctx(req(body), env), { bridgeOptions: { fetchFn } });
    const r2 = await handleFanearWebhook(ctx(req(body), env), { bridgeOptions: { fetchFn } });
    const j2 = await r2.json();
    assert.equal(j2.results[0].outcome, 'duplicate');
    assert.equal(fetchFn.calls(), 1);
  });
});

describe('boundaries', () => {
  it('04:00 Shanghai cutoff: 03:59 belongs to previous day, 04:00 to current day', () => {
    assert.equal(computeShanghaiBusinessDate(Date.parse('2026-12-01T03:59:00+08:00')), '2026-11-30');
    assert.equal(computeShanghaiBusinessDate(Date.parse('2026-12-01T04:00:00+08:00')), '2026-12-01');
  });

  it('truncation never splits an emoji surrogate pair', () => {
    const text = 'a'.repeat(10) + '👍';
    const out = truncateByCodePoints(text, 11);
    assert.equal(out.truncated, true);
    assert.ok(!out.value.endsWith('�'));
    assert.ok(!/[\uD800-\uDBFF]$/.test(out.value));
  });

  it('formula injection: = + - @ get a leading single quote', () => {
    assert.equal(escapeFormulaCell('=cmd'), "'=cmd");
    assert.equal(escapeFormulaCell('+1+1'), "'+1+1");
    assert.equal(escapeFormulaCell('-x'), "'-x");
    assert.equal(escapeFormulaCell('@x'), "'@x");
    assert.equal(escapeFormulaCell('plain'), 'plain');
  });
});

describe('debug capture (real FanEar 400, 2026-12-01)', () => {
  it('authenticated GET returns the debug list', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const r = await handleFanearWebhook(ctx(new Request('https://duanos.pages.dev/api/fanear/webhook', {
      method: 'GET', headers: { authorization: `Bearer ${SECRET}` },
    }), env));
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).debug, []);
  });

  it('unauthenticated GET returns 401 (debug read needs the Bearer)', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const r = await handleFanearWebhook(ctx(new Request('https://duanos.pages.dev/api/fanear/webhook', { method: 'GET' }), env));
    assert.equal(r.status, 401);
  });

  it('unsupported content-type is recorded in debug', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const r = await handleFanearWebhook(ctx(new Request('https://duanos.pages.dev/api/fanear/webhook', {
      method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'text/plain' }, body: 'hello',
    }), env));
    assert.equal(r.status, 400);
    const debug = await kv.get('fanear:debug:recent', 'json');
    assert.equal(debug[0].error, 'UNSUPPORTED_CONTENT_TYPE');
    assert.equal(debug[0].contentType, 'text/plain');
  });

  it('per-event failures are recorded with body preview', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const fetchFn = bridgeFetch();
    const r = await handleFanearWebhook(ctx(req({ eventType: 'chunk', conversationId: 'conv1' }), env), { bridgeOptions: { fetchFn } });
    assert.equal(r.status, 400);
    const debug = await kv.get('fanear:debug:recent', 'json');
    assert.equal(debug[0].error, 'EVENT_FAILURES');
    assert.equal(debug[0].results[0].error, 'MISSING_CHUNK_ID');
    assert.ok(debug[0].bodyPreview.includes('conv1'));
  });
});

describe('envelope shapes (events array, found 2026-12-01 e2e smoke test)', () => {
  it('{"events":[...]} unwraps each item as its own candidate', () => {
    const out = extractRawEvents({ events: [{ chunkId: 'c1' }, { chunkId: 'c2' }] });
    assert.equal(out.length, 2);
    assert.equal((out[0].raw as any).chunkId, 'c1');
    assert.equal((out[1].raw as any).chunkId, 'c2');
  });

  it('{"events":[...]} reaches the bridge (was MISSING_CHUNK_ID before the fix)', async () => {
    const kv = makeKV(); const env = makeEnv(kv);
    const fetchFn = bridgeFetch('created');
    const body = { events: [{ eventType: 'conversation', chunkId: 'smoke-e2e-1', conversationId: 'conv1', title: 'smoke', start: '2026-12-01T09:55:00+08:00' }] };
    const r = await handleFanearWebhook(ctx(req(body), env), { bridgeOptions: { fetchFn } });
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.created, 1);
    assert.equal(j.results[0].ok, true);
    assert.equal(fetchFn.calls(), 1);
  });
});
