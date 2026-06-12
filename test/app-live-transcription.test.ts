import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLiveTranscriptionUrl,
} from "../app/src/api-client.js";
import {
  LiveTranscriptionClient,
  createLiveTranscription,
  resolveRealtimeEnabled,
} from "../app/src/live-transcription.js";

test("buildLiveTranscriptionUrl derives ws or wss /live URL without query secrets", () => {
  assert.equal(buildLiveTranscriptionUrl("http://127.0.0.1:8788"), "ws://127.0.0.1:8788/live");
  assert.equal(buildLiveTranscriptionUrl("https://relay.example.test/base/?secret=nope"), "wss://relay.example.test/base/live");
});

test("resolveRealtimeEnabled defaults on and parses disabling values", () => {
  assert.equal(resolveRealtimeEnabled(undefined), true);
  assert.equal(resolveRealtimeEnabled("off"), false);
  assert.equal(resolveRealtimeEnabled("1"), true);
});

test("LiveTranscriptionClient authenticates, handles ready partial final, and sends binary audio", async () => {
  const sockets = FakeWebSocket.install();
  const partials: string[] = [];
  const finals: string[] = [];
  const client = createLiveTranscription({
    relayUrl: "http://127.0.0.1:8788",
    secret: "relay-secret",
    sessionKey: "session-a",
    WebSocket: FakeWebSocket,
    onPartial: (text) => partials.push(text),
    onFinal: (text) => finals.push(text),
  });

  const startPromise = client.start();
  const socket = sockets[0];
  assert.equal(socket.url, "ws://127.0.0.1:8788/live");
  assert.equal(socket.url.includes("relay-secret"), false);

  socket.open();
  assert.deepEqual(JSON.parse(socket.sentText[0]), {
    type: "auth",
    secret: "relay-secret",
    sessionKey: "session-a",
  });

  socket.message({ type: "ready" });
  assert.equal(await startPromise, true);

  assert.equal(client.sendAudio(new Uint8Array([1, 2, 3])), true);
  assert.deepEqual(socket.sentBinary[0], new Uint8Array([1, 2, 3]));

  socket.message({ type: "partial", text: "hello" });
  assert.deepEqual(partials, ["hello"]);

  const stopPromise = client.stop();
  assert.deepEqual(JSON.parse(socket.sentText[1]), { type: "stop" });
  socket.message({ type: "final", text: "hello world" });

  assert.equal(await stopPromise, "hello world");
  assert.deepEqual(finals, ["hello world"]);
  assert.equal(socket.closeCalls, 1);
});

test("LiveTranscriptionClient treats relay error as fallback failure", async () => {
  const errors: unknown[] = [];
  const sockets = FakeWebSocket.install();
  const client = new LiveTranscriptionClient({
    relayUrl: "http://127.0.0.1:8788",
    secret: "relay-secret",
    WebSocket: FakeWebSocket,
    onError: (message) => errors.push(message),
  });

  const startPromise = client.start();
  const socket = sockets[0];
  socket.open();
  socket.message({ type: "error", code: "gemini_unavailable" });

  assert.equal(await startPromise, false);
  assert.deepEqual(errors, [{ type: "error", code: "gemini_unavailable", message: undefined }]);
  assert.equal(await client.stop(), undefined);
  assert.equal(socket.closeCalls, 1);
});

test("LiveTranscriptionClient resolves false on connection failure", async () => {
  const sockets = FakeWebSocket.install();
  const client = createLiveTranscription({
    relayUrl: "http://127.0.0.1:8788",
    secret: "relay-secret",
    WebSocket: FakeWebSocket,
  });

  const startPromise = client.start();
  sockets[0].error();

  assert.equal(await startPromise, false);
  assert.equal(await client.stop(), undefined);
});

test("LiveTranscriptionClient close tears down handlers and timers", async () => {
  const sockets = FakeWebSocket.install();
  const client = createLiveTranscription({
    relayUrl: "http://127.0.0.1:8788",
    secret: "relay-secret",
    WebSocket: FakeWebSocket,
    readyTimeoutMs: 1000,
    stopTimeoutMs: 1000,
  });

  const startPromise = client.start();
  const socket = sockets[0];
  client.close();

  assert.equal(await startPromise, false);
  assert.equal(socket.closeCalls, 1);
  assert.equal(socket.onopen, null);
  assert.equal(socket.onmessage, null);
  assert.equal(socket.onerror, null);
  assert.equal(socket.onclose, null);
});

test("LiveTranscriptionClient rejects double active or connecting start", async () => {
  const sockets = FakeWebSocket.install();
  const client = createLiveTranscription({
    relayUrl: "http://127.0.0.1:8788",
    secret: "relay-secret",
    WebSocket: FakeWebSocket,
  });

  const startPromise = client.start();
  assert.throws(() => client.start(), /already active/);

  sockets[0].open();
  sockets[0].message({ type: "ready" });
  assert.equal(await startPromise, true);
  assert.throws(() => client.start(), /already active/);

  client.close();
});

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static sockets: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  binaryType?: BinaryType;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sentText: string[] = [];
  sentBinary: Uint8Array[] = [];
  closeCalls = 0;

  constructor(readonly url: string) {
    FakeWebSocket.sockets.push(this);
  }

  static install(): FakeWebSocket[] {
    FakeWebSocket.sockets = [];
    return FakeWebSocket.sockets;
  }

  send(data: string | Uint8Array): void {
    if (typeof data === "string") {
      this.sentText.push(data);
      return;
    }
    this.sentBinary.push(new Uint8Array(data));
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  message(payload: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }

  error(): void {
    this.onerror?.(new Event("error"));
  }
}
