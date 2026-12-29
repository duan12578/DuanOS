import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchLedgerRows, ledgerPayload, syncLedgerEntry, voidLedgerEntry, type LedgerRow } from '../src/cloud.ts';
import { ledgerRowMatches, mergeLedgerRows, pendingSyncCount, updateSync } from '../src/sync.ts';
import { decodeEntries, makeEntry, recognize } from '../src/domain.ts';
import { bridgeErrorCodes, cloudErrorCodes, safeSyncErrorCode, syncErrorLabel } from '../src/sync-errors.ts';

const now = new Date('2026-09-13T00:00:00Z');
test('ledger payload keeps the stable local id and positive cents', () => {
  const entry = makeEntry(recognize('微信支付午饭25元', now), 'stable-id-123', now);
  assert.deepEqual(ledgerPayload(entry), { id: 'stable-id-123', date: '2026-09-13', type: '支出', category: '', amountCents: 2500, account: '微信零钱', content: '微信支付午饭25元', note: '', counterpartyAccount: '', recordedAt: now.toISOString() });
});

test('transfer payload keeps source and destination accounts', () => {
  const entry = makeEntry(recognize('工资卡转入微信钱包10元', now), 'transfer-id-123', now);
  assert.deepEqual(ledgerPayload(entry), { id: 'transfer-id-123', date: '2026-09-13', type: '转账', category: '', amountCents: 1000, account: '工资卡', content: '工资卡转入微信钱包10元', note: '', counterpartyAccount: '微信零钱', recordedAt: now.toISOString() });
});

test('sync transitions preserve the local record and expose pending count', () => {
  const entry = makeEntry(recognize('微信支付午饭25元', now), 'stable-id-123', now);
  const syncing = updateSync([entry], entry.id, 'syncing');
  const failed = updateSync(syncing, entry.id, 'error', 'network');
  assert.equal(failed[0].text, entry.text);
  assert.equal(failed[0].syncError, 'network');
  assert.equal(pendingSyncCount(failed), 1);
  assert.equal(pendingSyncCount(updateSync(failed, entry.id, 'synced')), 0);
});

test('cloud keeps only allowlisted codes through persistence and display', async (t) => {
  const entry = makeEntry(recognize('工资卡转入微信钱包10元', now), 'transfer-id-123', now);
  const raw = 'https://private.example secret=private-secret signature=private-signature Cookie=private-cookie password=private-password token=private-token';
  for (const code of [...bridgeErrorCodes, ...cloudErrorCodes, 'UNAUTHENTICATED', 'IN_PROGRESS']) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error: code, context: raw }, { status: 502 }));
    await assert.rejects(syncLedgerEntry(entry), { message: code });
    const stored = decodeEntries(JSON.stringify(updateSync([entry], entry.id, 'error', code)));
    assert.equal(stored[0].id, entry.id); assert.equal(stored[0].syncError, code);
    assert.equal(syncErrorLabel(stored[0].syncError), `同步失败（${code}）`);
    t.mock.restoreAll();
  }
  for (const error of [raw, `BRIDGE_FETCH_ERROR ${raw}`, null, { message: raw }]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error }, { status: 502 }));
    await assert.rejects(syncLedgerEntry(entry), { message: 'SYNC_FAILED' });
    assert.equal(safeSyncErrorCode(error), 'SYNC_FAILED');
    assert.equal(syncErrorLabel(error), '同步失败（SYNC_FAILED）');
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json(null, { status: 502 }));
  await assert.rejects(syncLedgerEntry(entry), { message: 'CLOUD_HTTP_ERROR' });
});

test('voidLedgerEntry posts the same payload to the void endpoint', async (t) => {
  const entry = makeEntry(recognize('微信支付午饭25元', now), 'stable-id-123', now);
  const seen: Array<{ url: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, voided: true });
  });
  assert.deepEqual(await voidLedgerEntry(entry), { voided: true });
  assert.deepEqual(seen, [{ url: '/api/ledger/void', body: ledgerPayload(entry) }]);
});

