import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeLedgerRows } from '../src/sync.ts';
import { fetchLedgerRows, ledgerPayload } from '../src/cloud.ts';
import { onRequestGet as listLedger } from '../functions/api/ledger/list.ts';
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { canonicalLedger, canonicalMessage, signBridge } from '../functions/_lib/bridge.ts';
import { ledgerRow, validateLedgerPayload } from '../functions/_lib/ledger.ts';
import type { LedgerPayload } from '../functions/_lib/ledger.ts';
import { onRequestPost as writeLedger } from '../functions/api/ledger.ts';
import type { Env } from '../functions/_lib/types.ts';

const source = await readFile(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
const secret = 'mock-only-shared-secret-at-least-32-characters';
const transfer: LedgerPayload = { id: 'isolated-transfer-123', date: '2026-10-04', type: '转账', category: '', amountCents: 1000, account: '工资卡', content: '工资卡转入微信钱包10元', note: '', counterpartyAccount: '微信零钱', recordedAt: '2026-10-04T05:26:00.000Z' };
const samples: LedgerPayload[] = [transfer, { ...transfer, id: 'isolated-income-123', type: '收入', counterpartyAccount: '' }, { ...transfer, id: 'isolated-expense-123', type: '支出', counterpartyAccount: '' }];
const sensitive = 'https://private.example mock-secret mock-signature mock-cookie mock-token mock-owner-password mock-spreadsheet-id mock-receipt-email';

function script(overrides: { properties?: Record<string, string>; missingSheet?: boolean; mailFailsOnce?: boolean; failure?: unknown } = {}) {
  const properties = new Map(Object.entries({ DUANOS_BRIDGE_SECRET: secret, SPREADSHEET_ID: 'mock-spreadsheet-id', RECEIPT_EMAIL: 'mock-receipt-email', ...overrides.properties }));
  const rows: unknown[][] = []; const mails: unknown[][] = []; const logs: unknown[][] = []; const signedMessages: string[] = [];
  let failures = overrides.mailFailsOnce ? 1 : 0;
  const context = vm.createContext({
    console: { error: (...args: unknown[]) => logs.push(args) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput(text: string) { return { text, setMimeType() { return this; } }; } },
    PropertiesService: { getScriptProperties() { if (overrides.failure !== undefined) throw overrides.failure; return { getProperty(key: string) { return properties.get(key) ?? null; }, setProperty(key: string, value: string) { properties.set(key, value); } }; } },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest(_algorithm: string, data: string) { return [...createHash('sha256').update(data).digest()]; },
      newBlob(data: string | number[]) {
        const bytes = typeof data === 'string' ? [...Buffer.from(data, 'utf8')] : [...data];
        return { getBytes() { return bytes; } };
      },
      computeHmacSha256Signature(message: string | number[], key: string | number[]) {
        const msgBytes = typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
        const keyBytes = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key);
        signedMessages.push(msgBytes.toString('utf8'));
        // The fixed signature_ passes explicit UTF-8 bytes; model its Byte[] input.
        return [...createHmac('sha256', keyBytes).update(msgBytes).digest()].map(b => b > 127 ? b - 256 : b);
      },
      base64EncodeWebSafe(bytes: number[]) { return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'); },
      formatDate(date: Date, _timezone: string, format: string) { const text = new Date(date.getTime() + 8 * 3600_000).toISOString().replace('T', ' ').slice(0, 19); return format === 'yyyy-MM-dd' ? text.slice(0, 10) : text; },
    },
    LockService: { getScriptLock() { return { waitLock() {}, releaseLock() {} }; } },
    SpreadsheetApp: { openById(id: string) { assert.equal(id, 'mock-spreadsheet-id'); return { getSheetByName(name: string) { assert.equal(name, '记账流水'); if (overrides.missingSheet) return null; return { appendRow(row: unknown[]) { rows.push(Array.from(row)); }, getLastRow() { let n = rows.length; while (n > 0 && rows[n - 1].every(c => c === '' || c === null || c === undefined)) n--; return n; }, getRange(row: number, col: number, numRows: number, numCols: number) { return { getValues() { return rows.slice(row - 1, row - 1 + numRows).map(r => Array.from({ length: numCols }, (_, i) => r[col - 1 + i] ?? '')); }, clearContent() { for (let i = row - 1; i < row - 1 + numRows; i++) { if (rows[i]) rows[i] = Array(9).fill(''); } } }; } }; } }; } },
    MailApp: { sendEmail(...args: unknown[]) { if (failures-- > 0) throw new Error(sensitive); mails.push(args); } },
  });
  vm.runInContext(source, context);
  function evaluate(expression: string, input: unknown) { context.input = input; return vm.runInContext(expression, context); }
  function post(input: unknown): { ok: boolean; error?: string; duplicate?: boolean } { return JSON.parse(evaluate('doPost({postData:{contents:JSON.stringify(input)}}).text', input)); }
  return { context, evaluate, post, properties, rows, mails, logs, signedMessages };
}

