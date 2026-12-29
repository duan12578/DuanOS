import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet as ledger } from '../functions/api/ledger/list.ts';
import { onRequestGet as review } from '../functions/api/review/status.ts';
import { onRequest as recording } from '../functions/api/fanear/import.ts';
import type { Env } from '../functions/_lib/types.ts';

const origin = 'https://example.invalid';
const cookie = '__Host-duanos_session=' + 'x'.repeat(48);
const env = { DUANOS_KV: { get: async () => JSON.stringify({ expiresAt: Date.now() + 60000 }) } } as unknown as Env;
for (const [path, handler] of [
  ['/api/ledger/list?since=bad', ledger],
  ['/api/review/status', review],
  ['/api/fanear/import', recording],
] as const) {
  test('GET provenance and session checks ' + path, async () => {
    async function status(headers: Record<string, string>) {
      return (await handler({ request: new Request(origin + path, { headers }), env })).status;
    }
    // Deliberately invalid parameters reach validation, without invoking upstream services.
    assert.equal(await status({ cookie, 'Sec-Fetch-Site': 'same-origin' }), 400);
    assert.equal(await status({ cookie, Referer: origin + '/app' }), 400);
    assert.equal(await status({ cookie, Origin: origin }), 400);
    assert.equal(await status({ 'Sec-Fetch-Site': 'same-origin' }), 401);
    assert.equal(await status({ cookie }), 403);
    assert.equal(await status({ cookie, Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }), 403);
    assert.equal(await status({ cookie, Origin: 'https://other.invalid', Referer: origin }), 403);
    assert.equal(await status({ cookie, 'Sec-Fetch-Site': 'cross-site', Referer: origin }), 403);
    assert.equal(await status({ cookie, Referer: origin + '.other.invalid' }), 403);
    assert.equal(await status({ cookie, Referer: 'invalid' }), 403);
  });
}
test('POST still requires Origin', async () => {
  const request = new Request(origin + '/api/fanear/import', { method: 'POST', headers: { cookie, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal((await recording({ request, env })).status, 403);
});
