import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupWordsToSegments, initialSlicePlan, mergeSliceTexts, mimeFromFilename, sliceInteractionPayload, splitSlice, transcriptionConfigForAttempt } from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';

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

test('initialSlicePlan defaults to 3x300s', () => {
  assert.deepEqual(initialSlicePlan(), [
    { start: 0, end: 300 },
    { start: 300, end: 600 },
    { start: 600, end: 900 },
  ]);
});

test('splitSlice halves down to min slice', () => {
  assert.deepEqual(splitSlice({ start: 0, end: 300 }), [
    { start: 0, end: 150 },
    { start: 150, end: 300 },
  ]);
  assert.deepEqual(splitSlice({ start: 150, end: 300 }), [
    { start: 150, end: 225 },
    { start: 225, end: 300 },
  ]);
  assert.equal(splitSlice({ start: 0, end: 75 }), null);
});

test('sliceInteractionPayload uses static offsets verbatim', () => {
  const p = sliceInteractionPayload('https://example/file', 'audio/mp4', { start: 300, end: 600 }) as any;
  assert.equal(p.background, true);
  assert.deepEqual(p.input[0].processing, { type: 'static', start_offset: '300s', end_offset: '600s' });
  assert.deepEqual(p.generation_config.transcription_config.mode, { type: 'verbatim' });
});

test('mergeSliceTexts joins non-empty', () => {
  assert.equal(mergeSliceTexts([' 甲 ', '', '乙']), '甲\n乙');
});
