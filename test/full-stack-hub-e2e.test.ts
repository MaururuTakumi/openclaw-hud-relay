import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import test from "node:test";
import { webcrypto } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import { createHubApiTransport, type WebSocketLike } from "../app/src/hub-transport.js";
import type { HubPairing } from "../app/src/pairing.js";
import { createRelayServer, type AskHandler, type AudioTranscribeHandler } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";
import { createHubServer, HUB_DEFAULT_PATH } from "../src/hub.js";
import { isE2eeInitMessage, type E2eeFrame } from "../shared/e2ee.js";

const PAIR_ID = Buffer.alloc(16, 11).toString("base64url");
const E2E_KEY = Buffer.alloc(32, 12).toString("base64url");
const NODE_CRYPTO = webcrypto as unknown as Pick<Crypto, "subtle" | "getRandomValues">;

test("full-stack hub mode carries ask and transcribe then recovers from relay reconnect with a fresh session", async () => {
  const hub = await startHub();
  const seenAsk: Array<{ text: string; sessionKey: string }> = [];
  const seenAudio: Buffer[] = [];
  const relay = await startRelay(hub.wsUrl, {
    ask: async (input) => {
      seenAsk.push(input);
      return { replyText: `reply:${input.text}`, latencyMs: 1 };
    },
    transcribe: async (input) => {
      seenAudio.push(input.audioBuffer);
      return "recognized speech";
    },
  });
  const sockets = new TrackingWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: pairing(hub.wsUrl),
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 2000,
  });
  let rogueRelay: WebSocket | undefined;

  try {
    assert.deepEqual(
      await transport.askOpenClaw("hello hub", new AbortController().signal),
      { replyText: "reply:hello hub" },
    );
    assert.equal(
      await transport.transcribePcm(new Uint8Array([1, 0, 2, 0]), new AbortController().signal),
      "recognized speech",
    );

    assert.deepEqual(seenAsk, [{ text: "hello hub", sessionKey: "test-session" }]);
    assert.equal(seenAudio.length, 1);
    assert.equal(seenAudio[0].subarray(0, 4).toString("ascii"), "RIFF");
    assert.deepEqual(sockets.appFrames().map((frame) => frame.seq), [1, 2]);

    const initCountBeforeReconnect = sockets.sentInitCount();
    const relayInitCountBeforeReconnect = sockets.receivedInitCount();
    rogueRelay = await replaceRelaySocket(hub.wsUrl);

    await waitUntil(
      () => sockets.sentInitCount() > initCountBeforeReconnect,
      "app started a replacement E2EE session",
    );
    await waitUntil(
      () => sockets.receivedInitCount() > relayInitCountBeforeReconnect,
      "relay reconnected and sent a replacement E2EE init",
      2000,
    );

    assert.deepEqual(
      await transport.askOpenClaw("after reconnect", new AbortController().signal),
      { replyText: "reply:after reconnect" },
    );
    assert.deepEqual(seenAsk.map((input) => input.text), ["hello hub", "after reconnect"]);
    assert.equal(sockets.appFrames().at(-1)?.seq, 1);
  } finally {
    transport.close?.();
    closeRawSocket(rogueRelay);
    sockets.closeAll();
    await relay.close();
    await hub.close();
  }
});

test("full-stack hub mode uses configured OpenAI-compatible backend through default relay ask", async () => {
  const hub = await startHub();
  const backend = await startMockOpenAiServer(async (req, res, body) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.deepEqual(JSON.parse(body || "{}"), {
      messages: [{ role: "user", content: "hello backend" }],
      stream: false,
    });
    writeMockJson(res, 200, {
      choices: [{ message: { content: "hub compatible reply" } }],
    });
  });
  const relay = await startRelayWithConfig({
    ...relayConfig(hub.wsUrl),
    backend: {
      type: "openai-compatible",
      baseUrl: `${backend.origin}/v1`,
    },
  });
  const sockets = new TrackingWebSocketFactory();
  const transport = createHubApiTransport({
    pairing: pairing(hub.wsUrl),
    crypto: NODE_CRYPTO,
    WebSocketCtor: sockets.ctor,
    requestTimeoutMs: 2000,
  });

  try {
    assert.deepEqual(
      await transport.askOpenClaw("hello backend", new AbortController().signal),
      { replyText: "hub compatible reply" },
    );
  } finally {
    transport.close?.();
    sockets.closeAll();
    await relay.close();
    await hub.close();
    await backend.close();
  }
});

interface TestHub {
  wsUrl: string;
  close(): Promise<void>;
}

