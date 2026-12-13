import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  dedupKey,
  isSupportedMime,
  parseTranscribeResponse,
  onRequest,
} from '../functions/api/fanear/transcribe.ts';

const TEST_SECRET = 'a'.repeat(32);

function makeEnv(overrides: Record<string, unknown> = {}) {
  return {
    FANEAR_WEBHOOK_SECRET: TEST_SECRET,
    GEMINI_API_KEY: 'test-gemini-key',
    DUANOS_KV: { get: async () => null, put: async () => {} },
    ...overrides,
  };
}

function makeRequest(opts: {
  method?: string;
  headers?: Record<string, string>;
  body?: ArrayBuffer | string | null;
} = {}) {
  const headers = new Headers(opts.headers);
  if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${TEST_SECRET}`);
  const init: RequestInit = { method: opts.method ?? 'POST', headers };
  if (opts.body !== undefined && opts.body !== null) init.body = opts.body;
  return new Request('https://example.com/api/fanear/transcribe', init);
}

describe('pure functions', () => {
  test('dedupKey', () => {
    assert.equal(dedupKey('rec-1', 0), 'transcribe:rec-1:0');
    assert.equal(dedupKey('abc', 42), 'transcribe:abc:42');
    assert.equal(dedupKey('', 0), 'transcribe::0');
  });
  test('isSupportedMime', () => {
    assert.equal(isSupportedMime('audio/mpeg'), true);
    assert.equal(isSupportedMime('audio/wav; charset=utf-8'), true);
    assert.equal(isSupportedMime('AUDIO/MP4'), true);
    assert.equal(isSupportedMime(null), false);
    assert.equal(isSupportedMime(''), false);
    assert.equal(isSupportedMime('text/plain'), false);
    assert.equal(isSupportedMime('audio/unknown'), false);
  });
  test('parseTranscribeResponse normal', () => {
    const result = parseTranscribeResponse({
      output_text: '你好世界',
      steps: [{ content: [{ annotations: [
        { type: 'word_info', text: '你好', start_offset: '0s', end_offset: '0.5s', speaker: 'A' },
        { type: 'word_info', text: '世界', start_offset: '0.6s' },
      ] }] }],
    });
    assert.equal(result.transcript, '你好世界');
    assert.equal(result.words.length, 2);
    assert.deepEqual(result.words[0], { text: '你好', start_offset: '0s', end_offset: '0.5s', speaker: 'A' });
  });
  test('parseTranscribeResponse joins words when output_text empty', () => {
    const result = parseTranscribeResponse({
      output_text: '',
      steps: [{ content: [{ annotations: [
        { type: 'word_info', text: '你' },
        { type: 'word_info', text: '好。' },
      ] }] }],
    });
    assert.equal(result.transcript, '你好。');
  });
  test('parseTranscribeResponse boundary', () => {
    assert.deepEqual(parseTranscribeResponse(null), { transcript: '', words: [] });
    assert.deepEqual(parseTranscribeResponse({}), { transcript: '', words: [] });
    assert.deepEqual(parseTranscribeResponse({ output_text: 123 }), { transcript: '', words: [] });
    assert.deepEqual(parseTranscribeResponse({ steps: null }), { transcript: '', words: [] });
  });
});

describe('onRequest', () => {
  test('auth fail 401 missing Bearer', async () => {
    const req = makeRequest({ headers: { Authorization: 'Basic abc' }, body: new Uint8Array([1]).buffer });
    const res = await onRequest({ request: req, env: makeEnv() } as never);
    assert.equal(res.status, 401);
  });
  test('auth fail 401 wrong secret', async () => {
    const req = makeRequest({ headers: { Authorization: 'Bearer wrong-secret-value-that-is-long-enough' }, body: new Uint8Array([1]).buffer });
    const res = await onRequest({ request: req, env: makeEnv() } as never);
    assert.equal(res.status, 401);
  });
  test('missing x-recording-id 400', async () => {
    const req = makeRequest({ headers: { 'Content-Type': 'audio/mpeg', 'x-segment-index': '0' }, body: new Uint8Array([1, 2, 3]).buffer });
    const res = await onRequest({ request: req, env: makeEnv() } as never);
    assert.equal(res.status, 400);
    const body = await res.json() as { detail: string };
    assert.match(body.detail, /x-recording-id/);
  });
  test('missing x-segment-index 400', async () => {
    const req = makeRequest({ headers: { 'Content-Type': 'audio/mpeg', 'x-recording-id': 'rec1' }, body: new Uint8Array([1]).buffer });
    const res = await onRequest({ request: req, env: makeEnv() } as never);
    assert.equal(res.status, 400);
  });
  test('unsupported mime 400', async () => {
    const req = makeRequest({ headers: { 'Content-Type': 'text/plain', 'x-recording-id': 'rec1', 'x-segment-index': '0' }, body: new Uint8Array([1]).buffer });
    const res = await onRequest({ request: req, env: makeEnv() } as never);
    assert.equal(res.status, 400);
  });
  test('empty body 400', async () => {
    const req = makeRequest({ headers: { 'Content-Type': 'audio/mpeg', 'x-recording-id': 'rec1', 'x-segment-index': '0' }, body: new ArrayBuffer(0) });
    const res = await onRequest({ request: req, env: makeEnv() } as never);
    assert.equal(res.status, 400);
  });
  test('KV hit returns deduped:true no network', async () => {
    const cached = { ok: true, engine: 'gemini-transcribe-1', recording_id: 'rec1', segment_index: 0, transcript: 'cached text', words: [{ text: 'cached' }], deduped: false, elapsed_ms: 123 };
    const kv = {
      get: async (key: string) => { assert.equal(key, 'transcribe:rec1:0'); return JSON.stringify(cached); },
      put: async () => { throw new Error('should not put'); },
    };
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (async () => { fetchCalled = true; throw new Error('network should not be called'); }) as typeof fetch;
    try {
      const req = makeRequest({ headers: { 'Content-Type': 'audio/mpeg', 'x-recording-id': 'rec1', 'x-segment-index': '0' }, body: new Uint8Array([1, 2, 3]).buffer });
      const res = await onRequest({ request: req, env: makeEnv({ DUANOS_KV: kv }) } as never);
      assert.equal(res.status, 200);
      const body = await res.json() as { deduped: boolean; transcript: string };
      assert.equal(body.deduped, true);
      assert.equal(body.transcript, 'cached text');
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