async function request(p: LedgerPayload = transfer, action: 'ledger.append' | 'ledger.receipt' | 'ledger.void' = 'ledger.append', timestamp = Date.now()) {
  return { timestamp, requestId: p.id, action, payload: p, signature: await signBridge(secret, canonicalMessage(timestamp, p.id, action, p)) };
}

test('Cloudflare and Apps Script canonical payload/message/UTF-8 HMAC agree across ledger types and actions', async () => {
  const remote = script();
  const unicode = { ...transfer, content: '工资卡转入微信钱包10元 “核对” 😀\n\t"\\', note: '备注：é\u2028' };
  for (const p of [...samples, unicode]) {
    // Request key order and unused properties must not affect canonical signing.
    const reordered = Object.fromEntries(Object.entries({ ...p, extra: 'ignored' }).reverse()) as unknown as LedgerPayload;
    assert.equal(remote.evaluate('canonicalPayload_(input)', reordered), canonicalLedger(p));
    assert.equal(remote.evaluate('validPayload_(input, input.id)', p), true);
    assert.deepEqual(validateLedgerPayload(p), p);
    assert.deepEqual(JSON.parse(JSON.stringify(remote.evaluate('ledgerRow_(input)', p))), ledgerRow(p));
    for (const action of ['ledger.append', 'ledger.receipt'] as const) {
      const signed = await request(reordered, action, 1791091560000);
      const message = canonicalMessage(signed.timestamp, p.id, action, p);
      assert.equal(remote.evaluate('canonicalMessage_(input)', signed), message);
      const signature = remote.evaluate('signature_(input.secret, input.message)', { secret, message });
      assert.equal(signature, signed.signature);
      assert.equal(signature, createHmac('sha256', secret).update(message, 'utf8').digest('base64url'));
      assert.match(signature, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(remote.signedMessages.at(-1), message);
    }
  }
});

test('ledger.void clears only the newest matching row and is idempotent', async () => {
  const remote = script();
  const first = await request({ ...transfer, id: 'void-first-123' }, 'ledger.append');
  const second = await request({ ...transfer, id: 'void-second-123' }, 'ledger.append');
  assert.deepEqual(remote.post(first), { ok: true, duplicate: false });
  assert.deepEqual(remote.post(second), { ok: true, duplicate: false });
  assert.equal(remote.rows.length, 2);
  // Both rows hold identical content; the newest one goes first.
  const voidSecond = await request({ ...transfer, id: 'void-second-123' }, 'ledger.void');
  assert.deepEqual(remote.post(voidSecond), { ok: true, duplicate: false, voided: true, row: 2 });
  assert.deepEqual(remote.rows[1], Array(9).fill(''));
  assert.deepEqual(remote.rows[0], ledgerRow(transfer));
  assert.deepEqual(remote.post(voidSecond), { ok: true, duplicate: true });
  assert.deepEqual(remote.rows[1], Array(9).fill(''));
  const voidFirst = await request({ ...transfer, id: 'void-first-123' }, 'ledger.void');
  assert.deepEqual(remote.post(voidFirst), { ok: true, duplicate: false, voided: true, row: 1 });
  assert.deepEqual(remote.rows[0], Array(9).fill(''));
  // Never appended: nothing to void.
  const neverWritten = await request({ ...transfer, id: 'void-never-123' }, 'ledger.void');
  assert.deepEqual(remote.post(neverWritten), { ok: false, error: 'NOT_FOUND' });
});

test('ledger.void reports NOT_FOUND when the row is already gone, and matches numeric amounts and Date cells', async () => {
  const orphan = script({ properties: { ['ledger:orphan-123']: 'complete' } });
  const voidOrphan = await request({ ...transfer, id: 'orphan-123' }, 'ledger.void');
  assert.deepEqual(orphan.post(voidOrphan), { ok: false, error: 'NOT_FOUND' });
  const remote = script();
  const appended = await request(transfer, 'ledger.append');
  assert.deepEqual(remote.post(appended), { ok: true, duplicate: false });
  // Simulate Sheets returning the amount as a number and recordedAt as a Date.
  // The Date must be created inside the vm realm for `instanceof Date` to hold.
  remote.rows[0][3] = 10;
  remote.evaluate('input[0][8] = new Date("2026-10-04T13:26:00+08:00")', remote.rows);
  const voided = await request(transfer, 'ledger.void');
  assert.deepEqual(remote.post(voided), { ok: true, duplicate: false, voided: true, row: 1 });
  assert.deepEqual(remote.rows[0], Array(9).fill(''));
});

test('ledger.void matches a date-typed first column returned as a Date', async () => {
  const remote = script();
  const appended = await request(transfer, 'ledger.append');
  assert.deepEqual(remote.post(appended), { ok: true, duplicate: false });
  // Sheets stores column A as a date: getValues() returns a midnight Date,
  // while ledgerRow_ expects the plain 'yyyy-MM-dd' string.
  // The Date must be created inside the vm realm for `instanceof Date` to hold.
  remote.evaluate('input[0][0] = new Date("2026-10-04T00:00:00+08:00")', remote.rows);
  const voided = await request(transfer, 'ledger.void');
  assert.deepEqual(remote.post(voided), { ok: true, duplicate: false, voided: true, row: 1 });
  assert.deepEqual(remote.rows[0], Array(9).fill(''));
});

test('Apps Script returns only fixed safe rejection codes and never writes for rejected requests', async () => {
  const valid = await request();
  const cases: Array<{ options?: Parameters<typeof script>[0]; input: unknown; code: string }> = [
    { options: { properties: { DUANOS_BRIDGE_SECRET: '' } }, input: valid, code: 'NOT_CONFIGURED' },
    { input: { ...valid, timestamp: Date.now() - 300_001 }, code: 'STALE_REQUEST' },
    { input: { ...valid, timestamp: Date.now() + 600_000 }, code: 'STALE_REQUEST' },
    { input: { ...valid, action: 'unknown' }, code: 'INVALID_REQUEST' },
    { input: { ...valid, requestId: 'invalid!id' }, code: 'INVALID_REQUEST' },
    { input: { ...valid, payload: { ...transfer, amountCents: 0 } }, code: 'INVALID_REQUEST' },
    { input: { ...valid, payload: { ...transfer, counterpartyAccount: '' } }, code: 'INVALID_REQUEST' },
    { input: { ...valid, signature: sensitive }, code: 'INVALID_SIGNATURE' },
    { options: { properties: { SPREADSHEET_ID: '' } }, input: valid, code: 'NOT_CONFIGURED' },
    { options: { missingSheet: true }, input: valid, code: 'LEDGER_SHEET_NOT_FOUND' },
    { input: await request(transfer, 'ledger.receipt'), code: 'SHEET_NOT_WRITTEN' },
    { options: { properties: { RECEIPT_EMAIL: '', ['ledger:' + transfer.id]: 'sheet_written' } }, input: await request(transfer, 'ledger.receipt'), code: 'NOT_CONFIGURED' },
    ...[new Error(sensitive), sensitive, { message: ['INVALID_SIGNATURE'] }, { message: 'INVALID_SIGNATURE ' + sensitive }, { message: '__proto__' }].map(failure => ({ options: { failure }, input: valid, code: 'BRIDGE_REQUEST_FAILED' })),
  ];
  for (const c of cases) {
    const remote = script(c.options);
    assert.deepEqual(remote.post(c.input), { ok: false, error: c.code });
    assert.deepEqual(remote.logs, [['Bridge request failed: %s', c.code]]);
    assert.equal(remote.rows.length, 0); assert.equal(remote.mails.length, 0);
    assert.equal(remote.properties.get('ledger:' + transfer.id), c.options?.properties?.['ledger:' + transfer.id]);
  }
});

test('signature rejects padding, a different shared secret, and changes to every signed field', async () => {
  const signed = await request();
  const changes = [
    { ...signed, signature: signed.signature + '=' },
    { ...signed, signature: await signBridge(secret + '-different', canonicalMessage(signed.timestamp, transfer.id, 'ledger.append', transfer)) },
    { ...signed, timestamp: signed.timestamp - 1000 },
    { ...signed, action: 'ledger.receipt' },
    { ...signed, requestId: 'changed-transfer-123', payload: { ...transfer, id: 'changed-transfer-123' } },
    ...Object.entries({ date: '2026-10-03', type: '支出', category: 'other', amountCents: 1001, account: '银行卡', content: 'different content', note: 'different note', counterpartyAccount: '支付宝', recordedAt: '2026-10-04T05:26:01.000Z' }).map(([key, value]) => ({ ...signed, payload: { ...transfer, [key]: value } })),
  ];
  for (const changed of changes) {
    const remote = script();
    assert.deepEqual(remote.post(changed), { ok: false, error: 'INVALID_SIGNATURE' });
    assert.equal(remote.rows.length, 0); assert.equal(remote.mails.length, 0);
  }
});

test('full mocked Cloudflare → Apps Script flow preserves append and receipt idempotency for transfer/income/expense', async (t) => {
  for (const p of samples) await t.test(p.type, async (st) => {
    const remote = script({ mailFailsOnce: true });
    const kv = new Map<string, string>();
    const sessionId = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN';
    kv.set('session:' + sessionId, JSON.stringify({ createdAt: Date.now(), expiresAt: Date.now() + 3600_000 }));
    const env: Env = { DUANOS_KV: { async get(k) { return kv.get(k) ?? null; }, async put(k, v) { kv.set(k, v); }, async delete(k) { kv.delete(k); } }, APPS_SCRIPT_SHARED_SECRET: secret, APPS_SCRIPT_WEB_APP_URL: 'https://script.google.com/macros/s/mock-only/exec', DUANOS_OWNER_PASSWORD_HASH: '' };
    const actions: string[] = [];
    st.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)); actions.push(body.action);
      return Response.json(remote.post(body));
    });
    const api = () => writeLedger({ env, request: new Request('https://mock.example/api/ledger', { method: 'POST', headers: { Origin: 'https://mock.example', Cookie: '__Host-duanos_session=' + sessionId, 'Content-Type': 'application/json' }, body: JSON.stringify(p) }) });
    try {
      const first = await api(); assert.equal(first.status, 202);
      assert.deepEqual(await first.json(), { ok: true, duplicate: false, receiptSent: false, error: 'RECEIPT_FAILED' });
      assert.equal(kv.get('ledger:' + p.id), 'sheet_written');
      assert.equal(remote.properties.get('ledger:' + p.id), 'sheet_written');
      assert.equal(remote.rows.length, 1); assert.equal(remote.mails.length, 0);
      const retry = await api(); assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), { ok: true, duplicate: true, receiptSent: true });
      assert.equal(kv.get('ledger:' + p.id), 'complete');
      await api(); assert.deepEqual(actions, ['ledger.append', 'ledger.receipt', 'ledger.receipt']);
      // Simulate missing local KV confirmation; remote state still prevents duplicate writes/mail.
      kv.delete('ledger:' + p.id); await api();
      assert.equal(remote.rows.length, 1); assert.equal(remote.mails.length, 1);
      assert.equal(remote.properties.get('ledger:' + p.id), 'complete');
      assert.deepEqual(remote.rows[0], ledgerRow(p));
      if (p.type === '转账') assert.match(String(remote.mails[0][2]), /工资卡 → 微信零钱/);
      assert.deepEqual(remote.logs, [['Bridge request failed: %s', 'BRIDGE_REQUEST_FAILED']]);
    } finally { st.mock.restoreAll(); }
  });
});