interface TestRelay {
  close(): Promise<void>;
}

async function startHub(): Promise<TestHub> {
  const server = createHubServer({ rateLimit: false });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    wsUrl: `ws://127.0.0.1:${address.port}${HUB_DEFAULT_PATH}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function startRelay(
  hubUrl: string,
  handlers: { ask: AskHandler; transcribe: AudioTranscribeHandler },
): Promise<TestRelay> {
  return startRelayWithConfig(relayConfig(hubUrl), handlers);
}

async function startRelayWithConfig(
  config: RelayConfig,
  handlers: Partial<{ ask: AskHandler; transcribe: AudioTranscribeHandler }> = {},
): Promise<TestRelay> {
  const server = createRelayServer(
    config,
    handlers.ask,
    handlers.transcribe,
    undefined,
    {
      live: false,
      hub: {
        crypto: NODE_CRYPTO,
        initialReconnectDelayMs: 10,
        maxReconnectDelayMs: 20,
      },
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function startMockOpenAiServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => Promise<void> | void,
) {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    await handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeMockJson(res: ServerResponse, statusCode: number, body: object): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function relayConfig(hubUrl: string): RelayConfig {
  return {
    envPath: "/tmp/evenapp-full-stack-test.env",
    host: "127.0.0.1",
    port: 0,
    relaySharedSecret: "test-secret",
    openclawAgentId: "test-agent",
    sessionKey: "test-session",
    openclawTimeoutMs: 300_000,
    geminiLiveModel: "gemini-3.1-flash-live-preview",
    hub: {
      hubUrl,
      pairId: PAIR_ID,
      e2eKey: E2E_KEY,
    },
  };
}

function pairing(hubUrl: string): HubPairing {
  return {
    v: 2,
    hubUrl,
    pairId: PAIR_ID,
    e2eKey: E2E_KEY,
  };
}

async function replaceRelaySocket(hubUrl: string): Promise<WebSocket> {
  const socket = new WebSocket(hubUrl);
  await once(socket, "open");
  socket.send(JSON.stringify({
    type: "hello",
    pairId: PAIR_ID,
    role: "relay",
  }));
  return socket;
}

class TrackingWebSocketFactory {
  readonly sockets: TrackingWebSocket[] = [];
  readonly ctor: { readonly OPEN: number; new(url: string): WebSocketLike };

  constructor() {
    const factory = this;
    this.ctor = class extends TrackingWebSocket {
      static readonly OPEN = WebSocket.OPEN;

      constructor(url: string) {
        super(url);
        factory.sockets.push(this);
      }
    } as unknown as { readonly OPEN: number; new(url: string): WebSocketLike };
  }

  sentInitCount(): number {
    return this.sockets.flatMap((socket) => socket.sent).filter(isE2eeInitText).length;
  }

  receivedInitCount(): number {
    return this.sockets.flatMap((socket) => socket.received).filter(isE2eeInitText).length;
  }

  appFrames(): E2eeFrame[] {
    return this.sockets.flatMap((socket) => socket.sentRecords()).filter(isE2eeFrame);
  }

  closeAll(): void {
    for (const socket of this.sockets) {
      socket.close();
    }
  }
}

class TrackingWebSocket implements WebSocketLike {
  readonly sent: string[] = [];
  readonly received: string[] = [];
  private readonly socket: WebSocket;

  constructor(readonly url: string) {
    this.socket = new WebSocket(url);
  }

  get readyState(): number {
    return this.socket.readyState;
  }

  send(data: string): void {
    this.sent.push(data);
    this.socket.send(data);
  }

  close(code?: number, reason?: string): void {
    closeRawSocket(this.socket, code, reason);
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event?: { data?: unknown }) => void,
  ): void {
    if (type === "message") {
      this.socket.on("message", (data) => {
        const text = rawDataToBuffer(data).toString("utf8");
        this.received.push(text);
        listener({ data: text });
      });
      return;
    }

    this.socket.on(type, () => listener());
  }

  sentRecords(): unknown[] {
    return this.sent.map((text) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return undefined;
      }
    });
  }
}

function isE2eeInitText(text: string): boolean {
  try {
    return isE2eeInitMessage(JSON.parse(text) as unknown);
  } catch {
    return false;
  }
}

function isE2eeFrame(value: unknown): value is E2eeFrame {
  return isRecord(value) && value.v === 2 && (value.dir === "a" || value.dir === "r");
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function closeRawSocket(socket: WebSocket | undefined, code?: number, reason?: string): void {
  try {
    if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
      socket.close(code, reason);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