test('voidLedgerEntry maps bridge and transport failures to safe codes', async (t) => {
  const entry = makeEntry(recognize('工资卡转入微信钱包10元', now), 'transfer-id-123', now);
  const raw = 'https://private.example secret=private-secret signature=private-signature Cookie=private-cookie password=private-password token=private-token';
  const cases = [
    { fetch: async () => { throw new Error(raw); }, code: 'CLOUD_FETCH_ERROR' },
    { fetch: async () => Response.json({ ok: false, error: 'BRIDGE_REMOTE_NOT_FOUND' }, { status: 502 }), code: 'BRIDGE_REMOTE_NOT_FOUND' },
    { fetch: async () => Response.json({ ok: false, error: raw }, { status: 502 }), code: 'SYNC_FAILED' },
    { fetch: async () => new Response(raw, { status: 500 }), code: 'CLOUD_HTTP_ERROR' },
  ];
  for (const c of cases) {
    t.mock.method(globalThis, 'fetch', c.fetch);
    await assert.rejects(voidLedgerEntry(entry), { message: c.code });
    t.mock.restoreAll();
  }
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ ok: true, voided: true }); });
  await assert.rejects(voidLedgerEntry({ ...entry, account: '' }), { message: 'INVALID_LEDGER_ENTRY' });
  assert.equal(calls, 0);
});

test('cloud success and receipt retry results are unchanged', async (t) => {
  const entry = makeEntry(recognize('微信支付午饭25元', now), 'stable-id-123', now);
  for (const receiptSent of [true, false]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, receiptSent, ...(receiptSent ? {} : { error: 'RECEIPT_FAILED' }) }, { status: receiptSent ? 200 : 202 }));
    assert.deepEqual(await syncLedgerEntry(entry), { receiptSent });
    t.mock.restoreAll();
  }
  assert.equal(syncErrorLabel('表格已同步，回执邮件待重试'), '同步失败 · 表格已同步，回执邮件待重试');
});


test('cloud distinguishes transport, HTML/HTTP and invalid success responses without leaking context', async (t) => {
  const entry = makeEntry(recognize('工资卡转入微信钱包10元', now), 'transfer-id-123', now);
  const raw = 'https://private.example secret=mock-secret signature=mock-signature cookie=mock-cookie token=mock-token';
  const cases = [
    { fetch: async () => { throw new Error(raw); }, code: 'CLOUD_FETCH_ERROR' },
    { fetch: async () => new Response(raw, { status: 500 }), code: 'CLOUD_HTTP_ERROR' },
    { fetch: async () => new Response(raw, { status: 200 }), code: 'CLOUD_JSON_ERROR' },
    { fetch: async () => Response.json({ ok: false }, { status: 503 }), code: 'CLOUD_HTTP_ERROR' },
    ...[null, {}, [], 1, 'unsafe text', { ok: 'true' }].map(value => ({ fetch: async () => Response.json(value), code: 'CLOUD_RESPONSE_ERROR' })),
    { fetch: async () => Response.json({ ok: false, error: 'BRIDGE_REMOTE_INVALID_SIGNATURE', stack: raw }, { status: 502 }), code: 'BRIDGE_REMOTE_INVALID_SIGNATURE' },
  ];
  for (const c of cases) {
    t.mock.method(globalThis, 'fetch', c.fetch);
    await assert.rejects(syncLedgerEntry(entry), { message: c.code });
    t.mock.restoreAll();
  }
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ ok: true }); });
  await assert.rejects(syncLedgerEntry({ ...entry, account: '' }), { message: 'INVALID_LEDGER_ENTRY' });
  assert.equal(calls, 0);
});

test('fetchLedgerRows returns validated 9-column rows and passes since', async (t) => {
  const rows = [
    ['2026-11-29', '支出', '', '11', '建设银行（京）工资卡', '拉面夜宵', '', '', '2026-11-29 22:29:18'],
    ['2026-11-28', '支出', '餐饮', '55', '建设银行（京）工资卡', '源麦甜千层蛋糕', '', '', '2026-11-28 16:28:24'],
  ];
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return Response.json({ ok: true, rows });
  });
  assert.deepEqual(await fetchLedgerRows('2026-11-01'), rows);
  assert.deepEqual(seen, ['/api/ledger/list?since=2026-11-01']);
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, rows: [] }));
  assert.deepEqual(await fetchLedgerRows(), []);
  t.mock.restoreAll();
});

test('fetchLedgerRows rejects malformed rows and transport failures', async (t) => {
  const bad = [
    { rows: null },
    { rows: {} },
    { rows: [['2026-11-29', '支出']] },
    { rows: [['2026-11-29', '支出', '', '11', '工资卡', '拉面', '', '', 123]] },
    { rows: 'not-an-array' },
  ];
  for (const value of bad) {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, ...value }));
    await assert.rejects(fetchLedgerRows(), { message: 'CLOUD_RESPONSE_ERROR' });
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('down'); });
  await assert.rejects(fetchLedgerRows(), { message: 'CLOUD_FETCH_ERROR' });
  t.mock.restoreAll();
});

