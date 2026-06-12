import assert from "node:assert/strict";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import test from "node:test";
import { webcrypto } from "node:crypto";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { RelayConfig } from "../src/config.js";
import { createRelayHubConnector, type RelayHubConnector } from "../src/hub-connector.js";
import { createHubServer, HUB_DEFAULT_PATH, type HubServerOptions } from "../src/hub.js";
import {
  buildGeminiAudioMessage,
  buildGeminiAudioStreamEndMessage,
  buildGeminiLiveSetup,
} from "../src/live.js";
import { OpenClawError } from "../src/openclaw.js";
import {
  E2eeSessionHandshake,
  isE2eeInitMessage,
  type E2eePlaintext,
} from "../shared/e2ee.js";

const PAIR_ID = Buffer.alloc(16, 9).toString("base64url");
const E2E_KEY = Buffer.alloc(32, 10).toString("base64url");
const NODE_CRYPTO = webcrypto as unknown as Crypto;
const liveConfig: RelayConfig = {
  envPath: "/tmp/evenapp-hub-live-test.env",
  host: "127.0.0.1",
  port: 0,
  relaySharedSecret: "test-secret",
  openclawAgentId: "test-agent",
  sessionKey: "test-session",
  openclawTimeoutMs: 300_000,
  geminiTtsApiKey: "fake-gemini-key",
  geminiLiveModel: "gemini-3.1-flash-live-preview",
};

interface TestHub {
  wsUrl: string;
  close(): Promise<void>;
}

interface AppClient {
  socket: WebSocket;
  session?: E2eeSessionHandshake;
  messages: string[];
  messageWaiters: Array<{ resolve: (text: string) => void; reject: (error: Error) => void }>;
  closeState?: { code: number; reason: string };
  close(): void;
}

