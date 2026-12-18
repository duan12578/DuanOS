import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asrHashKvKey, groupWordsToSegments, sha256Hex, initialSlicePlan, mergeSliceTexts, mimeFromFilename, sliceInteractionPayload, splitSlice, transcriptionConfigForAttempt } from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';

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
  assert.deepEqual(splitSlice({ start: 0, end: 75 }), [
    { start: 0, end: 37 },
    { start: 37, end: 75 },
  ]);
  assert.equal(splitSlice({ start: 0, end: 38 }), null);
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

// --- 短段切片修复：按容器实际时长切片 ---
import { probeAudioDurationSeconds } from '../functions/api/fanear/asr/v1/audio/transcriptions.ts';

function box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  return out;
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function mvhdV0(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(20);
  const dv = new DataView(body.buffer);
  dv.setUint32(12, timescale); dv.setUint32(16, duration);
  return box('mvhd', body);
}
function mvhdV1(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(32);
  const dv = new DataView(body.buffer);
  body[0] = 1;
  dv.setUint32(20, timescale); dv.setUint32(28, duration);
  return box('mvhd', body);
}

test('probeAudioDurationSeconds parses m4a mvhd v0 short tail', () => {
  const m4a = concat(box('ftyp', new TextEncoder().encode('M4A ')), box('moov', mvhdV0(1000, 10250)));
  assert.equal(probeAudioDurationSeconds(m4a, 'audio/mp4'), 10.25);
  assert.deepEqual(initialSlicePlan(probeAudioDurationSeconds(m4a, 'audio/mp4') ?? undefined),
    [{ start: 0, end: 10.25 }]);
});

test('probeAudioDurationSeconds parses mvhd v1 and 900s segment', () => {
  const m4a = box('moov', mvhdV1(600, 540000));
  assert.equal(probeAudioDurationSeconds(m4a, 'audio/mp4'), 900);
  assert.equal(initialSlicePlan(900).length, 3);
});

test('probeAudioDurationSeconds parses wav byte rate', () => {
  const fmt = new Uint8Array(16);
  const dv = new DataView(fmt.buffer);
  dv.setUint16(0, 1, true); dv.setUint16(2, 1, true);
  dv.setUint32(4, 16000, true); dv.setUint32(8, 32000, true); // byteRate
  const data = new Uint8Array(32000 * 10);
  const riffBody = concat(new TextEncoder().encode('WAVE'),
    (() => { const c = new Uint8Array(8 + 16); c.set(new TextEncoder().encode('fmt ')); new DataView(c.buffer).setUint32(4, 16, true); c.set(fmt, 8); return c; })(),
    (() => { const c = new Uint8Array(8 + data.length); c.set(new TextEncoder().encode('data')); new DataView(c.buffer).setUint32(4, data.length, true); c.set(data, 8); return c; })());
  const wav = new Uint8Array(8 + riffBody.length);
  wav.set(new TextEncoder().encode('RIFF'));
  new DataView(wav.buffer).setUint32(4, riffBody.length, true);
  wav.set(riffBody, 8);
  assert.equal(probeAudioDurationSeconds(wav, 'audio/wav'), 10);
});

test('probeAudioDurationSeconds returns null on garbage (fallback 900)', () => {
  assert.equal(probeAudioDurationSeconds(new Uint8Array([1, 2, 3]), 'audio/mp4'), null);
  assert.equal(probeAudioDurationSeconds(new Uint8Array(64), 'audio/wav'), null);
  assert.equal(initialSlicePlan(undefined).length, 3);
});

test('asrHashKvKey namespaces dedupe key', () => {
  assert.equal(asrHashKvKey('abc'), 'asr-hash:abc');
});

test('sha256Hex stable for same audio bytes', async () => {
  const a = await sha256Hex(new TextEncoder().encode('same-audio').buffer as ArrayBuffer);
  const b = await sha256Hex(new TextEncoder().encode('same-audio').buffer as ArrayBuffer);
  const c = await sha256Hex(new TextEncoder().encode('other-audio').buffer as ArrayBuffer);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/);
});