test('mergeLedgerRows imports new rows, skips exact matches, updates loose matches, skips bad rows', () => {
  const local = makeEntry(recognize('微信支付午饭25元', now), 'local-1', now);
  const synced = { ...makeEntry(recognize('工资卡买水6元', now), 'local-2', now), syncState: 'synced' as const };
  const rows = [
    ['2026-09-13', '支出', '', '25', '微信零钱', '微信支付午饭25元', '', '', '2026-09-13 08:00:00'],
    ['2026-09-13', '支出', '', '6', '工资卡', '买水（改）', '', '', '2026-09-13 08:00:00'],
    ['2026-09-13', '支出', '', '6', '工资卡', '买水（改）', '', '', '2026-09-13 08:00:00'],
    ['2026-09-13', '支出', '', '11', '工资卡', '拉面夜宵', '', '', '2026-09-13 22:29:18'],
    ['bad-date', '支出', '', '11', '工资卡', '坏行', '', '', '2026-09-13 22:29:18'],
    ['2026-09-13', '支出', '', 'not-a-number', '工资卡', '坏金额', '', '', '2026-09-13 22:29:18'],
  ] as const;
  const result = mergeLedgerRows([local, synced], rows as unknown as LedgerRow[]);
  // Row 1 exact-matches local-1 (all nine fields) → skipped, not imported.
  // Row 2 loosely matches synced local-2 (recordedAt+amount+account+date) → updated in place.
  // Row 3 is a duplicate of row 2 within the sheet → deduped.
  // Row 4 is new → imported. Rows 5-6 are unparseable → skipped.
  assert.equal(result.imported, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 2);
  assert.equal(result.next.length, 3);
  const updatedEntry = result.next.find(e => e.id === 'local-2');
  assert.equal(updatedEntry?.text, '买水（改）');
  const imported = result.next.filter(e => e.syncState === 'synced' && e.id !== 'local-2');
  assert.equal(imported.length, 1);
  assert.equal(imported[0].text, '拉面夜宵');
  assert.equal(imported[0].amountCents, 1100);
  assert.ok(imported.every(e => e.kind === 'ledger'));
});

test('ledgerRowMatches requires all nine fields to agree', () => {
  const entry = makeEntry(recognize('微信支付午饭25元', now), 'match-1', now);
  const row = ['2026-09-13', '支出', '', '25', '微信零钱', '微信支付午饭25元', '', '', '2026-09-13 08:00:00'] as const;
  assert.equal(ledgerRowMatches(entry, row as unknown as LedgerRow), true);
  // Category and note are not stored on the local entry, so a sheet row carrying
  // them (e.g. recorded via chat with category '餐饮') still exactly matches.
  assert.equal(ledgerRowMatches(entry, ['2026-09-13', '支出', '餐饮', '25', '微信零钱', '微信支付午饭25元', '备注', '', '2026-09-13 08:00:00'] as unknown as LedgerRow), true);
  assert.equal(ledgerRowMatches(entry, ['2026-09-13', '支出', '', '26', '微信零钱', '微信支付午饭25元', '', '', '2026-09-13 08:00:00'] as unknown as LedgerRow), false);
  assert.equal(ledgerRowMatches(entry, ['2026-09-13', '收入', '', '25', '微信零钱', '微信支付午饭25元', '', '', '2026-09-13 08:00:00'] as unknown as LedgerRow), false);
  assert.equal(ledgerRowMatches(entry, ['2026-09-13', '支出', '', '25', '微信零钱', '微信支付午饭25元', '', '', '2026-09-13 08:00:01'] as unknown as LedgerRow), false);
});

test('ledger collisions survive either order, partial pulls and replay', () => {
  const a: LedgerRow = ['2026-09-13', '支出', '', '6', '工资卡', '甲', '', '', '2026-09-13 08:00:00'];
  const b: LedgerRow = [...a];
  b[5] = '乙';
  const first = mergeLedgerRows([], [a]).next;
  for (const rows of [[a, b], [b, a]]) {
    for (const seed of [[], first]) {
      const result = mergeLedgerRows(seed, rows);
      assert.deepEqual(result.next.map(e => e.text).sort(), ['乙', '甲']);
      assert.equal(result.updated, 0);
      if (seed.length) assert.equal(result.next[0].id, first[0].id);
      assert.deepEqual(mergeLedgerRows(result.next, [b, a]).next, result.next);
      const edited: LedgerRow = [...a];
      edited[5] = '丙';
      assert.equal(mergeLedgerRows(result.next, [edited]).imported, 1);
    }
  }
  const income: LedgerRow = [...a];
  income[1] = '收入';
  assert.equal(mergeLedgerRows(first, [income]).imported, 1);
});
