import assert from "node:assert/strict";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import test from "node:test";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { RelayConfig } from "../src/config.js";
import {
  GEMINI_LIVE_AUDIO_MIME,
  LIVE_UNAUTHORIZED_CLOSE_CODE,
  buildGeminiAudioMessage,
  buildGeminiLiveSetup,
  createGeminiLiveUrl,
  mergeTranscript,
  type LiveRelayOptions,
} from "../src/live.js";
import { createRelayServer } from "../src/server.js";

const liveConfig: RelayConfig = {
  envPath: "/tmp/evenapp-live-test.env",
  host: "127.0.0.1",
  port: 0,
  relaySharedSecret: "test-secret",
  openclawAgentId: "tech-lab-claude",
  sessionKey: "evenapp:glasses:main",
  openclawTimeoutMs: 300_000,
  geminiTtsApiKey: "fake-gemini-key",
  geminiLiveModel: "gemini-3.1-flash-live-preview",
};

test("Gemini Live setup enables input audio transcription", () => {
  assert.deepEqual(buildGeminiLiveSetup("gemini-live-test"), {
    setup: {
      model: "models/gemini-live-test",
      generationConfig: {
        responseModalities: ["AUDIO"],
      },
      inputAudioTranscription: {},
    },
  });
});

test("Gemini audio messages use 16kHz PCM mime and base64 payload", () => {
  assert.deepEqual(buildGeminiAudioMessage(Buffer.from([1, 2, 3, 4])), {
    realtimeInput: {
      audio: {
        data: "AQIDBA==",
        mimeType: GEMINI_LIVE_AUDIO_MIME,
      },
    },
  });
});

test("Gemini Live URL keeps API key in relay-only upstream URL", () => {
  const url = createGeminiLiveUrl("secret-key", "wss://example.test/live");

  assert.equal(url, "wss://example.test/live?key=secret-key");
});

test("mergeTranscript handles delta and cumulative transcription events", () => {
  assert.equal(mergeTranscript("", "こん"), "こん");
  assert.equal(mergeTranscript("こん", "にちは"), "こんにちは");
  assert.equal(mergeTranscript("こんにちは", "こんにちは"), "こんにちは");
});

test("/live closes missing or invalid auth with 4401", async () => {
  const { wsOrigin, close } = await startRelay();
  const socket = new WebSocket(`${wsOrigin}/live`);

  try {
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "auth", secret: "wrong-secret" }));

    const closed = await waitForClose(socket);
    assert.equal(closed.code, LIVE_UNAUTHORIZED_CLOSE_CODE);
  } finally {
    await close();
  }
});

test("/live does not accept secret from query string", async () => {
  const { wsOrigin, close } = await startRelay();
  const socket = new WebSocket(`${wsOrigin}/live?secret=test-secret`);

  try {
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "stop" }));

    const closed = await waitForClose(socket);
    assert.equal(closed.code, LIVE_UNAUTHORIZED_CLOSE_CODE);
  } finally {
    await close();
  }
});

test("/live relays setup, PCM audio, partial transcript, and final transcript", async () => {
  const fakeGemini = await startFakeGemini();
  const { wsOrigin, close } = await startRelay({
    geminiEndpoint: fakeGemini.endpoint,
    finalizeDelayMs: 1000,
    turnCompleteGraceMs: 20,
  });
  const socket = new WebSocket(`${wsOrigin}/live`);

  try {
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "auth", secret: "test-secret", sessionKey: "session-a" }));

    assert.deepEqual(await waitForJson(socket), { type: "ready" });

    socket.send(Buffer.from([1, 2, 3, 4]));
    assert.deepEqual(await waitForJson(socket), { type: "partial", text: "こんにちは" });

    socket.send(JSON.stringify({ type: "stop" }));
    assert.deepEqual(await waitForJson(socket), { type: "final", text: "こんにちは" });

    assert.equal(fakeGemini.requests.length, 1);
    assert.equal(fakeGemini.requests[0].url.includes("key=fake-gemini-key"), true);
    assert.equal(fakeGemini.messages.length >= 3, true);
    assert.deepEqual(fakeGemini.messages[0], buildGeminiLiveSetup("gemini-3.1-flash-live-preview"));
    assert.deepEqual(fakeGemini.messages[1], buildGeminiAudioMessage(Buffer.from([1, 2, 3, 4])));
    assert.deepEqual(fakeGemini.messages[2], { realtimeInput: { audioStreamEnd: true } });
  } finally {
    socket.close();
    await close();
    await fakeGemini.close();
  }
});

test("/live returns generic error when Gemini key is unavailable", async () => {
  const { wsOrigin, close } = await startRelay(undefined, {
    ...liveConfig,
    geminiTtsApiKey: undefined,
  });
  const socket = new WebSocket(`${wsOrigin}/live`);

  try {
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "auth", secret: "test-secret" }));

    const payload = await waitForJson(socket);
    assert.deepEqual(payload, { type: "error", code: "gemini_unavailable" });
    assert.equal(JSON.stringify(payload).includes("test-secret"), false);
    assert.equal(JSON.stringify(payload).includes("fake-gemini-key"), false);
  } finally {
    socket.close();
    await close();
  }
});

async function startRelay(
  liveOptions: LiveRelayOptions | false = {},
  config: RelayConfig = liveConfig,
) {
  const server = createRelayServer(config, undefined, undefined, undefined, {
    live: liveOptions,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    wsOrigin: `ws://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function startFakeGemini() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const address = wss.address() as AddressInfo;
  const messages: unknown[] = [];
  const requests: Array<{ url: string }> = [];

  wss.on("connection", (socket, req) => {
    requests.push({ url: req.url ?? "" });
    socket.on("message", (data) => {
      const payload = JSON.parse(rawDataToBuffer(data).toString("utf8")) as unknown;
      messages.push(payload);

      if (isSetupMessage(payload)) {
        socket.send(JSON.stringify({ setupComplete: {} }));
        return;
      }

      if (isAudioMessage(payload)) {
        socket.send(JSON.stringify({ serverContent: { inputTranscription: { text: "こんにちは" } } }));
        return;
      }

      if (isAudioStreamEndMessage(payload)) {
        socket.send(JSON.stringify({ serverContent: { turnComplete: true } }));
      }
    });
  });

  return {
    endpoint: `ws://127.0.0.1:${address.port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`,
    messages,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      wss.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function waitForJson(socket: WebSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for websocket JSON message"));
    }, 1000);

    const onMessage = (data: RawData) => {
      cleanup();
      resolve(JSON.parse(rawDataToBuffer(data).toString("utf8")) as unknown);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`websocket closed before JSON message: ${code}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };

    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
}

function waitForClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString("utf8") });
    });
  });
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function isSetupMessage(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && "setup" in payload;
}

function isAudioMessage(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || !("realtimeInput" in payload)) return false;
  const realtimeInput = (payload as { realtimeInput?: unknown }).realtimeInput;
  return typeof realtimeInput === "object" && realtimeInput !== null && "audio" in realtimeInput;
}

function isAudioStreamEndMessage(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || !("realtimeInput" in payload)) return false;
  const realtimeInput = (payload as { realtimeInput?: unknown }).realtimeInput;
  return typeof realtimeInput === "object"
    && realtimeInput !== null
    && (realtimeInput as { audioStreamEnd?: unknown }).audioStreamEnd === true;
}