test('repository manifest preserves existing Web App identity/access and OAuth scopes', async () => {
  const manifest = JSON.parse(await readFile(new URL('../apps-script/appsscript.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.webapp, { executeAs: 'USER_DEPLOYING', access: 'ANYONE_ANONYMOUS' });
  assert.deepEqual(manifest.oauthScopes, ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/script.send_mail']);
});

test('lost KV writes and concurrent retries never repeat remote append/mail or hide a confirmed outcome', async (t) => {
  for (const p of samples) await t.test(p.type, async st => {
    const remote = script({ mailFailsOnce: true });
    const sessionId = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN';
    const logs: unknown[][] = []; const actions: string[] = [];
    const env: Env = {
      DUANOS_KV: {
        async get(key) { return key.startsWith('session:') ? JSON.stringify({ createdAt: Date.now(), expiresAt: Date.now() + 3600_000 }) : null; },
        async put() { throw new Error(sensitive); },
        async delete() { throw new Error('unexpected cleanup'); },
      },
      APPS_SCRIPT_SHARED_SECRET: secret, APPS_SCRIPT_WEB_APP_URL: 'https://script.google.com/macros/s/mock-only/exec', DUANOS_OWNER_PASSWORD_HASH: '',
    };
    st.mock.method(console, 'error', (...args: unknown[]) => { logs.push(args); });
    st.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => { const body = JSON.parse(String(init?.body)); actions.push(body.action); return Response.json(remote.post(body)); });
    const api = () => writeLedger({ env, request: new Request('https://mock.example/api/ledger', { method: 'POST', headers: { Origin: 'https://mock.example', Cookie: '__Host-duanos_session=' + sessionId }, body: JSON.stringify(p) }) });
    try {
      const pending = await api(); assert.equal(pending.status, 202);
      assert.deepEqual(await pending.json(), { ok: true, duplicate: false, receiptSent: false, error: 'RECEIPT_FAILED' });
      assert.equal(remote.rows.length, 1); assert.equal(remote.mails.length, 0);
      for (const response of await Promise.all([api(), api()])) {
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ok: true, duplicate: false, receiptSent: true });
      }
      assert.equal(remote.rows.length, 1); assert.equal(remote.mails.length, 1);
      assert.equal(remote.properties.get('ledger:' + p.id), 'complete');
      assert.deepEqual(actions, ['ledger.append', 'ledger.receipt', 'ledger.append', 'ledger.append', 'ledger.receipt', 'ledger.receipt']);
      assert.deepEqual(logs, Array.from({ length: 3 }, () => ['LEDGER_STATE_WRITE_ERROR']));
    } finally { st.mock.restoreAll(); }
  });
});

test('ledger.list canonical payload agrees between Cloudflare and Apps Script', async () => {
  const { canonicalLedgerList } = await import('../functions/_lib/bridge.ts');
  const remote = script();
  for (const since of ['2026-11-01', '2026-01-01', '2026-11-29']) {
    assert.equal(remote.evaluate('canonicalPayload_(input, "ledger.list")', { since }), canonicalLedgerList({ since }));
    assert.equal(remote.evaluate('validListPayload_(input, input.requestId)', { since, requestId: 'list-request-123' }), true);
  }
  assert.equal(remote.evaluate('validListPayload_(input, input.requestId)', { since: '2026-13-01', requestId: 'list-request-123' }), false);
  assert.equal(remote.evaluate('validListPayload_(input, input.requestId)', { since: 'not-a-date', requestId: 'list-request-123' }), false);
  assert.equal(remote.evaluate('validListPayload_(input, input.requestId)', { since: '2026-11-01', requestId: 'bad!id' }), false);
});

test('ledger.list returns sheet rows, skipping the header and empty rows, formatting date cells', async () => {
  const remote = script();
  // Seed the sheet: header + 3 data rows + an empty gap row + 1 more data row.
  remote.rows.push(['日期', '类型', '分类', '金额', '账户', '内容', '备注', '对方账户', '记录时间']);
  remote.rows.push(['2026-11-27', '支出', '', '30', '微信零钱', '午饭', '', '', '2026-11-27 22:50:30']);
  remote.rows.push(['2026-11-28', '支出', '餐饮', '55', '工资卡', '源麦甜千层蛋糕', '', '', '2026-11-28 16:28:24']);
  remote.rows.push(['2026-11-29', '支出', '', '11', '工资卡', '拉面夜宵', '', '', '2026-11-29 22:29:18']);
  remote.rows.push(Array(9).fill(''));
  remote.rows.push(['2026-11-29', '支出', '', '5', '信用卡', '早饭', '', '', '2026-11-29 08:06:31']);
  // Column A is date-typed: getValues() returns a midnight Date.
  remote.evaluate('input[1][0] = new Date("2026-11-27T00:00:00+08:00")', remote.rows);
  const signed = { timestamp: Date.now(), requestId: 'list-request-123', action: 'ledger.list', payload: { since: '2026-11-01' }, signature: await signBridge(secret, canonicalMessage(Date.now(), 'list-request-123', 'ledger.list', { since: '2026-11-01' })) };
  // Re-sign with the exact timestamp used in the request.
  const fixed = { ...signed, signature: await signBridge(secret, canonicalMessage(signed.timestamp, 'list-request-123', 'ledger.list', { since: '2026-11-01' })) };
  const result = remote.post(fixed) as { ok: boolean; rows?: unknown[][] };
  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [
    ['2026-11-27', '支出', '', '30', '微信零钱', '午饭', '', '', '2026-11-27 22:50:30'],
    ['2026-11-28', '支出', '餐饮', '55', '工资卡', '源麦甜千层蛋糕', '', '', '2026-11-28 16:28:24'],
    ['2026-11-29', '支出', '', '11', '工资卡', '拉面夜宵', '', '', '2026-11-29 22:29:18'],
    ['2026-11-29', '支出', '', '5', '信用卡', '早饭', '', '', '2026-11-29 08:06:31'],
  ]);
  // since filters out older rows.
  const sinceLate = { timestamp: Date.now(), requestId: 'list-request-456', action: 'ledger.list', payload: { since: '2026-11-29' }, signature: '' };
  sinceLate.signature = await signBridge(secret, canonicalMessage(sinceLate.timestamp, 'list-request-456', 'ledger.list', { since: '2026-11-29' }));
  const filtered = remote.post(sinceLate) as { ok: boolean; rows?: unknown[][] };
  assert.equal(filtered.ok, true);
  assert.equal(filtered.rows?.length, 2);
});

