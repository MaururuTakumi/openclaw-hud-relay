import {
  HUB_BACKPRESSURE_CLOSE_CODE,
  HUB_DEFAULT_PATH,
  HUB_INVALID_FRAME_CLOSE_CODE,
  HUB_MAX_FRAME_CLOSE_CODE,
  HUB_RECONNECT_CLOSE_CODE,
  type HubRole,
} from "../shared/hub-protocol.ts";
import { createHubHandler, type DenoHubOptions } from "./main.ts";

const PAIR_ID = bytesToBase64Url(new Uint8Array(16).fill(1));

interface TestHub {
  wsUrl: string;
  port: number;
  close: () => Promise<void>;
}

interface TrackedSocket {
  socket: WebSocket;
  messages: unknown[];
  messageWaiters: Array<{ resolve: (data: unknown) => void; reject: (error: Error) => void }>;
  closeState?: { code: number; reason: string };
  closeWaiters: Array<(closed: { code: number; reason: string }) => void>;
  send: (data: string | Uint8Array) => void;
  close: (code?: number, reason?: string) => void;
}

Deno.test("Deno hub pairs clients and forwards opaque text and binary frames", async () => {
  const hub = startHub();
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    assertEquals(await waitForJson(app), { type: "peer-online" });
    assertEquals(await waitForJson(relay), { type: "peer-online" });

    const frame = JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" });
    app.send(frame);
    assertEquals(await waitForText(relay), frame);

    const binary = new Uint8Array([0, 1, 2, 3]);
    relay.send(binary);
    assertEquals(new Uint8Array(await waitForArrayBuffer(app)), binary);
  } finally {
    app.close();
    relay.close();
    await hub.close();
  }
});

Deno.test("Deno hub rejects malformed hello and oversized frames", async () => {
  const hub = startHub({ maxFrameBytes: 128 });
  const invalid = trackSocket(new WebSocket(hub.wsUrl));
  const oversized = await connectHub(hub.wsUrl, PAIR_ID, "app");

  try {
    await waitForOpen(invalid.socket);
    invalid.send(JSON.stringify({ type: "hello", pairId: "short", role: "app" }));
    assertEquals((await waitForClose(invalid)).code, HUB_INVALID_FRAME_CLOSE_CODE);

    oversized.send("x".repeat(129));
    assertEquals((await waitForClose(oversized)).code, HUB_MAX_FRAME_CLOSE_CODE);
  } finally {
    invalid.close();
    oversized.close();
    await hub.close();
  }
});

Deno.test("Deno hub reconnect replacement wins and closes old role with 4000", async () => {
  const hub = startHub();
  const app1 = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    await waitForJson(app1);
    await waitForJson(relay);

    const app1Closed = waitForClose(app1);
    const app2 = await connectHub(hub.wsUrl, PAIR_ID, "app");
    try {
      assertEquals((await app1Closed).code, HUB_RECONNECT_CLOSE_CODE);
      assertEquals(await waitForJson(app2), { type: "peer-online" });
      assertEquals(await waitForJson(relay), { type: "peer-online" });
    } finally {
      app2.close();
    }
  } finally {
    app1.close();
    relay.close();
    await hub.close();
  }
});

Deno.test("Deno hub closes a backpressured target with 1013", async () => {
  const hub = startHub({
    isPeerBackpressured: (peer) => peer.role === "relay",
  });
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    await waitForJson(app);
    await waitForJson(relay);

    app.send(JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" }));
    assertEquals((await waitForClose(relay)).code, HUB_BACKPRESSURE_CLOSE_CODE);
  } finally {
    app.close();
    relay.close();
    await hub.close();
  }
});

Deno.test("Deno hub rate limits excessive upgrades by IP", async () => {
  const hub = startHub({
    rateLimit: {
      windowMs: 1000,
      maxConnections: 1,
    },
    getClientIp: () => "rate-limit-test",
  });
  const first = new WebSocket(hub.wsUrl);

  try {
    await waitForOpen(first);
    const response = await rawWebSocketHandshake(hub.port);
    assertEquals(response.startsWith("HTTP/1.1 429 Too Many Requests"), true);
  } finally {
    first.close();
    await hub.close();
  }
});

function startHub(options: DenoHubOptions = {}): TestHub {
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, createHubHandler({
    rateLimit: false,
    ...options,
  }));
  const address = server.addr as Deno.NetAddr;
  return {
    wsUrl: `ws://127.0.0.1:${address.port}${options.path ?? HUB_DEFAULT_PATH}`,
    port: address.port,
    close: () => server.shutdown(),
  };
}

