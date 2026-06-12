import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import { createHubApiTransport, type WebSocketLike } from "../app/src/hub-transport.js";
import type { HubPairing } from "../app/src/pairing.js";
import {
  E2eeSessionHandshake,
  isE2eeInitMessage,
  type E2eePlaintext,
} from "../shared/e2ee.js";

const NODE_CRYPTO = webcrypto as unknown as Pick<Crypto, "subtle" | "getRandomValues">;
const PAIRING: HubPairing = {
  v: 2,
  hubUrl: "https://hub.example.test/ws",
  pairId: Buffer.alloc(16, 4).toString("base64url"),
  e2eKey: Buffer.alloc(32, 5).toString("base64url"),
};
const RELAY_SALT_1 = Buffer.alloc(16, 6).toString("base64url");
const RELAY_SALT_2 = Buffer.alloc(16, 7).toString("base64url");

test("app hub transport performs session handshake and encrypted ask roundtrip", async () => {
  const sockets = new FakeWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: PAIRING,
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 1000,
  });
  const askPromise = transport.askOpenClaw("hello", new AbortController().signal);
  const socket = await sockets.next();

  const relay = await acceptAppInit(socket, RELAY_SALT_1);
  const requestFrame = JSON.parse(await socket.waitForSent(2)) as unknown;
  const request = await relay.decrypt(requestFrame);

  assert.equal(socket.url, "wss://hub.example.test/ws");
  assert.equal(request.type, "ask");
  assert.equal(request.text, "hello");
  assert.equal(typeof request.requestId, "string");
  assert.equal((requestFrame as { dir: string; seq: number }).dir, "a");
  assert.equal((requestFrame as { dir: string; seq: number }).seq, 1);

  socket.receive(await relay.encrypt({
    type: "reply",
    text: "world",
    requestId: request.requestId,
  }));

  assert.deepEqual(await askPromise, { replyText: "world" });
  if (transport.close) transport.close();
});

test("app hub transport sends encrypted transcribe audio and reads transcript", async () => {
  const sockets = new FakeWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: PAIRING,
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 1000,
  });
  const transcribePromise = transport.transcribePcm(new Uint8Array([1, 0, 2, 0]), new AbortController().signal);
  const socket = await sockets.next();

  const relay = await acceptAppInit(socket, RELAY_SALT_1);
  const request = await relay.decrypt(JSON.parse(await socket.waitForSent(2)) as unknown);

  assert.equal(request.type, "transcribe");
  assert.equal(Buffer.from(String(request.pcmBase64), "base64").subarray(0, 4).toString("ascii"), "RIFF");

  socket.receive(await relay.encrypt({
    type: "transcript",
    text: "recognized",
    requestId: request.requestId,
  }));

  assert.equal(await transcribePromise, "recognized");
  if (transport.close) transport.close();
});

test("app hub transport streams live transcription over encrypted hub frames", async () => {
  const sockets = new FakeWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: PAIRING,
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 1000,
  });
  const partials: string[] = [];
  const finals: string[] = [];
  const client = transport.createLiveTranscription!({
    onPartial: (text) => partials.push(text),
    onFinal: (text) => finals.push(text),
  });
  const startPromise = client.start();
  const socket = await sockets.next();

  const relay = await acceptAppInit(socket, RELAY_SALT_1);
  const liveStart = await relay.decrypt(JSON.parse(await socket.waitForSent(2)) as unknown);
  assert.deepEqual(liveStart, { type: "live-start" });

  socket.receive(await relay.encrypt({ type: "live-ready" }));
  assert.equal(await startPromise, true);

  assert.equal(client.sendAudio(new Uint8Array([1, 2, 3, 4])), true);
  const liveAudio = await relay.decrypt(JSON.parse(await socket.waitForSent(3)) as unknown);
  assert.equal(liveAudio.type, "live-audio");
  assert.deepEqual(Buffer.from(String(liveAudio.pcmBase64), "base64"), Buffer.from([1, 2, 3, 4]));

  socket.receive(await relay.encrypt({ type: "live-partial", text: "こん" }));
  await waitFor(() => partials.length === 1);
  assert.deepEqual(partials, ["こん"]);

  const stopPromise = client.stop();
  const liveStop = await relay.decrypt(JSON.parse(await socket.waitForSent(4)) as unknown);
  assert.deepEqual(liveStop, { type: "live-stop" });

  socket.receive(await relay.encrypt({ type: "live-final", text: "こんにちは" }));
  assert.equal(await stopPromise, "こんにちは");
  assert.deepEqual(finals, ["こんにちは"]);
  if (transport.close) transport.close();
});

test("app hub live transcription resolves false on live-error for batch fallback", async () => {
  const sockets = new FakeWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: PAIRING,
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 1000,
  });
  const errors: unknown[] = [];
  const client = transport.createLiveTranscription!({
    onError: (message) => errors.push(message),
  });
  const startPromise = client.start();
  const socket = await sockets.next();

  const relay = await acceptAppInit(socket, RELAY_SALT_1);
  assert.deepEqual(await relay.decrypt(JSON.parse(await socket.waitForSent(2)) as unknown), { type: "live-start" });

  socket.receive(await relay.encrypt({
    type: "live-error",
    message: "live transcription unavailable",
  }));

  assert.equal(await startPromise, false);
  assert.deepEqual(errors, [{ type: "error", message: "live transcription unavailable" }]);
  assert.equal(client.sendAudio(new Uint8Array([1, 2, 3, 4])), false);
  if (transport.close) transport.close();
});

