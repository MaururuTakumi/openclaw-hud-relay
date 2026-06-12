import assert from "node:assert/strict";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import test from "node:test";
import WebSocket, { type RawData } from "ws";
import {
  createHubServer,
  HUB_BACKPRESSURE_CLOSE_CODE,
  HUB_DEFAULT_PATH,
  HUB_IDLE_CLOSE_CODE,
  HUB_INVALID_FRAME_CLOSE_CODE,
  HUB_MAX_FRAME_CLOSE_CODE,
  HUB_RECONNECT_CLOSE_CODE,
  type HubRole,
  type HubServerOptions,
} from "../src/hub.js";

const PAIR_ID = Buffer.alloc(16, 1).toString("base64url");

interface TestHubSocket {
  socket: WebSocket;
  messages: string[];
  messageWaiters: Array<{ resolve: (text: string) => void; reject: (error: Error) => void }>;
  closeState?: { code: number; reason: string };
  closeWaiters: Array<(closed: { code: number; reason: string }) => void>;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
}

test("hub pairs app and relay clients and forwards opaque E2EE frames unchanged", async () => {
  const hub = await startHub();
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    assert.deepEqual(await waitForJson(app), { type: "peer-online" });
    assert.deepEqual(await waitForJson(relay), { type: "peer-online" });

    const appFrame = JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" });
    app.send(appFrame);
    assert.equal(await waitForText(relay), appFrame);

    const relayFrame = JSON.stringify({ v: 2, dir: "r", seq: 1, ct: "BAUG" });
    relay.send(relayFrame);
    assert.equal(await waitForText(app), relayFrame);
  } finally {
    app.close();
    relay.close();
    await hub.close();
  }
});

test("hub forwards E2EE frame contents opaquely without seq or direction validation", async () => {
  const hub = await startHub();
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    await waitForJson(app);
    await waitForJson(relay);

    const wrongDirection = JSON.stringify({ v: 2, dir: "r", seq: 0, ct: "not-base64" });
    app.send(wrongDirection);
    assert.equal(await waitForText(relay), wrongDirection);

    const repeatedSeq = JSON.stringify({ v: 2, dir: "a", seq: 0, ct: "still-opaque" });
    app.send(repeatedSeq);
    assert.equal(await waitForText(relay), repeatedSeq);

    const nonJson = "opaque encrypted frame";
    relay.send(nonJson);
    assert.equal(await waitForText(app), nonJson);

    const binaryPayload = Buffer.from([0, 1, 2, 3]);
    const binaryReceived = once(app.socket, "message") as Promise<[RawData, boolean]>;
    relay.send(binaryPayload);
    const [binaryData, isBinary] = await binaryReceived;
    assert.equal(isBinary, true);
    assert.deepEqual(rawDataToBuffer(binaryData), binaryPayload);
  } finally {
    app.close();
    relay.close();
    await hub.close();
  }
});

test("hub reports peer-offline without buffering messages", async () => {
  const hub = await startHub();
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");

  try {
    app.send(JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" }));
    assert.deepEqual(await waitForJson(app), { type: "peer-offline" });

    const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");
    try {
      assert.deepEqual(await waitForJson(app), { type: "peer-online" });
      assert.deepEqual(await waitForJson(relay), { type: "peer-online" });
      await assertNoMessage(relay);
    } finally {
      relay.close();
    }
  } finally {
    app.close();
    await hub.close();
  }
});

test("hub sends peer-offline when a paired peer disconnects", async () => {
  const hub = await startHub();
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    await waitForJson(app);
    await waitForJson(relay);

    relay.close(1000, "done");
    assert.deepEqual(await waitForJson(app), { type: "peer-offline" });
  } finally {
    app.close();
    relay.close();
    await hub.close();
  }
});

test("hub reconnect for the same role wins and closes the old socket with 4000", async () => {
  const hub = await startHub();
  const app1 = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    await waitForJson(app1);
    await waitForJson(relay);

    const app1Closed = waitForClose(app1);
    const app2 = await connectHub(hub.wsUrl, PAIR_ID, "app");
    try {
      assert.equal((await app1Closed).code, HUB_RECONNECT_CLOSE_CODE);
      assert.deepEqual(await waitForJson(app2), { type: "peer-online" });
      assert.deepEqual(await waitForJson(relay), { type: "peer-online" });

      const relayFrame = JSON.stringify({ v: 2, dir: "r", seq: 1, ct: "BAUG" });
      relay.send(relayFrame);
      assert.equal(await waitForText(app2), relayFrame);
    } finally {
      app2.close();
    }
  } finally {
    app1.close();
    relay.close();
    await hub.close();
  }
});

test("hub isolates rooms by pairId", async () => {
  const hub = await startHub();
  const appA = await connectHub(hub.wsUrl, pairId(2), "app");
  const relayA = await connectHub(hub.wsUrl, pairId(2), "relay");
  const relayB = await connectHub(hub.wsUrl, pairId(3), "relay");

  try {
    await waitForJson(appA);
    await waitForJson(relayA);

    const appFrame = JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" });
    appA.send(appFrame);
    assert.equal(await waitForText(relayA), appFrame);
    await assertNoMessage(relayB);
  } finally {
    appA.close();
    relayA.close();
    relayB.close();
    await hub.close();
  }
});