for (const stage of ['sheet_written', 'complete']) {
  test('lost property write after ' + stage + ' never repeats the effect', async t => {
    const remote = script();
    const append = await request();
    const mail = await request(transfer, 'ledger.receipt');
    if (stage === 'complete') assert.equal(remote.post(append).ok, true);
    const original = remote.properties.set.bind(remote.properties);
    let injected = false;
    t.mock.method(remote.properties, 'set', (key: string, value: string) => {
      if (!injected && value === stage) {
        injected = true;
        throw new Error('simulated property write loss');
      }
      return original(key, value);
    });
    const op = stage === 'complete' ? mail : append;
    const first = remote.post(op);
    assert.equal(injected, true);
    assert.equal(first.ok, false);
    const retry = remote.post(op);
    assert.equal(remote.rows.length, 1);
    assert.equal(remote.mails.length, stage === 'complete' ? 1 : 0);
    if (stage === 'complete') assert.equal(retry.ok, false);
    else assert.deepEqual(retry, { ok: true, duplicate: true });
  });
}

test('unresolved append or mail intent never reports a successful side effect', async () => {
  const key = 'ledger:' + transfer.id;
  const remote = script();
  remote.properties.set(key, 'appending:1');
  assert.equal(remote.post(await request()).ok, false);
  assert.equal(remote.rows.length, 0);
  remote.properties.set(key, 'sending');
  assert.equal(remote.post(await request(transfer, 'ledger.receipt')).ok, false);
  assert.equal(remote.mails.length, 0);
});

