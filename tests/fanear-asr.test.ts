import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupWordsToSegments, mimeFromFilename, transcriptionConfigForAttempt } from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';

test('mimeFromFilename', () => {
  assert.equal(mimeFromFilename('a.m4a'), 'audio/mp4');
  assert.equal(mimeFromFilename('A.MP3'), 'audio/mpeg');
  assert.equal(mimeFromFilename('a.txt'), null);
  assert.equal(mimeFromFilename('noext'), null);
});

test('groupWordsToSegments gap and punctuation', () => {
  const segs = groupWordsToSegments([
    { text: '你好', start_offset: '0s', end_offset: '0.5s' },
    { text: '。', start_offset: '0.5s', end_offset: '0.6s' },
    { text: '第二句', start_offset: '3s', end_offset: '4s' },
    { text: '继续', start_offset: '4.2s', end_offset: '5s' },
  ]);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].text, '你好。');
  assert.equal(segs[1].start, 3);
  assert.equal(segs[1].end, 5);
  assert.equal(groupWordsToSegments([]).length, 0);
});

test('transcriptionConfigForAttempt downgrade tiers', () => {
  assert.deepEqual((transcriptionConfigForAttempt(1) as any).mode, { type: 'verbatim', timestamp_granularities: ['word'] });
  assert.deepEqual((transcriptionConfigForAttempt(2) as any).mode, { type: 'verbatim' });
  assert.equal((transcriptionConfigForAttempt(3) as any).mode, 'smart');
  assert.equal((transcriptionConfigForAttempt(4) as any).mode, 'smart');
});
