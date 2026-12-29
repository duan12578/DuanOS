// tests/supervise.test.ts
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  onRequest,
  buildMeetingPrompt,
  buildSupervisorPrompt,
  parseSuperviseResponse,
} from '../functions/api/supervise.ts';

const FAKE_SECRET = 'a'.repeat(40);
const FAKE_GEMINI_KEY = 'test-gemini-key-do-not-use-in-prod';
const ORIGINAL_FETCH = globalThis.fetch;

function makeContext(options: {
  method?: string;
  authHeader?: string;
  body?: unknown;
  secret?: string;
  apiKey?: string;
}) {
  const method = options.method ?? 'POST';
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (options.authHeader !== undefined) {
    headers.set('Authorization', options.authHeader);
  }
  const request = new Request('https://example.com/api/supervise', {
    method,
    headers,
    body:
      method === 'POST'
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body ?? {})
        : undefined,
  });
  const env = {
    FANEAR_WEBHOOK_SECRET: options.secret ?? FAKE_SECRET,
    GEMINI_SUPERVISOR_API_KEY: options.apiKey ?? FAKE_GEMINI_KEY,
  } as never;
  return { request, env } as never;
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

describe('buildSupervisorPrompt', () => {
  it('includes goal, report, and VERDICT requirements', () => {
    const prompt = buildSupervisorPrompt('完成接口联调', '已上线并验证');
    assert.ok(prompt.includes('完成接口联调'));
    assert.ok(prompt.includes('已上线并验证'));
    assert.ok(prompt.includes('VERDICT: PASS'));
    assert.ok(prompt.includes('VERDICT: FIX'));
    assert.ok(prompt.includes('VERDICT: STOP'));
  });
});

describe('parseSuperviseResponse', () => {
  it('extracts output_text when present', () => {
    const text = parseSuperviseResponse({ output_text: 'VERDICT: PASS\n内容' });
    assert.equal(text, 'VERDICT: PASS\n内容');
  });

  it('concatenates steps[].content[].text when output_text is absent', () => {
    const text = parseSuperviseResponse({
      steps: [
        { content: [{ text: 'VERDICT: FIX\n' }, { text: '未核实声明：无\n' }] },
        { content: [{ text: '遗漏与风险：缺压测' }] },
      ],
    });
    assert.equal(text, 'VERDICT: FIX\n未核实声明：无\n遗漏与风险：缺压测');
  });
});

describe('buildMeetingPrompt', () => {
  it('requests a four-part meeting contribution in Simplified Chinese', () => {
    const prompt = buildMeetingPrompt('是否增设阅读角', '有两张空桌', '   ');
    assert.match(prompt, /多 AI 会议成员/);
    assert.match(prompt, /简体中文/);
    assert.ok(prompt.includes('1. 结论\n2. 理由（不超过 5 条）\n3. 风险或反对意见（至少 1 条）\n4. 建议下一步'));
    assert.ok(prompt.includes('【议题】\n是否增设阅读角'));
    assert.ok(prompt.includes('【简报】\n有两张空桌'));
    assert.doesNotMatch(prompt, /VERDICT|追问/);
  });
});