test("hub rejects malformed hello", async () => {
  const hub = await startHub();
  const invalid = trackSocket(new WebSocket(hub.wsUrl));
  let weakPair: TestHubSocket | undefined;

  try {
    await once(invalid.socket, "open");
    invalid.send(JSON.stringify({ type: "hello", pairId: "short", role: "app" }));
    assert.equal((await waitForClose(invalid)).code, HUB_INVALID_FRAME_CLOSE_CODE);

    weakPair = trackSocket(new WebSocket(hub.wsUrl));
    await once(weakPair.socket, "open");
    weakPair.send(JSON.stringify({
      type: "hello",
      pairId: Buffer.alloc(17, 1).toString("base64url"),
      role: "app",
    }));
    assert.equal((await waitForClose(weakPair)).code, HUB_INVALID_FRAME_CLOSE_CODE);
  } finally {
    invalid.close();
    weakPair?.close();
    await hub.close();
  }
});

test("hub rejects frames over the configured max frame size", async () => {
  const hub = await startHub({ maxFrameBytes: 128 });
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");

  try {
    app.send("x".repeat(129));
    assert.equal((await waitForClose(app)).code, HUB_MAX_FRAME_CLOSE_CODE);
  } finally {
    app.close();
    await hub.close();
  }
});

test("hub closes the backpressured target with 1013", async () => {
  const hub = await startHub({
    isPeerBackpressured: (peer) => peer.role === "relay",
  });
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app");
  const relay = await connectHub(hub.wsUrl, PAIR_ID, "relay");

  try {
    await waitForJson(app);
    await waitForJson(relay);

    app.send(JSON.stringify({ v: 2, dir: "a", seq: 1, ct: "AQID" }));
    assert.equal((await waitForClose(relay)).code, HUB_BACKPRESSURE_CLOSE_CODE);
  } finally {
    app.close();
    relay.close();
    await hub.close();
  }
});

test("hub idle heartbeat closes clients that do not pong", async () => {
  const hub = await startHub({
    idleTimeoutMs: 25,
    pingIntervalMs: 10,
  });
  const app = await connectHub(hub.wsUrl, PAIR_ID, "app", { autoPong: false });

  try {
    assert.equal((await waitForClose(app, 1000)).code, HUB_IDLE_CLOSE_CODE);
  } finally {
    app.close();
    await hub.close();
  }
});

test("hub rate limits excessive upgrades by IP", async () => {
  const hub = await startHub({
    rateLimit: {
      windowMs: 1000,
      maxConnections: 1,
    },
  });
  const first = new WebSocket(hub.wsUrl);
  const second = new WebSocket(hub.wsUrl);

  try {
    await once(first, "open");
    const response = await waitForUnexpectedResponse(second);
    assert.equal(response.statusCode, 429);
  } finally {
    closeRawSocket(first);
    closeRawSocket(second);
    await hub.close();
  }
});

async function startHub(options: HubServerOptions = {}) {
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

async function connectHub(
  url: string,
  pairId: string,
  role: HubRole,
  options?: WebSocket.ClientOptions,
): Promise<TestHubSocket> {
  const socket = new WebSocket(url, options);
  await once(socket, "open");
  const tracked = trackSocket(socket);
  socket.send(JSON.stringify({ type: "hello", pairId, role }));
  return tracked;
}

function trackSocket(socket: WebSocket): TestHubSocket {
  const tracked: TestHubSocket = {
    socket,
    messages: [],
    messageWaiters: [],
    closeWaiters: [],
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
  };

  socket.on("message", (data) => {
    const text = rawDataToBuffer(data).toString("utf8");
    const waiter = tracked.messageWaiters.shift();
    if (waiter) {
      waiter.resolve(text);
      return;
    }
    tracked.messages.push(text);
  });
  socket.on("close", (code, reason) => {
    tracked.closeState = { code, reason: reason.toString("utf8") };
    for (const waiter of tracked.closeWaiters.splice(0)) {
      waiter(tracked.closeState);
    }
    const error = new Error(`websocket closed before message: ${code}`);
    for (const waiter of tracked.messageWaiters.splice(0)) {
      waiter.reject(error);
    }
  });

  return tracked;
}

function pairId(fill: number): string {
  return Buffer.alloc(16, fill).toString("base64url");
}

function waitForJson(socket: TestHubSocket, timeoutMs = 500): Promise<unknown> {
  return waitForText(socket, timeoutMs).then((text) => JSON.parse(text) as unknown);
}

function waitForText(socket: TestHubSocket, timeoutMs = 500): Promise<string> {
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
      const index = socket.messageWaiters.indexOf(waiter);
      if (index >= 0) socket.messageWaiters.splice(index, 1);
    };

    socket.messageWaiters.push(waiter);
  });
}

function assertNoMessage(socket: TestHubSocket, timeoutMs = 100): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.messages.length > 0) {
      reject(new Error(`unexpected websocket message: ${socket.messages[0]}`));
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);

    const waiter = {
      resolve: (text: string) => {
        cleanup();
        reject(new Error(`unexpected websocket message: ${text}`));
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

function waitForClose(socket: TestHubSocket, timeoutMs = 500): Promise<{ code: number; reason: string }> {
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

function waitForUnexpectedResponse(socket: WebSocket): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for unexpected response"));
    }, 500);

    const onUnexpectedResponse = (_req: unknown, res: { statusCode?: number }) => {
      cleanup();
      resolve({ statusCode: res.statusCode ?? 0 });
    };
    const onOpen = () => {
      cleanup();
      reject(new Error("websocket opened despite expected rate limit"));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("unexpected-response", onUnexpectedResponse);
      socket.off("open", onOpen);
      socket.off("error", onError);
    };

    socket.on("unexpected-response", onUnexpectedResponse);
    socket.on("open", onOpen);
    socket.on("error", onError);
  });
}

function closeRawSocket(socket: WebSocket): void {
  try {
    if (socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
  } catch {
    // Test cleanup should not mask the assertion result.
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
