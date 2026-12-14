import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { businessDate, parseOffsetSeconds, mergeSegments } from '../functions/api/fanear/transcribe-commit.ts';

describe('businessDate', () => {
  test('04:00 Asia/Shanghai stays same day', () => {
    assert.equal(businessDate('2026-12-14T04:00:00+08:00'), '2026-12-14');
  });
  test('03:59 Asia/Shanghai rolls to previous day', () => {
    assert.equal(businessDate('2026-12-14T03:59:59+08:00'), '2026-12-13');
  });
  test('exactly 04:00 boundary', () => {
    assert.equal(businessDate('2026-12-14T04:00:00.000+08:00'), '2026-12-14');
    assert.equal(businessDate('2026-12-14T03:59:59.999+08:00'), '2026-12-13');
  });
  test('cross month', () => {
    assert.equal(businessDate('2026-03-01T03:59:00+08:00'), '2026-02-28');
    assert.equal(businessDate('2024-03-01T03:59:00+08:00'), '2024-02-29');
  });
  test('cross year', () => {
    assert.equal(businessDate('2026-01-01T03:59:00+08:00'), '2025-12-31');
  });
  test('midnight is before cut', () => {
    assert.equal(businessDate('2026-12-14T00:00:00+08:00'), '2026-12-13');
  });
  test('invalid ISO throws', () => {
    assert.throws(() => businessDate('not-a-date'), /Invalid ISO/);
  });
});

describe('parseOffsetSeconds', () => {
  test('plain number and with s', () => {
    assert.equal(parseOffsetSeconds('1.5'), 1.5);
    assert.equal(parseOffsetSeconds('1.5s'), 1.5);
    assert.equal(parseOffsetSeconds('1.5S'), 1.5);
  });
  test('signed and zero', () => {
    assert.equal(parseOffsetSeconds('+2.25s'), 2.25);
    assert.equal(parseOffsetSeconds('-0.5'), -0.5);
    assert.equal(parseOffsetSeconds('0s'), 0);
  });
  test('whitespace and empty', () => {
    assert.equal(parseOffsetSeconds('  3.14s  '), 3.14);
    assert.equal(parseOffsetSeconds(''), 0);
    assert.equal(parseOffsetSeconds('   '), 0);
  });
  test('invalid returns 0', () => {
    assert.equal(parseOffsetSeconds('abc'), 0);
    assert.equal(parseOffsetSeconds('1.2.3'), 0);
    assert.equal(parseOffsetSeconds(undefined), 0);
    assert.equal(parseOffsetSeconds('1s extra'), 0);
  });
});

describe('mergeSegments', () => {
  test('sorts by index and joins non-empty transcripts', () => {
    const result = mergeSegments([
      { index: 2, transcript: 'third' },
      { index: 0, transcript: 'first' },
      { index: 1, transcript: 'second' },
    ]);
    assert.equal(result.transcript, 'first\nsecond\nthird');
  });
  test('skips empty / whitespace-only transcripts', () => {
    const result = mergeSegments([
      { index: 0, transcript: 'keep' },
      { index: 1, transcript: '   ' },
      { index: 2, transcript: '', empty: true },
      { index: 3, transcript: 'also keep' },
    ]);
    assert.equal(result.transcript, 'keep\nalso keep');
  });
  test('global_start_s = index * 480 + parseOffset', () => {
    const result = mergeSegments([
      { index: 1, transcript: 'seg1', words: [
        { text: 'a', start_offset: '10s' },
        { text: 'b', start_offset: '20.5' },
      ] },
      { index: 0, transcript: 'seg0', words: [{ text: 'x', start_offset: '5s' }] },
    ]);
    assert.equal(result.words.length, 3);
    assert.equal(result.words[0].segment_index, 0);
    assert.equal(result.words[0].global_start_s, 5);
    assert.equal(result.words[1].segment_index, 1);
    assert.equal(result.words[1].global_start_s, 490);
    assert.equal(result.words[2].global_start_s, 500.5);
  });
  test('empty segments still contribute words', () => {
    const result = mergeSegments([
      { index: 0, transcript: '', words: [{ text: 'silent', start_offset: '100s' }] },
      { index: 1, transcript: 'spoken', words: [{ text: 'word', start_offset: '0s' }] },
    ]);
    assert.equal(result.transcript, 'spoken');
    assert.equal(result.words.length, 2);
    assert.equal(result.words[0].global_start_s, 100);
    assert.equal(result.words[1].global_start_s, 480);
  });
  test('non-object words ignored', () => {
    const result = mergeSegments([
      { index: 0, transcript: 'ok', words: [null, 'bad', { text: 'good', start_offset: '1s' }, { no_offset: true }] },
    ]);
    assert.equal(result.words.length, 2);
    assert.equal(result.words[0].global_start_s, 1);
    assert.equal(result.words[1].global_start_s, 0);
  });
  test('empty input', () => {
    const result = mergeSegments([]);
    assert.equal(result.transcript, '');
    assert.deepEqual(result.words, []);
  });
});
