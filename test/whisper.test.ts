import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_WHISPER_MODEL,
  buildWhisperArgs,
  ensureWavBuffer,
  extractWhisperTranscript,
  pcmS16leToWav,
  transcribeAudioBuffer,
} from "../src/whisper.js";

function withWhisperModelEnv<T>(value: string | undefined, fn: () => T): T {
  const snapshot = process.env.WHISPER_MODEL;
  if (value === undefined) {
    delete process.env.WHISPER_MODEL;
  } else {
    process.env.WHISPER_MODEL = value;
  }

  try {
    return fn();
  } finally {
    if (snapshot === undefined) {
      delete process.env.WHISPER_MODEL;
    } else {
      process.env.WHISPER_MODEL = snapshot;
    }
  }
}

function whisperModelArg(args: readonly string[]): string {
  const modelFlag = args.indexOf("--model");
  assert.notEqual(modelFlag, -1);
  return args[modelFlag + 1];
}

test("buildWhisperArgs matches agreed local whisper CLI shape with default model", () => {
  const args = withWhisperModelEnv(undefined, () => buildWhisperArgs("/tmp/input.wav", "/tmp/out"));

  assert.equal(DEFAULT_WHISPER_MODEL, "large-v3-turbo");
  assert.deepEqual(args, [
    "/tmp/input.wav",
    "--model",
    DEFAULT_WHISPER_MODEL,
    "--language",
    "ja",
    "--task",
    "transcribe",
    "--output_format",
    "json",
    "--output_dir",
    "/tmp/out",
  ]);
});

test("buildWhisperArgs reads WHISPER_MODEL when model option is absent", () => {
  const args = withWhisperModelEnv("medium", () => buildWhisperArgs("/tmp/input.wav", "/tmp/out"));

  assert.equal(whisperModelArg(args), "medium");
});

test("buildWhisperArgs keeps explicit model option ahead of WHISPER_MODEL", () => {
  const args = withWhisperModelEnv("medium", () => buildWhisperArgs("/tmp/input.wav", "/tmp/out", {
    model: "small",
  }));

  assert.equal(whisperModelArg(args), "small");
});

test("pcmS16leToWav wraps raw 16k mono S16LE PCM in a WAV header", () => {
  const wav = pcmS16leToWav(Buffer.from([0, 0, 255, 127]));

  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), 4);
  assert.deepEqual(wav.subarray(44), Buffer.from([0, 0, 255, 127]));
});

test("ensureWavBuffer preserves existing WAV buffers", () => {
  const wav = pcmS16leToWav(Buffer.from([0, 0]));

  assert.equal(ensureWavBuffer(wav), wav);
});

test("extractWhisperTranscript trims top-level text", () => {
  assert.equal(extractWhisperTranscript(JSON.stringify({ text: " これはテストです " })), "これはテストです");
});

test("transcribeAudioBuffer writes temp WAV, runs whisper-compatible command, and reads JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-whisper-test-"));
  try {
    const command = join(dir, "mock-whisper.sh");
    writeFileSync(command, [
      "#!/bin/sh",
      "wav_path=\"$1\"",
      "output_dir=\"\"",
      "while [ \"$#\" -gt 0 ]; do",
      "  if [ \"$1\" = \"--output_dir\" ]; then",
      "    shift",
      "    output_dir=\"$1\"",
      "  fi",
      "  shift",
      "done",
      "name=$(basename \"$wav_path\" .wav)",
      "printf '{\"text\":\" これはテストです \"}' > \"$output_dir/$name.json\"",
      "",
    ].join("\n"));
    chmodSync(command, 0o700);

    const transcript = await transcribeAudioBuffer(Buffer.from([0, 0, 1, 0]), {
      command,
      timeoutMs: 5_000,
      tempParentDir: dir,
    });

    assert.equal(transcript, "これはテストです");
    assert.deepEqual(readdirSync(dir), ["mock-whisper.sh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcribeAudioBuffer removes temp files when whisper fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-whisper-test-"));
  try {
    const command = join(dir, "failing-whisper.sh");
    writeFileSync(command, "#!/bin/sh\nexit 1\n");
    chmodSync(command, 0o700);

    await assert.rejects(
      () => transcribeAudioBuffer(Buffer.from([0, 0, 1, 0]), {
        command,
        timeoutMs: 5_000,
        tempParentDir: dir,
      }),
      /whisper exited with a non-zero status/,
    );

    assert.deepEqual(readdirSync(dir), ["failing-whisper.sh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
