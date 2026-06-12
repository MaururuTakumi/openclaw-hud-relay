import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import {
  HUB_BACKPRESSURE_CLOSE_CODE,
  HUB_DEFAULT_BACKPRESSURE_BYTES,
  HUB_DEFAULT_HELLO_TIMEOUT_MS,
  HUB_DEFAULT_IDLE_TIMEOUT_MS,
  HUB_DEFAULT_MAX_FRAME_BYTES,
  HUB_DEFAULT_PATH,
  HUB_DEFAULT_PING_INTERVAL_MS,
  HUB_IDLE_CLOSE_CODE,
  HUB_INVALID_FRAME_CLOSE_CODE,
  HUB_MAX_FRAME_CLOSE_CODE,
  HUB_RECONNECT_CLOSE_CODE,
  type HubControlMessage,
  type HubRole,
} from "../shared/hub-protocol.js";

export {
  HUB_BACKPRESSURE_CLOSE_CODE,
  HUB_DEFAULT_BACKPRESSURE_BYTES,
  HUB_DEFAULT_HELLO_TIMEOUT_MS,
  HUB_DEFAULT_IDLE_TIMEOUT_MS,
  HUB_DEFAULT_MAX_FRAME_BYTES,
  HUB_DEFAULT_PATH,
  HUB_DEFAULT_PING_INTERVAL_MS,
  HUB_IDLE_CLOSE_CODE,
  HUB_INVALID_FRAME_CLOSE_CODE,
  HUB_MAX_FRAME_CLOSE_CODE,
  HUB_RECONNECT_CLOSE_CODE,
  type HubRole,
} from "../shared/hub-protocol.js";

export interface HubPeerState {
  pairId: string;
  role: HubRole;
  ip: string;
  bufferedAmount: number;
}

export interface HubRateLimitOptions {
  windowMs?: number;
  maxConnections?: number;
}

export interface HubServerOptions {
  path?: string;
  maxFrameBytes?: number;
  backpressureBytes?: number;
  idleTimeoutMs?: number;
  pingIntervalMs?: number;
  helloTimeoutMs?: number;
  rateLimit?: false | HubRateLimitOptions;
  getClientIp?: (req: IncomingMessage) => string;
  isPeerBackpressured?: (peer: HubPeerState) => boolean;
}

interface HubConnection {
  socket: WebSocket;
  ip: string;
  lastPongAt: number;
  pairId?: string;
  role?: HubRole;
  heartbeatTimer?: NodeJS.Timeout;
  helloTimer?: NodeJS.Timeout;
}

interface HubRoom {
  app?: HubConnection;
  relay?: HubConnection;
}

interface RateLimitBucket {
  windowStart: number;
  count: number;
}

const DEFAULT_RATE_LIMIT: Required<HubRateLimitOptions> = {
  windowMs: 60 * 1000,
  maxConnections: 120,
};

export function createHubServer(options: HubServerOptions = {}): Server {
  const server = createHttpServer((req, res) => {
    if (req.method === "GET" && requestPath(req) === "/health") {
      writeJson(res, 200, { ok: true });
      return;
    }

    writeJson(res, 404, { error: "not found" });
  });

  attachHubWebSocketServer(server, options);
  return server;
}