describe('onRequest', () => {
  it('keeps the supervisor prompt unless meeting mode is explicitly selected', async () => {
    const inputs: string[] = [];
    globalThis.fetch = async (_url, init) => {
      inputs.push(JSON.parse(String(init?.body)).input);
      return Response.json({ output_text: '模拟发言' });
    };
    const goal = '是否增设阅读角';
    const report = '有两张空桌';
    const question = '如何试行？';
    for (const mode of [undefined, 'supervise', 'meeting']) {
      const res = await onRequest(
        makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: { goal, report, question, mode } }),
      );
      assert.equal(res.status, 200);
      assert.equal((await res.json() as { review: string }).review, '模拟发言');
    }
    const supervisor = buildSupervisorPrompt(goal, report, question);
    assert.deepEqual(inputs, [supervisor, supervisor, buildMeetingPrompt(goal, report, question)]);
    assert.ok(inputs[2].includes(question));
  });

  it('rejects invalid modes before calling Gemini', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({});
    };
    for (const mode of ['', 'Meeting', 'unknown', null, false, 0, {}, ['meeting']]) {
      const res = await onRequest(
        makeContext({
          authHeader: `Bearer ${FAKE_SECRET}`,
          body: { goal: '是否增设阅读角', report: '有两张空桌', mode },
        }),
      );
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { ok: false, error: 'BAD_REQUEST' });
    }
    assert.equal(calls, 0);
  });

  it('returns 401 when Authorization header is missing', async () => {
    const res = await onRequest(makeContext({}));
    assert.equal(res.status, 401);
    const json = (await res.json()) as { ok: boolean; error: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, 'UNAUTHORIZED');
  });

  it('returns 503 when secret is missing or shorter than 32 chars', async () => {
    const res = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, secret: 'short_secret' }),
    );
    assert.equal(res.status, 503);
    const json = (await res.json()) as { ok: boolean; error: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, 'NOT_CONFIGURED');
  });

  it('returns 200 and sends x-goog-api-key header on valid request', async () => {
    let capturedKey: string | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      capturedKey = h.get('x-goog-api-key');
      return new Response(JSON.stringify({ output_text: 'VERDICT: PASS\n一切正常' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const res = await onRequest(
      makeContext({
        authHeader: `Bearer ${FAKE_SECRET}`,
        body: { goal: '目标A', report: '报告B' },
      }),
    );

    assert.equal(res.status, 200);
    assert.equal(capturedKey, FAKE_GEMINI_KEY);
    const json = (await res.json()) as { ok: boolean; model: string; review: string };
    assert.equal(json.ok, true);
    assert.equal(json.model, 'gemini-3.5-flash-lite');
    assert.equal(json.review, 'VERDICT: PASS\n一切正常');
  });

  it('returns 405 for non-POST, 400 for bad JSON and invalid model', async () => {
    const get = await onRequest(makeContext({ method: 'GET' }));
    assert.equal(get.status, 405);
    const badJson = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: '{not json' }),
    );
    assert.equal(badJson.status, 400);
    const badModel = await onRequest(
      makeContext({
        authHeader: `Bearer ${FAKE_SECRET}`,
        body: { goal: 'g', report: 'r', model: 'gemini-ultra' },
      }),
    );
    assert.equal(badModel.status, 400);
  });

  it('returns 503 when supervisor API key is missing', async () => {
    const res = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, apiKey: '', body: { goal: 'g', report: 'r' } }),
    );
    assert.equal(res.status, 503);
  });

  it('retries once on 429 then succeeds', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) return new Response('rate limited', { status: 429 });
      return new Response(JSON.stringify({ output_text: 'VERDICT: FIX\n有问题' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    const res = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: { goal: 'g', report: 'r' } }),
    );
    assert.equal(res.status, 200);
    assert.equal(calls, 2);
  });

  it('returns RATE_LIMITED after exhausting 429 retries', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response('rate limited', { status: 429 });
    }) as typeof fetch;
    const res = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: { goal: 'g', report: 'r' } }),
    );
    assert.equal(res.status, 429);
    assert.equal(calls, 3);
    const json = (await res.json()) as { error: string; retryable: boolean };
    assert.equal(json.error, 'RATE_LIMITED');
    assert.equal(json.retryable, true);
  });

  it('redacts the API key from upstream error detail', async () => {
    globalThis.fetch = (async () =>
      new Response(`bad key ${FAKE_GEMINI_KEY} rejected`, { status: 400 })) as typeof fetch;
    const res = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: { goal: 'g', report: 'r' } }),
    );
    assert.equal(res.status, 502);
    const json = (await res.json()) as { detail: string };
    assert.ok(!json.detail.includes(FAKE_GEMINI_KEY));
    assert.ok(json.detail.includes('***'));
  });

  it('returns 502 on empty review and on network error', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ output_text: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const empty = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: { goal: 'g', report: 'r' } }),
    );
    assert.equal(empty.status, 502);
    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as typeof fetch;
    const down = await onRequest(
      makeContext({ authHeader: `Bearer ${FAKE_SECRET}`, body: { goal: 'g', report: 'r' } }),
    );
    assert.equal(down.status, 502);
  });

  it('returns 413 when combined input exceeds 80000 characters', async () => {
    const res = await onRequest(
      makeContext({
        authHeader: `Bearer ${FAKE_SECRET}`,
        body: { goal: 'g', report: 'r'.repeat(80_000) },
      }),
    );
    assert.equal(res.status, 413);
    const json = (await res.json()) as { ok: boolean; error: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, 'TOO_LARGE');
  });
});