async function connectHub(url: string, pairId: string, role: HubRole): Promise<TrackedSocket> {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  await waitForOpen(socket);
  const tracked = trackSocket(socket);
  socket.send(JSON.stringify({ type: "hello", pairId, role }));
  return tracked;
}

function trackSocket(socket: WebSocket): TrackedSocket {
  socket.binaryType = "arraybuffer";
  const tracked: TrackedSocket = {
    socket,
    messages: [],
    messageWaiters: [],
    closeWaiters: [],
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
  };

  socket.onmessage = (event) => {
    const waiter = tracked.messageWaiters.shift();
    if (waiter) {
      waiter.resolve(event.data);
      return;
    }
    tracked.messages.push(event.data);
  };
  socket.onclose = (event) => {
    tracked.closeState = { code: event.code, reason: event.reason };
    for (const waiter of tracked.closeWaiters.splice(0)) {
      waiter(tracked.closeState);
    }
    const error = new Error(`websocket closed before message: ${event.code}`);
    for (const waiter of tracked.messageWaiters.splice(0)) {
      waiter.reject(error);
    }
  };

  return tracked;
}

function waitForOpen(socket: WebSocket, timeoutMs = 500): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for websocket open"));
    }, timeoutMs);
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("websocket failed before open"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
  });
}

function waitForJson(socket: TrackedSocket): Promise<unknown> {
  return waitForText(socket).then((text) => JSON.parse(text) as unknown);
}

async function waitForText(socket: TrackedSocket, timeoutMs = 500): Promise<string> {
  const data = await waitForMessage(socket, timeoutMs);
  if (typeof data !== "string") {
    throw new Error("expected text websocket message");
  }
  return data;
}

async function waitForArrayBuffer(socket: TrackedSocket, timeoutMs = 500): Promise<ArrayBuffer> {
  const data = await waitForMessage(socket, timeoutMs);
  if (data instanceof ArrayBuffer) return data;
  if (data instanceof Blob) return data.arrayBuffer();
  throw new Error("expected binary websocket message");
}

function waitForMessage(socket: TrackedSocket, timeoutMs = 500): Promise<unknown> {
  const queued = socket.messages.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  if (socket.closeState) {
    return Promise.reject(new Error(`websocket closed before message: ${socket.closeState.code}`));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for websocket message"));
    }, timeoutMs);

    const waiter = {
      resolve: (data: unknown) => {
        cleanup();
        resolve(data);
      },
      reject: (error: Error) => {
        cleanup();
        reject(error);
      },
    };
    const cleanup = () => {
      clearTimeout(timer);
      const index = socket.messageWaiters.indexOf(waiter);
      if (index >= 0) socket.messageWaiters.splice(index, 1);
    };

    socket.messageWaiters.push(waiter);
  });
}

function waitForClose(socket: TrackedSocket, timeoutMs = 500): Promise<{ code: number; reason: string }> {
  if (socket.closeState) return Promise.resolve(socket.closeState);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for websocket close"));
    }, timeoutMs);

    const waiter = (closed: { code: number; reason: string }) => {
      cleanup();
      resolve(closed);
    };
    const cleanup = () => {
      clearTimeout(timer);
      const index = socket.closeWaiters.indexOf(waiter);
      if (index >= 0) socket.closeWaiters.splice(index, 1);
    };

    socket.closeWaiters.push(waiter);
  });
}

async function rawWebSocketHandshake(port: number): Promise<string> {
  const connection = await Deno.connect({ hostname: "127.0.0.1", port });
  try {
    const request = [
      "GET /hub HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n");
    await connection.write(new TextEncoder().encode(request));

    const buffer = new Uint8Array(1024);
    const bytesRead = await connection.read(buffer);
    return new TextDecoder().decode(buffer.subarray(0, bytesRead ?? 0));
  } finally {
    connection.close();
  }
}

function assertEquals(actual: unknown, expected: unknown): void {
  if (!deepEqual(actual, expected)) {
    throw new Error(`assertEquals failed\nactual: ${Deno.inspect(actual)}\nexpected: ${Deno.inspect(expected)}`);
  }
}

function deepEqual(actual: unknown, expected: unknown): boolean {
  if (actual instanceof Uint8Array && expected instanceof Uint8Array) {
    if (actual.byteLength !== expected.byteLength) return false;
    return actual.every((byte, index) => byte === expected[index]);
  }
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}
