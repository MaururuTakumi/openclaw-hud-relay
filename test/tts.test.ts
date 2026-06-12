import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildGeminiTtsRequest,
  extractGeminiInlineAudio,
  pcmS16leToWav,
  synthesizeSpeech,
  synthesizeSpeechWithGemini,
  synthesizeSpeechWithSay,
} from "../src/tts.js";

test("buildGeminiTtsRequest matches Google generateContent TTS shape", () => {
  assert.deepEqual(buildGeminiTtsRequest("hello", "gemini-test", "Kore"), {
    contents: [{
      parts: [{ text: "次の文を、余計な言葉を加えず、書かれた通りに読み上げてください: hello" }],
    }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: "Kore",
          },
        },
      },
    },
    model: "gemini-test",
  });
});

test("buildGeminiTtsRequest wraps raw reply text for Gemini TTS", () => {
  const request = buildGeminiTtsRequest("こんばんは。よろしく！", "gemini-test", "Kore") as {
    contents: Array<{ parts: Array<{ text: string }> }>;
  };

  const text = request.contents[0]?.parts[0]?.text;
  assert.equal(
    text,
    "次の文を、余計な言葉を加えず、書かれた通りに読み上げてください: こんばんは。よろしく！",
  );
  assert.notEqual(text, "こんばんは。よろしく！");
});

test("extractGeminiInlineAudio accepts camelCase and snake_case inline data", () => {
  const data = Buffer.from([1, 2, 3]).toString("base64");

  assert.deepEqual(extractGeminiInlineAudio({
    candidates: [{
      content: {
        parts: [{
          inlineData: { data, mimeType: "audio/L16;codec=pcm;rate=24000" },
        }],
      },
    }],
  }), { data, mimeType: "audio/L16;codec=pcm;rate=24000" });

  assert.deepEqual(extractGeminiInlineAudio({
    candidates: [{
      content: {
        parts: [{
          inline_data: { data, mime_type: "audio/L16;codec=pcm;rate=24000" },
        }],
      },
    }],
  }), { data, mimeType: "audio/L16;codec=pcm;rate=24000" });
});

test("pcmS16leToWav wraps 24k mono PCM in a WAV header", () => {
  const wav = pcmS16leToWav(Buffer.from([0, 0, 255, 127]), 24_000);

  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.deepEqual(wav.subarray(44), Buffer.from([0, 0, 255, 127]));
});

test("synthesizeSpeechWithGemini wraps returned PCM as WAV", async () => {
  const pcm = Buffer.from([0, 0, 1, 0]);
  const audio = await synthesizeSpeechWithGemini("hello", {
    geminiApiKey: "test-key",
    geminiModel: "gemini-test",
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers["x-goog-api-key"], "test-key");
      const body = JSON.parse(init.body) as { contents: Array<{ parts: Array<{ text: string }> }> };
      assert.equal(
        body.contents[0]?.parts[0]?.text,
        "次の文を、余計な言葉を加えず、書かれた通りに読み上げてください: hello",
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                inlineData: {
                  data: pcm.toString("base64"),
                  mimeType: "audio/L16;codec=pcm;rate=24000",
                },
              }],
            },
          }],
        }),
      };
    },
  });

  assert.equal(audio.mime, "audio/wav");
  assert.equal(audio.audioBuffer.toString("ascii", 0, 4), "RIFF");
  assert.equal(audio.audioBuffer.readUInt32LE(24), 24_000);
  assert.deepEqual(audio.audioBuffer.subarray(44), pcm);
});

test("synthesizeSpeech falls back to local command when Gemini fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-tts-test-"));
  try {
    const sayCommand = join(dir, "mock-say.sh");
    const afconvertCommand = join(dir, "mock-afconvert.sh");
    const expectedWav = pcmS16leToWav(Buffer.from([0, 0, 1, 0]), 24_000);

    writeFileSync(sayCommand, [
      "#!/bin/sh",
      "out=\"\"",
      "while [ \"$#\" -gt 0 ]; do",
      "  if [ \"$1\" = \"-o\" ]; then",
      "    shift",
      "    out=\"$1\"",
      "  fi",
      "  shift",
      "done",
      "printf 'AIFF' > \"$out\"",
      "",
    ].join("\n"));
    writeFileSync(afconvertCommand, [
      "#!/bin/sh",
      "out=\"${@: -1}\"",
      "printf '" + expectedWav.toString("hex") + "' | xxd -r -p > \"$out\"",
      "",
    ].join("\n"));
    chmodSync(sayCommand, 0o700);
    chmodSync(afconvertCommand, 0o700);

    const audio = await synthesizeSpeech("hello", {
      geminiApiKey: "test-key",
      fetchImpl: async () => {
        throw new Error("Gemini unavailable");
      },
      sayCommand,
      afconvertCommand,
      tempParentDir: dir,
      timeoutMs: 5_000,
    });

    assert.equal(audio.mime, "audio/wav");
    assert.deepEqual(audio.audioBuffer, expectedWav);
    assert.deepEqual(readdirSync(dir).sort(), ["mock-afconvert.sh", "mock-say.sh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("synthesizeSpeechWithSay uses macOS say fallback and returns non-empty WAV bytes", async (t) => {
  if (!existsSync("/usr/bin/say") || !existsSync("/usr/bin/afconvert")) {
    t.skip("macOS say/afconvert are not available");
    return;
  }

  const audio = await synthesizeSpeechWithSay("テストです。", { timeoutMs: 60_000 });

  assert.equal(audio.mime, "audio/wav");
  assert.equal(audio.audioBuffer.toString("ascii", 0, 4), "RIFF");
  assert.equal(audio.audioBuffer.toString("ascii", 8, 12), "WAVE");
  assert.equal(audio.audioBuffer.length > 44, true);
});
