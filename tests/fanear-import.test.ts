import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importKvKey, makeImportId } from '../functions/api/fanear/import.ts';

test('importKvKey format', () => {
  assert.equal(importKvKey('abc'), 'import:abc');
  assert.equal(importKvKey('imp-1700000000000-xyz123'), 'import:imp-1700000000000-xyz123');
  assert.equal(importKvKey(''), 'import:');
});

test('makeImportId format', () => {
  const id = makeImportId(1700000000000, 0.123456789);
  assert.match(id, /^imp-\d+-[0-9a-z]+$/);
  const [prefix, ts, rand] = id.split('-');
  assert.equal(prefix, 'imp');
  assert.equal(ts, '1700000000000');
  assert.ok(rand.length >= 1 && rand.length <= 6);
});

test('makeImportId uniqueness', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const id = makeImportId(Date.now() + i, Math.random());
    assert.equal(seen.has(id), false, `duplicate: ${id}`);
    seen.add(id);
  }
  assert.equal(seen.size, 2000);
});