export function attachHubWebSocketServer(server: Server, options: HubServerOptions = {}): void {
  const path = options.path ?? HUB_DEFAULT_PATH;
  const maxFrameBytes = options.maxFrameBytes ?? HUB_DEFAULT_MAX_FRAME_BYTES;
  const backpressureBytes = options.backpressureBytes ?? HUB_DEFAULT_BACKPRESSURE_BYTES;
  const idleTimeoutMs = options.idleTimeoutMs ?? HUB_DEFAULT_IDLE_TIMEOUT_MS;
  const pingIntervalMs = options.pingIntervalMs ?? HUB_DEFAULT_PING_INTERVAL_MS;
  const helloTimeoutMs = options.helloTimeoutMs ?? HUB_DEFAULT_HELLO_TIMEOUT_MS;
  const rooms = new Map<string, HubRoom>();
  const clients = new Set<HubConnection>();
  const rateLimitBuckets = new Map<string, RateLimitBucket>();
  const rateLimit = normalizeRateLimit(options.rateLimit);
  const getClientIp = options.getClientIp ?? defaultClientIp;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxFrameBytes,
  });

  server.on("upgrade", (req, socket, head) => {
    if (requestPath(req) !== path) {
      socket.destroy();
      return;
    }

    const ip = getClientIp(req);
    if (rateLimit && !consumeRateLimit(rateLimitBuckets, ip, rateLimit, Date.now())) {
      rejectUpgrade(socket, 429, "Too Many Requests");
      return;
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      wss.emit("connection", client, req, ip);
    });
  });

  wss.on("connection", (socket: WebSocket, _req: IncomingMessage, ip: string) => {
    const client: HubConnection = {
      socket,
      ip,
      lastPongAt: Date.now(),
    };
    clients.add(client);

    client.helloTimer = setTimeout(() => {
      closeQuietly(socket, HUB_INVALID_FRAME_CLOSE_CODE, "hello required");
    }, helloTimeoutMs);
    client.helloTimer.unref?.();

    client.heartbeatTimer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - client.lastPongAt > idleTimeoutMs) {
        closeQuietly(socket, HUB_IDLE_CLOSE_CODE, "idle timeout");
        setTimeout(() => {
          if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        }, 100).unref?.();
        return;
      }
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }, pingIntervalMs);
    client.heartbeatTimer.unref?.();

    socket.on("pong", () => {
      client.lastPongAt = Date.now();
    });

    socket.on("message", (data, isBinary) => {
      if (rawDataByteLength(data) > maxFrameBytes) {
        closeQuietly(socket, HUB_MAX_FRAME_CLOSE_CODE, "frame too large");
        return;
      }

      if (!client.role) {
        handleHello(client, data, isBinary, rooms);
        return;
      }

      handlePeerFrame(client, data, isBinary, rooms, {
        backpressureBytes,
        isPeerBackpressured: options.isPeerBackpressured,
      });
    });

    socket.on("close", () => cleanupClient(client, rooms, clients));
    socket.on("error", () => cleanupClient(client, rooms, clients));
  });

  server.on("close", () => {
    for (const client of clients) {
      closeQuietly(client.socket, 1001, "server closing");
      cleanupClient(client, rooms, clients);
    }
    wss.close();
  });
}

function handleHello(
  client: HubConnection,
  data: RawData,
  isBinary: boolean,
  rooms: Map<string, HubRoom>,
): void {
  if (isBinary) {
    closeQuietly(client.socket, HUB_INVALID_FRAME_CLOSE_CODE, "invalid hello");
    return;
  }

  const hello = parseHello(rawDataToString(data));
  if (!hello) {
    closeQuietly(client.socket, HUB_INVALID_FRAME_CLOSE_CODE, "invalid hello");
    return;
  }

  if (client.helloTimer) {
    clearTimeout(client.helloTimer);
    client.helloTimer = undefined;
  }

  client.pairId = hello.pairId;
  client.role = hello.role;

  const room = getRoom(rooms, hello.pairId);
  const existing = room[hello.role];
  room[hello.role] = client;
  if (existing && existing !== client) {
    closeQuietly(existing.socket, HUB_RECONNECT_CLOSE_CODE, "replaced");
  }

  const peer = oppositePeer(room, hello.role);
  if (peer) {
    sendControl(client, { type: "peer-online" });
    sendControl(peer, { type: "peer-online" });
  }
}

function handlePeerFrame(
  client: HubConnection,
  data: RawData,
  isBinary: boolean,
  rooms: Map<string, HubRoom>,
  options: {
    backpressureBytes: number;
    isPeerBackpressured?: (peer: HubPeerState) => boolean;
  },
): void {
  if (!client.pairId || !client.role) {
    closeQuietly(client.socket, HUB_INVALID_FRAME_CLOSE_CODE, "invalid frame");
    return;
  }

  const room = rooms.get(client.pairId);
  const peer = room ? oppositePeer(room, client.role) : undefined;
  if (!peer || peer.socket.readyState !== WebSocket.OPEN) {
    sendControl(client, { type: "peer-offline" });
    return;
  }

  if (isBackpressured(peer, options)) {
    closeQuietly(peer.socket, HUB_BACKPRESSURE_CLOSE_CODE, "backpressure");
    return;
  }

  peer.socket.send(data, { binary: isBinary }, (error) => {
    if (error) closeQuietly(peer.socket, HUB_BACKPRESSURE_CLOSE_CODE, "backpressure");
  });

  if (isBackpressured(peer, options)) {
    closeQuietly(peer.socket, HUB_BACKPRESSURE_CLOSE_CODE, "backpressure");
  }
}

