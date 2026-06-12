import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAskUrl,
  buildTranscribeUrl,
} from "../app/src/api-client.js";
import {
  parseConfigBoolean,
  resolveTtsEnabled,
} from "../app/src/app-config.js";
import {
  TtsPlaybackController,
  playRelayTtsPayload,
} from "../app/src/tts-client.js";

const wavBase64 = Buffer.from("RIFFtest-audio").toString("base64");
const wavPayload = {
  ttsAudioBase64: wavBase64,
  ttsMime: "audio/wav",
};

test("ttsEnabled defaults on and parses runtime/config boolean values", () => {
  assert.equal(resolveTtsEnabled(undefined, undefined), true);
  assert.equal(resolveTtsEnabled(false, undefined), false);
  assert.equal(resolveTtsEnabled("off", undefined), false);
  assert.equal(resolveTtsEnabled(undefined, "false"), false);
  assert.equal(resolveTtsEnabled(undefined, "1"), true);
  assert.equal(resolveTtsEnabled("true", "false"), true);

  assert.equal(parseConfigBoolean(true), true);
  assert.equal(parseConfigBoolean("enabled"), true);
  assert.equal(parseConfigBoolean(0), false);
  assert.equal(parseConfigBoolean("disabled"), false);
  assert.equal(parseConfigBoolean("not-a-boolean"), undefined);
});

test("relay URL helpers add tts=1 only when ttsEnabled is true", () => {
  assert.equal(
    buildAskUrl({ relayUrl: "http://127.0.0.1:8788", ttsEnabled: true }),
    "http://127.0.0.1:8788/ask?tts=1",
  );
  assert.equal(
    buildAskUrl({ relayUrl: "http://127.0.0.1:8788", ttsEnabled: false }),
    "http://127.0.0.1:8788/ask",
  );
  assert.equal(
    buildTranscribeUrl({ relayUrl: "http://127.0.0.1:8788/" }),
    "http://127.0.0.1:8788/transcribe",
  );
});

test("playRelayTtsPayload skips missing audio fields", async () => {
  let audioConstructed = 0;

  const playback = await playRelayTtsPayload({}, {
    atob: atobShim,
    Audio: class {
      src = "";
      currentTime = 0;

      constructor() {
        audioConstructed += 1;
      }

      pause(): void {}

      play(): void {
        throw new Error("playback should not start");
      }
    },
  });

  assert.equal(playback, undefined);
  assert.equal(audioConstructed, 0);
});

test("TtsPlaybackController skips playback when ttsEnabled is false", async () => {
  let audioConstructed = 0;
  const controller = new TtsPlaybackController({
    atob: atobShim,
    Audio: class {
      src = "";
      currentTime = 0;

      constructor() {
        audioConstructed += 1;
      }

      pause(): void {}

      play(): void {
        throw new Error("playback should not start");
      }
    },
  });

  await controller.play(wavPayload, { enabled: false });

  assert.equal(audioConstructed, 0);
});

test("playRelayTtsPayload swallows Web Audio and HTMLAudio playback failures", async () => {
  let webAudioAttempts = 0;
  let htmlAudioAttempts = 0;

  const playback = await playRelayTtsPayload(wavPayload, {
    atob: atobShim,
    AudioContext: class {
      destination = {};

      decodeAudioData(): unknown {
        webAudioAttempts += 1;
        throw new Error("decode failed");
      }

      createBufferSource(): FakeAudioSource {
        return new FakeAudioSource();
      }

      close(): void {}
    },
    Audio: class {
      src = "";
      currentTime = 0;

      constructor() {
        htmlAudioAttempts += 1;
      }

      pause(): void {}

      play(): void {
        throw new Error("play failed");
      }
    },
  });

  assert.equal(playback, undefined);
  assert.equal(webAudioAttempts, 1);
  assert.equal(htmlAudioAttempts, 1);
});

test("TtsPlaybackController stops active Web Audio playback", async () => {
  let stopCalls = 0;
  let closeCalls = 0;

  const controller = new TtsPlaybackController({
    atob: atobShim,
    AudioContext: class {
      destination = {};

      decodeAudioData(): unknown {
        return {};
      }

      createBufferSource(): FakeAudioSource {
        return new FakeAudioSource(() => {
          stopCalls += 1;
        });
      }

      close(): void {
        closeCalls += 1;
      }
    },
  });

  await controller.play(wavPayload);
  controller.stop();

  assert.equal(stopCalls, 1);
  assert.equal(closeCalls, 1);
});

class FakeAudioSource {
  buffer?: unknown;
  onended?: (() => void) | null;

  constructor(private readonly onStop: () => void = () => {}) {}

  connect(): void {}

  disconnect(): void {}

  start(): void {}

  stop(): void {
    this.onStop();
  }
}

function atobShim(data: string): string {
  return Buffer.from(data, "base64").toString("binary");
}