test("app hub transport creates a new salt and codec after websocket reconnect", async () => {
  const sockets = new FakeWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: PAIRING,
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 1000,
  });

  const firstPromise = transport.askOpenClaw("first", new AbortController().signal);
  const firstSocket = await sockets.next();
  const firstRelay = await acceptAppInit(firstSocket, RELAY_SALT_1);
  const firstRequest = await firstRelay.decrypt(JSON.parse(await firstSocket.waitForSent(2)) as unknown);
  socketReply(firstSocket, firstRelay, firstRequest, "reply-first");
  assert.deepEqual(await firstPromise, { replyText: "reply-first" });
  const firstAppSalt = appSaltFromInit(firstSocket.sent[1]);

  firstSocket.close();

  const secondPromise = transport.askOpenClaw("second", new AbortController().signal);
  const secondSocket = await sockets.next();
  const secondRelay = await acceptAppInit(secondSocket, RELAY_SALT_2);
  const secondFrame = JSON.parse(await secondSocket.waitForSent(2)) as { seq: number };
  const secondRequest = await secondRelay.decrypt(secondFrame);

  assert.notEqual(appSaltFromInit(secondSocket.sent[1]), firstAppSalt);
  assert.equal(secondFrame.seq, 1);
  assert.equal(secondRequest.text, "second");

  socketReply(secondSocket, secondRelay, secondRequest, "reply-second");
  assert.deepEqual(await secondPromise, { replyText: "reply-second" });
  if (transport.close) transport.close();
});

test("app hub transport rejects encrypted frames before relay e2ee init", async () => {
  const sockets = new FakeWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: PAIRING,
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 1000,
  });

  const askPromise = transport.askOpenClaw("hello", new AbortController().signal);
  const socket = await sockets.next();
  assert.deepEqual(JSON.parse(await socket.waitForSent(0)) as unknown, {
    type: "hello",
    pairId: PAIRING.pairId,
    role: "app",
  });

  socket.receive({ type: "peer-online" });
  assert.equal(isE2eeInitMessage(JSON.parse(await socket.waitForSent(1)) as unknown), true);
  socket.receive({ v: 2, dir: "r", seq: 1, ct: "AQID" });

  await assert.rejects(askPromise, /Hub protocol error/);
  assert.equal(socket.sent.length, 2);
  if (transport.close) transport.close();
});

async function acceptAppInit(socket: FakeWebSocket, relaySalt: string): Promise<E2eeSessionHandshake> {
  const hello = JSON.parse(await socket.waitForSent(0)) as Record<string, unknown>;
  assert.deepEqual(hello, {
    type: "hello",
    pairId: PAIRING.pairId,
    role: "app",
  });

  socket.receive({ type: "peer-online" });
  const appInit = JSON.parse(await socket.waitForSent(1)) as unknown;
  assert.equal(isE2eeInitMessage(appInit), true);
  const relay = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: PAIRING.pairId,
    e2eKey: PAIRING.e2eKey,
    role: "relay",
    localSalt: relaySalt,
  });
  await relay.acceptRemoteInit(appInit);
  socket.receive(relay.getLocalInit());
  return relay;
}

function socketReply(
  socket: FakeWebSocket,
  relay: E2eeSessionHandshake,
  request: E2eePlaintext,
  text: string,
): void {
  void relay.encrypt({
    type: "reply",
    text,
    requestId: request.requestId,
  }).then((frame) => socket.receive(frame));
}

function appSaltFromInit(text: string): string {
  const payload = JSON.parse(text) as { salt: string };
  return payload.salt;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FakeWebSocketFactory {
  readonly sockets: FakeWebSocket[] = [];
  private waiters: Array<(socket: FakeWebSocket) => void> = [];
  readonly ctor: { readonly OPEN: number; new(url: string): WebSocketLike };

  constructor() {
    const factory = this;
    this.ctor = class implements WebSocketLike {
      static readonly OPEN = 1;
      readonly socket: FakeWebSocket;

      constructor(url: string) {
        this.socket = new FakeWebSocket(url);
        factory.sockets.push(this.socket);
        const waiter = factory.waiters.shift();
        if (waiter) waiter(this.socket);
        queueMicrotask(() => this.socket.open());
        return this.socket as unknown as this;
      }

      get readyState(): number {
        return this.socket.readyState;
      }

      send(data: string): void {
        this.socket.send(data);
      }

    close(code?: number, reason?: string): void {
      this.socket.close(code, reason);
    }

    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event?: { data?: unknown }) => void,
    ): void {
      this.socket.addEventListener(type, listener as never);
    }
    } as unknown as { readonly OPEN: number; new(url: string): WebSocketLike };
  }

  async next(): Promise<FakeWebSocket> {
    const socket = this.sockets.shift();
    if (socket) return socket;
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

class FakeWebSocket implements WebSocketLike {
  readonly sent: string[] = [];
  readonly url: string;
  readyState = 0;
  private listeners: Record<string, Array<(event?: { data?: unknown }) => void>> = {
    open: [],
    message: [],
    close: [],
    error: [],
  };
  private sentWaiters: Array<{ index: number; resolve: (value: string) => void }> = [];

  constructor(url: string) {
    this.url = url;
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  send(data: string): void {
    this.sent.push(data);
    for (const waiter of this.sentWaiters.splice(0)) {
      const value = this.sent[waiter.index];
      if (value === undefined) {
        this.sentWaiters.push(waiter);
      } else {
        waiter.resolve(value);
      }
    }
  }

  close(_code?: number, _reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  receive(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: (event?: { data?: unknown }) => void,
    ): void {
    this.listeners[type].push(listener);
  }

  waitForSent(index: number): Promise<string> {
    const value = this.sent[index];
    if (value !== undefined) return Promise.resolve(value);
    return new Promise((resolve) => this.sentWaiters.push({ index, resolve }));
  }

  private emit(type: string, event?: { data?: unknown }): void {
    for (const listener of this.listeners[type] ?? []) {
      listener(event);
    }
  }
}