test("relay hub connector handles encrypted ask roundtrip through a real hub", async () => {
  const hub = await startHub();
  const seen: Array<{ text: string; sessionKey: string }> = [];
  const connector = createTestConnector(hub, {
    ask: async (input) => {
      seen.push(input);
      return { replyText: "world", latencyMs: 12 };
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    await sendPlain(app, { type: "ask", text: "hello", requestId: "req-1", tts: true });
    const reply = await waitForPlain(app);

    assert.equal(reply.frame.dir, "r");
    assert.deepEqual(reply.plaintext, { type: "reply", text: "world", requestId: "req-1" });
    assert.deepEqual(seen, [{ text: "hello", sessionKey: "test-session" }]);
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector handles encrypted transcribe roundtrip through a real hub", async () => {
  const hub = await startHub();
  const seenAudio: Buffer[] = [];
  const connector = createTestConnector(hub, {
    transcribe: async (input) => {
      seenAudio.push(input.audioBuffer);
      return "こんにちは";
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    const pcm = Buffer.from([1, 2, 3, 4]);
    await sendPlain(app, { type: "transcribe", pcmBase64: pcm.toString("base64"), requestId: "tr-1" });
    const transcript = await waitForPlain(app);

    assert.deepEqual(transcript.plaintext, { type: "transcript", text: "こんにちは", requestId: "tr-1" });
    assert.deepEqual(seenAudio, [pcm]);
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector streams live transcription through encrypted hub frames", async () => {
  const fakeGemini = await startFakeGemini();
  const hub = await startHub();
  const connector = createTestConnector(hub, {
    live: {
      config: liveConfig,
      options: {
        geminiEndpoint: fakeGemini.endpoint,
        finalizeDelayMs: 1000,
        turnCompleteGraceMs: 20,
      },
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    await sendPlain(app, { type: "live-start" });
    assert.deepEqual((await waitForPlain(app)).plaintext, { type: "live-ready" });

    const pcm = Buffer.from([1, 2, 3, 4]);
    await sendPlain(app, { type: "live-audio", pcmBase64: pcm.toString("base64") });
    assert.deepEqual((await waitForPlain(app)).plaintext, { type: "live-partial", text: "こんにちは" });

    await sendPlain(app, { type: "live-stop" });
    assert.deepEqual((await waitForPlain(app)).plaintext, { type: "live-final", text: "こんにちは" });

    assert.equal(fakeGemini.requests.length, 1);
    assert.equal(fakeGemini.requests[0].url.includes("key=fake-gemini-key"), true);
    assert.deepEqual(fakeGemini.messages[0], buildGeminiLiveSetup("gemini-3.1-flash-live-preview"));
    assert.deepEqual(fakeGemini.messages[1], buildGeminiAudioMessage(pcm));
    assert.deepEqual(fakeGemini.messages[2], buildGeminiAudioStreamEndMessage());
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
    await fakeGemini.close();
  }
});

test("relay hub connector returns sanitized live-error when Gemini key is unavailable", async () => {
  const hub = await startHub();
  const connector = createTestConnector(hub, {
    live: {
      config: {
        ...liveConfig,
        geminiTtsApiKey: undefined,
      },
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    await sendPlain(app, { type: "live-start" });
    const error = await waitForPlain(app);

    assert.deepEqual(error.plaintext, {
      type: "live-error",
      message: "live transcription unavailable",
    });
    assert.equal(JSON.stringify(error.plaintext).includes("test-secret"), false);
    assert.equal(JSON.stringify(error.plaintext).includes("fake-gemini-key"), false);
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector returns sanitized encrypted errors", async () => {
  const hub = await startHub();
  const connector = createTestConnector(hub, {
    ask: async () => {
      throw new OpenClawError("do not leak stderr", "nonzero_exit");
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    await sendPlain(app, { type: "ask", text: "hello", requestId: "err-1" });
    const error = await waitForPlain(app);

    assert.deepEqual(error.plaintext, {
      type: "error",
      message: "openclaw request failed",
      requestId: "err-1",
    });
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector rejects encrypted frames before app e2ee init", async () => {
  const hub = await startHub();
  let askCalls = 0;
  const connector = createTestConnector(hub, {
    ask: async () => {
      askCalls += 1;
      return { replyText: "should not run", latencyMs: 1 };
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    app.socket.send(JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" }));
    await sleep(50);
    assert.equal(askCalls, 0);
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector reconnects with a new session sequence", async () => {
  const hub = await startHub();
  let replies = 0;
  const connector = createTestConnector(hub, {
    ask: async () => {
      replies += 1;
      return { replyText: `reply-${replies}`, latencyMs: 1 };
    },
    initialReconnectDelayMs: 10,
    maxReconnectDelayMs: 20,
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    await sendPlain(app, { type: "ask", text: "first", requestId: "r1" });
    const first = await waitForPlain(app);
    assert.equal(first.frame.seq, 1);
    assert.deepEqual(first.plaintext, { type: "reply", text: "reply-1", requestId: "r1" });

    const rogueRelay = new WebSocket(hub.wsUrl);
    try {
      await once(rogueRelay, "open");
      const rogueClosed = waitForRawClose(rogueRelay, 1500);
      rogueRelay.send(JSON.stringify({ type: "hello", pairId: PAIR_ID, role: "relay" }));
      assert.equal((await rogueClosed).code, 4000);
    } finally {
      closeRawSocket(rogueRelay);
    }

    await waitForRemoteInit(app);
    await sendPlain(app, { type: "ask", text: "second", requestId: "r2" });
    const second = await waitForPlain(app, 1500);
    assert.equal(second.frame.seq, 1);
    assert.deepEqual(second.plaintext, { type: "reply", text: "reply-2", requestId: "r2" });
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector processes encrypted requests in websocket order", async () => {
  const hub = await startHub();
  const seen: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const connector = createTestConnector(hub, {
    ask: async (input) => {
      seen.push(input.text);
      if (input.text === "first") await firstGate;
      return { replyText: `reply-${input.text}`, latencyMs: 1 };
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });

    await sendPlain(app, { type: "ask", text: "first", requestId: "seq-1" });
    await sendPlain(app, { type: "ask", text: "second", requestId: "seq-2" });
    await waitUntil(() => seen.length === 1, "first request started");
    await sleep(30);
    assert.deepEqual(seen, ["first"]);

    releaseFirst();
    const first = await waitForPlain(app);
    const second = await waitForPlain(app);

    assert.equal(first.frame.seq, 1);
    assert.deepEqual(first.plaintext, { type: "reply", text: "reply-first", requestId: "seq-1" });
    assert.equal(second.frame.seq, 2);
    assert.deepEqual(second.plaintext, { type: "reply", text: "reply-second", requestId: "seq-2" });
    assert.deepEqual(seen, ["first", "second"]);
  } finally {
    releaseFirst();
    app.close();
    await connector.stop();
    await hub.close();
  }
});

test("relay hub connector handles peer-online and peer-offline control messages without work", async () => {
  const hub = await startHub();
  let askCalls = 0;
  const connector = createTestConnector(hub, {
    ask: async () => {
      askCalls += 1;
      return { replyText: "unused", latencyMs: 1 };
    },
  });
  connector.start();
  const app = await connectApp(hub.wsUrl);

  try {
    assert.deepEqual(await waitForControl(app), { type: "peer-online" });
    await waitUntil(() => connector.isPeerOnline(), "connector peer online");

    app.close();
    await waitUntil(() => !connector.isPeerOnline(), "connector peer offline");
    assert.equal(askCalls, 0);
  } finally {
    app.close();
    await connector.stop();
    await hub.close();
  }
});

async function startHub(options: HubServerOptions = {}): Promise<TestHub> {
  const server = createHubServer({
    rateLimit: false,
    ...options,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    wsUrl: `ws://127.0.0.1:${address.port}${options.path ?? HUB_DEFAULT_PATH}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function createTestConnector(
  hub: TestHub,
  options: Partial<Parameters<typeof createRelayHubConnector>[0]> = {},
): RelayHubConnector {
  return createRelayHubConnector({
    hubUrl: hub.wsUrl,
    pairId: PAIR_ID,
    e2eKey: E2E_KEY,
    sessionKey: "test-session",
    crypto: NODE_CRYPTO,
    initialReconnectDelayMs: 25,
    maxReconnectDelayMs: 50,
    ask: async () => ({ replyText: "default reply", latencyMs: 1 }),
    transcribe: async () => "default transcript",
    ...options,
  });
}

async function connectApp(url: string): Promise<AppClient> {
  const socket = new WebSocket(url);
  await once(socket, "open");
  const app = trackAppSocket(socket);
  socket.send(JSON.stringify({ type: "hello", pairId: PAIR_ID, role: "app" }));
  return app;
}

function trackAppSocket(socket: WebSocket): AppClient {
  const app: AppClient = {
    socket,
    messages: [],
    messageWaiters: [],
    close: () => closeRawSocket(socket),
  };

  socket.on("message", (data) => {
    const text = rawDataToBuffer(data).toString("utf8");
    const waiter = app.messageWaiters.shift();
    if (waiter) {
      waiter.resolve(text);
      return;
    }
    app.messages.push(text);
  });
  socket.on("close", (code, reason) => {
    app.closeState = { code, reason: reason.toString("utf8") };
    const error = new Error(`websocket closed before message: ${code}`);
    for (const waiter of app.messageWaiters.splice(0)) {
      waiter.reject(error);
    }
  });

  return app;
}

async function sendPlain(app: AppClient, plaintext: E2eePlaintext): Promise<void> {
  await ensureAppSession(app);
  const frame = await app.session!.encrypt(plaintext);
  app.socket.send(JSON.stringify(frame));
}

async function waitForControl(app: AppClient, timeoutMs = 1000): Promise<unknown> {
  for (;;) {
    const text = await waitForText(app, timeoutMs);
    const payload = JSON.parse(text) as unknown;
    if (isE2eeInitMessage(payload)) {
      await acceptRemoteInit(app, payload);
      continue;
    }
    if (isRecord(payload) && (payload.type === "peer-online" || payload.type === "peer-offline")) {
      handleControl(app, payload.type);
      return payload;
    }
  }
}

async function waitForRemoteInit(app: AppClient, timeoutMs = 1000): Promise<void> {
  for (;;) {
    const text = await waitForText(app, timeoutMs);
    const payload = JSON.parse(text) as unknown;
    if (isE2eeInitMessage(payload)) {
      await acceptRemoteInit(app, payload);
      return;
    }
  }
}

async function waitForPlain(
  app: AppClient,
  timeoutMs = 1000,
): Promise<{ frame: { dir: string; seq: number }; plaintext: E2eePlaintext }> {
  for (;;) {
    const text = await waitForText(app, timeoutMs);
    const payload = JSON.parse(text) as unknown;
    if (isE2eeInitMessage(payload)) {
      await acceptRemoteInit(app, payload);
      continue;
    }
    if (isRecord(payload) && (payload.type === "peer-online" || payload.type === "peer-offline")) {
      handleControl(app, payload.type);
      continue;
    }

    const frame = payload as { dir: string; seq: number };
    return {
      frame,
      plaintext: await app.session!.decrypt(payload),
    };
  }
}

async function ensureAppSession(app: AppClient): Promise<void> {
  await drainQueuedSessionMessages(app);
  while (!app.session?.isReady()) {
    const payload = JSON.parse(await waitForText(app, 1000)) as unknown;
    await handleSessionPayload(app, payload);
  }
}

async function drainQueuedSessionMessages(app: AppClient): Promise<void> {
  for (;;) {
    const text = app.messages[0];
    if (text === undefined) return;
    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!isSessionPayload(payload)) return;
    app.messages.shift();
    await handleSessionPayload(app, payload);
  }
}

async function handleSessionPayload(app: AppClient, payload: unknown): Promise<void> {
  if (isE2eeInitMessage(payload)) {
    await acceptRemoteInit(app, payload);
    return;
  }
  if (isRecord(payload) && (payload.type === "peer-online" || payload.type === "peer-offline")) {
    handleControl(app, payload.type);
  }
}

function isSessionPayload(payload: unknown): boolean {
  if (isE2eeInitMessage(payload)) return true;
  return isRecord(payload) && (payload.type === "peer-online" || payload.type === "peer-offline");
}

function handleControl(app: AppClient, type: "peer-online" | "peer-offline"): void {
  if (type === "peer-offline") {
    app.session = undefined;
    return;
  }
  beginAppSession(app);
}

function beginAppSession(app: AppClient): void {
  app.session = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: PAIR_ID,
    e2eKey: E2E_KEY,
    role: "app",
  });
  app.socket.send(JSON.stringify(app.session.getLocalInit()));
}

async function acceptRemoteInit(app: AppClient, payload: unknown): Promise<void> {
  if (!app.session || app.session.isReady()) {
    beginAppSession(app);
  }
  const session = app.session;
  if (!session) {
    throw new Error("app E2EE session is not ready");
  }
  await session.acceptRemoteInit(payload);
}

function waitForText(app: AppClient, timeoutMs: number): Promise<string> {
  const queued = app.messages.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  if (app.closeState) {
    return Promise.reject(new Error(`websocket closed before message: ${app.closeState.code}`));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for websocket message"));
    }, timeoutMs);

    const waiter = {
      resolve: (text: string) => {
        cleanup();
        resolve(text);
      },
      reject: (error: Error) => {
        cleanup();
        reject(error);
      },
    };
    const cleanup = () => {
      clearTimeout(timer);
      const index = app.messageWaiters.indexOf(waiter);
      if (index >= 0) app.messageWaiters.splice(index, 1);
    };

    app.messageWaiters.push(waiter);
  });
}

function waitForRawClose(socket: WebSocket, timeoutMs: number): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for websocket close"));
    }, timeoutMs);

    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      resolve({ code, reason: reason.toString("utf8") });
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("close", onClose);
    };

    socket.on("close", onClose);
  });
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function closeRawSocket(socket: WebSocket): void {
  try {
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
  } catch {
    // Test cleanup should not mask assertion failures.
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