test('second device obtains original ID only for a uniquely indexed row through the list endpoint', async t => {
  const remote = script();
  remote.rows.push(['header']);
  assert.equal(remote.post(await request(transfer, 'ledger.append')).ok, true);
  const origin = 'https://mock.example';
  const env: Env = {
    DUANOS_KV: {
      get: async () => JSON.stringify({ expiresAt: Date.now() + 60000 }),
      put: async () => {}, delete: async () => { throw new Error('unexpected delete'); },
    },
    APPS_SCRIPT_SHARED_SECRET: secret,
    APPS_SCRIPT_WEB_APP_URL: 'https://script.google.com/macros/s/mock-only/exec',
    DUANOS_OWNER_PASSWORD_HASH: '',
  };
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).startsWith('/api/ledger/list')) {
      return listLedger({ env, request: new Request(origin + String(url), {
        headers: { origin, cookie: '__Host-duanos_session=' + 'x'.repeat(48) },
      }) });
    }
    const body = JSON.parse(String(init?.body));
    assert.equal(body.action, 'ledger.list');
    return Response.json(remote.post(body));
  });
  const rows = await fetchLedgerRows('2026-01-01');
  const imported = mergeLedgerRows([], rows, () => 'local-random').next;
  assert.equal(imported.length, 1);
  const payload = ledgerPayload(imported[0]);
  assert.equal(payload.id, transfer.id);
  assert.equal(remote.properties.get('ledger:' + payload.id), 'sheet_written');
  const legacy = [{ ...imported[0], id: 'local-random' }];
  assert.equal(mergeLedgerRows(legacy, rows).next[0].id, transfer.id);
  remote.rows.push([...remote.rows[1]]);
  const ambiguous = await fetchLedgerRows('2026-01-01');
  assert.equal(ambiguous.length, 2);
  assert.ok(ambiguous.every(r => !r.sourceId));
});
