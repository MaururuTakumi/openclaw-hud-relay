import assert from "node:assert/strict";
import test from "node:test";
import { EnergyVad, concatUint8Arrays, pcmS16leRmsDb, pcmS16leToWav } from "../app/src/audio.js";

test("pcmS16leToWav wraps browser PCM bytes in a 16k mono S16LE WAV header", () => {
  const pcm = new Uint8Array([0, 0, 255, 127, 0, 128]);
  const wav = pcmS16leToWav(pcm);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  assert.equal(ascii(wav, 0, 4), "RIFF");
  assert.equal(view.getUint32(4, true), 36 + pcm.byteLength);
  assert.equal(ascii(wav, 8, 12), "WAVE");
  assert.equal(ascii(wav, 12, 16), "fmt ");
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint32(28, true), 32_000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(wav, 36, 40), "data");
  assert.equal(view.getUint32(40, true), pcm.byteLength);
  assert.deepEqual(wav.slice(44), pcm);
});

test("concatUint8Arrays preserves variable length PCM chunks", () => {
  const merged = concatUint8Arrays([
    new Uint8Array([1, 2]),
    new Uint8Array([]),
    new Uint8Array([3, 4, 5, 6]),
    new Uint8Array([7, 8]),
  ]);

  assert.deepEqual(merged, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
});

test("pcmS16leRmsDb reports deterministic dBFS for known samples", () => {
  assert.equal(pcmS16leRmsDb(frame(0, 10)), Number.NEGATIVE_INFINITY);
  assert.equal(pcmS16leRmsDb(frame(32767, 10)) > -0.001, true);
  assert.equal(Math.round(pcmS16leRmsDb(frame(3277, 10))), -20);
});

test("EnergyVad stops after speech followed by configured silence across chunk boundaries", () => {
  const vad = new EnergyVad({
    frameSizeMs: 30,
    speechThresholdDb: -26,
    silenceThresholdMs: 90,
    maxDurationMs: 10_000,
  });

  assert.equal(vad.acceptPcm(frame(0, 240)).processedFrames, 0);
  assert.deepEqual(vad.acceptPcm(frame(0, 240)), {
    shouldStop: false,
    hasSpeech: false,
    isSpeechFrame: false,
    silenceMs: 30,
    recordedMs: 30,
    rmsDb: Number.NEGATIVE_INFINITY,
    processedFrames: 1,
  });

  const speech = vad.acceptPcm(frame(3277, 480));
  assert.equal(speech.hasSpeech, true);
  assert.equal(speech.isSpeechFrame, true);
  assert.equal(speech.shouldStop, false);
  assert.equal(speech.silenceMs, 0);
  assert.equal(speech.recordedMs, 60);

  assert.equal(vad.acceptPcm(frame(0, 480)).shouldStop, false);
  assert.equal(vad.acceptPcm(frame(0, 480)).shouldStop, false);
  const stop = vad.acceptPcm(frame(0, 480));

  assert.equal(stop.shouldStop, true);
  assert.equal(stop.hasSpeech, true);
  assert.equal(stop.silenceMs, 90);
  assert.equal(stop.recordedMs, 150);
});

test("EnergyVad max duration stops even without detected speech", () => {
  const vad = new EnergyVad({
    frameSizeMs: 30,
    silenceThresholdMs: 1_500,
    maxDurationMs: 90,
  });

  assert.equal(vad.acceptPcm(frame(0, 480)).shouldStop, false);
  assert.equal(vad.acceptPcm(frame(0, 480)).shouldStop, false);
  const result = vad.acceptPcm(frame(0, 480));

  assert.equal(result.shouldStop, true);
  assert.equal(result.hasSpeech, false);
  assert.equal(result.recordedMs, 90);
});

function frame(sample: number, sampleCount: number): Uint8Array {
  const bytes = new Uint8Array(sampleCount * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(i * 2, sample, true);
  }
  return bytes;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.slice(start, end));
}
