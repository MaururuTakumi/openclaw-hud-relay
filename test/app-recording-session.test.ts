import assert from "node:assert/strict";
import test from "node:test";
import { MultiSegmentRecordingSession } from "../app/src/recording-session.js";

test("MultiSegmentRecordingSession preserves and concatenates audio across pause/resume", () => {
  const session = new MultiSegmentRecordingSession();
  const firstSegment = new Uint8Array([1, 2, 3]);

  session.startFresh();
  session.append(firstSegment);
  firstSegment[0] = 99;
  session.pause();

  assert.equal(session.state, "paused");
  assert.equal(session.hasBufferedAudio, true);
  assert.equal(session.bufferedBytes, 3);

  session.resume();
  session.append(new Uint8Array([4, 5]));

  assert.deepEqual(session.consume(), new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(session.state, "idle");
  assert.equal(session.hasBufferedAudio, false);
});

test("MultiSegmentRecordingSession snapshot reads buffered audio without consuming it", () => {
  const session = new MultiSegmentRecordingSession();

  session.startFresh();
  session.append(new Uint8Array([1, 2]));
  session.pause();

  const snapshot = session.snapshot();
  snapshot[0] = 99;

  assert.deepEqual(snapshot, new Uint8Array([99, 2]));
  assert.equal(session.bufferedBytes, 2);
  assert.deepEqual(session.consume(), new Uint8Array([1, 2]));
});

test("MultiSegmentRecordingSession ignores audio unless actively recording", () => {
  const session = new MultiSegmentRecordingSession();

  session.append(new Uint8Array([1, 2]));
  assert.equal(session.bufferedBytes, 0);

  session.startFresh();
  session.append(new Uint8Array([3]));
  session.pause();
  session.append(new Uint8Array([4]));

  assert.deepEqual(session.consume(), new Uint8Array([3]));
});

test("MultiSegmentRecordingSession clears old audio when starting a fresh capture", () => {
  const session = new MultiSegmentRecordingSession();

  session.startFresh();
  session.append(new Uint8Array([1, 2]));
  session.pause();
  session.startFresh();
  session.append(new Uint8Array([3]));

  assert.deepEqual(session.consume(), new Uint8Array([3]));
});

test("MultiSegmentRecordingSession rejects resume outside paused state", () => {
  const session = new MultiSegmentRecordingSession();

  assert.throws(() => session.resume(), /Cannot resume/);
});