function cleanupClient(client: HubConnection, rooms: Map<string, HubRoom>, clients: Set<HubConnection>): void {
  if (!clients.delete(client)) return;
  if (client.helloTimer) clearTimeout(client.helloTimer);
  if (client.heartbeatTimer) clearInterval(client.heartbeatTimer);

  if (!client.pairId || !client.role) return;
  const room = rooms.get(client.pairId);
  if (!room || room[client.role] !== client) return;

  delete room[client.role];
  const peer = oppositePeer(room, client.role);
  if (peer) {
    sendControl(peer, { type: "peer-offline" });
  }

  if (!room.app && !room.relay) {
    rooms.delete(client.pairId);
  }
}

function parseHello(text: string): { pairId: string; role: HubRole } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }

  if (!isRecord(parsed) || parsed.type !== "hello") return undefined;
  if (parsed.role !== "app" && parsed.role !== "relay") return undefined;
  if (typeof parsed.pairId !== "string" || !isValidPairId(parsed.pairId)) return undefined;

  return {
    pairId: parsed.pairId.trim(),
    role: parsed.role,
  };
}

function isValidPairId(pairId: string): boolean {
  const normalized = pairId.trim();
  if (!/^[A-Za-z0-9_-]{22}$/.test(normalized)) return false;

  const decoded = Buffer.from(normalized, "base64url");
  return decoded.byteLength === 16 && decoded.toString("base64url") === normalized;
}

function getRoom(rooms: Map<string, HubRoom>, pairId: string): HubRoom {
  const existing = rooms.get(pairId);
  if (existing) return existing;
  const room: HubRoom = {};
  rooms.set(pairId, room);
  return room;
}

function oppositePeer(room: HubRoom, role: HubRole): HubConnection | undefined {
  return role === "app" ? room.relay : room.app;
}

function sendControl(peer: HubConnection, payload: HubControlMessage): void {
  if (peer.socket.readyState === WebSocket.OPEN) {
    peer.socket.send(JSON.stringify(payload));
  }
}

function isBackpressured(
  peer: HubConnection,
  options: {
    backpressureBytes: number;
    isPeerBackpressured?: (peer: HubPeerState) => boolean;
  },
): boolean {
  if (!peer.pairId || !peer.role) return false;
  if (options.isPeerBackpressured?.({
    pairId: peer.pairId,
    role: peer.role,
    ip: peer.ip,
    bufferedAmount: peer.socket.bufferedAmount,
  })) {
    return true;
  }
  return peer.socket.bufferedAmount > options.backpressureBytes;
}

function normalizeRateLimit(rateLimit: HubServerOptions["rateLimit"]): Required<HubRateLimitOptions> | false {
  if (rateLimit === false) return false;
  return {
    windowMs: rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
    maxConnections: rateLimit?.maxConnections ?? DEFAULT_RATE_LIMIT.maxConnections,
  };
}

function consumeRateLimit(
  buckets: Map<string, RateLimitBucket>,
  ip: string,
  options: Required<HubRateLimitOptions>,
  now: number,
): boolean {
  const existing = buckets.get(ip);
  if (!existing || now - existing.windowStart >= options.windowMs) {
    buckets.set(ip, { windowStart: now, count: 1 });
    return true;
  }

  existing.count += 1;
  return existing.count <= options.maxConnections;
}

function defaultClientIp(req: IncomingMessage): string {
  const forwardedFor = req.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor.trim()) {
    return forwardedFor.split(",")[0].trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.write([
    `HTTP/1.1 ${status} ${reason}`,
    "Connection: close",
    "Content-Length: 0",
    "",
    "",
  ].join("\r\n"));
  socket.destroy();
}

function requestPath(req: IncomingMessage): string {
  return new URL(req.url ?? "/", "http://localhost").pathname;
}

function rawDataToString(data: RawData): string {
  return rawDataToBuffer(data).toString("utf8");
}

function rawDataByteLength(data: RawData): number {
  return rawDataToBuffer(data).byteLength;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function writeJson(res: ServerResponse, statusCode: number, body: object): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function closeQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      socket.close(code, reason);
    }
  } catch {
    // Closing is best-effort; do not surface frame contents through errors.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
