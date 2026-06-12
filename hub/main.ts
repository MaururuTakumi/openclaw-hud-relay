import {
  HUB_BACKPRESSURE_CLOSE_CODE,
  HUB_DEFAULT_BACKPRESSURE_BYTES,
  HUB_DEFAULT_HELLO_TIMEOUT_MS,
  HUB_DEFAULT_IDLE_TIMEOUT_MS,
  HUB_DEFAULT_MAX_FRAME_BYTES,
  HUB_DEFAULT_PATH,
  HUB_INVALID_FRAME_CLOSE_CODE,
  HUB_MAX_FRAME_CLOSE_CODE,
  HUB_RECONNECT_CLOSE_CODE,
  type HubControlMessage,
  type HubRole,
} from "../shared/hub-protocol.ts";

export interface DenoHubPeerState {
  pairId: string;
  role: HubRole;
  ip: string;
  bufferedAmount: number;
}

export interface DenoHubRateLimitOptions {
  windowMs?: number;
  maxConnections?: number;
}

export interface DenoHubOptions {
  path?: string;
  maxFrameBytes?: number;
  backpressureBytes?: number;
  idleTimeoutMs?: number;
  helloTimeoutMs?: number;
  rateLimit?: false | DenoHubRateLimitOptions;
  getClientIp?: (request: Request) => string;
  isPeerBackpressured?: (peer: DenoHubPeerState) => boolean;
}

interface HubConnection {
  socket: WebSocket;
  ip: string;
  pairId?: string;
  role?: HubRole;
  helloTimer?: number;
}

interface HubRoom {
  app?: HubConnection;
  relay?: HubConnection;
}

interface RateLimitBucket {
  windowStart: number;
  count: number;
}

type WebSocketSendData = string | ArrayBufferLike | ArrayBufferView | Blob;

const DEFAULT_RATE_LIMIT: Required<DenoHubRateLimitOptions> = {
  windowMs: 60 * 1000,
  maxConnections: 120,
};

const TEXT_ENCODER = new TextEncoder();

// Manual local check: deno run --allow-net --allow-env hub/main.ts, then connect to ws://127.0.0.1:8789/hub.
export function serveHub(options: DenoHubOptions = {}): Deno.HttpServer<Deno.NetAddr> {
  const port = Number(Deno.env.get("PORT") ?? Deno.env.get("HUB_PORT") ?? "8789");
  const hostname = Deno.env.get("HUB_HOST") ?? "0.0.0.0";
  return Deno.serve({ hostname, port }, createHubHandler(options));
}

export function createHubHandler(options: DenoHubOptions = {}): (request: Request) => Response {
  const path = options.path ?? HUB_DEFAULT_PATH;
  const maxFrameBytes = options.maxFrameBytes ?? HUB_DEFAULT_MAX_FRAME_BYTES;
  const backpressureBytes = options.backpressureBytes ?? HUB_DEFAULT_BACKPRESSURE_BYTES;
  const idleTimeoutMs = options.idleTimeoutMs ?? HUB_DEFAULT_IDLE_TIMEOUT_MS;
  const helloTimeoutMs = options.helloTimeoutMs ?? HUB_DEFAULT_HELLO_TIMEOUT_MS;
  const rooms = new Map<string, HubRoom>();
  const clients = new Set<HubConnection>();
  const rateLimitBuckets = new Map<string, RateLimitBucket>();
  const rateLimit = normalizeRateLimit(options.rateLimit);
  const getClientIp = options.getClientIp ?? defaultClientIp;

  return (request: Request): Response => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(200, { ok: true });
    }

    if (url.pathname !== path) {
      return jsonResponse(404, { error: "not found" });
    }

    if (!isWebSocketUpgrade(request)) {
      return jsonResponse(404, { error: "not found" });
    }

    const ip = getClientIp(request);
    if (rateLimit && !consumeRateLimit(rateLimitBuckets, ip, rateLimit, Date.now())) {
      return new Response(null, { status: 429, statusText: "Too Many Requests" });
    }

    const { socket, response } = Deno.upgradeWebSocket(request, {
      // Deno exposes protocol heartbeat through this native idle timeout rather
      // than a userland ping() method. Avoid app-level ping frames so hub traffic
      // stays limited to peer-online/offline and opaque forwarded payloads.
      idleTimeout: Math.max(1, Math.ceil(idleTimeoutMs / 1000)),
    });
    socket.binaryType = "arraybuffer";

    const client: HubConnection = {
      socket,
      ip,
    };
    clients.add(client);

    client.helloTimer = setTimeout(() => {
      closeQuietly(socket, HUB_INVALID_FRAME_CLOSE_CODE, "hello required");
    }, helloTimeoutMs);

    socket.onmessage = (event) => {
      handleMessage(client, event.data, rooms, {
        maxFrameBytes,
        backpressureBytes,
        isPeerBackpressured: options.isPeerBackpressured,
      });
    };
    socket.onclose = () => cleanupClient(client, rooms, clients);
    socket.onerror = () => cleanupClient(client, rooms, clients);

    return response;
  };
}

function handleMessage(
  client: HubConnection,
  data: unknown,
  rooms: Map<string, HubRoom>,
  options: {
    maxFrameBytes: number;
    backpressureBytes: number;
    isPeerBackpressured?: (peer: DenoHubPeerState) => boolean;
  },
): void {
  if (frameByteLength(data) > options.maxFrameBytes) {
    closeQuietly(client.socket, HUB_MAX_FRAME_CLOSE_CODE, "frame too large");
    return;
  }

  if (!client.role) {
    handleHello(client, data, rooms);
    return;
  }

  handlePeerFrame(client, data, rooms, {
    backpressureBytes: options.backpressureBytes,
    isPeerBackpressured: options.isPeerBackpressured,
  });
}

function handleHello(client: HubConnection, data: unknown, rooms: Map<string, HubRoom>): void {
  if (typeof data !== "string") {
    closeQuietly(client.socket, HUB_INVALID_FRAME_CLOSE_CODE, "invalid hello");
    return;
  }

  const hello = parseHello(data);
  if (!hello) {
    closeQuietly(client.socket, HUB_INVALID_FRAME_CLOSE_CODE, "invalid hello");
    return;
  }

  if (client.helloTimer !== undefined) {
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
  data: unknown,
  rooms: Map<string, HubRoom>,
  options: {
    backpressureBytes: number;
    isPeerBackpressured?: (peer: DenoHubPeerState) => boolean;
  },
): void {
  if (!client.pairId || !client.role || !isWebSocketSendData(data)) {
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

  try {
    peer.socket.send(data);
  } catch {
    closeQuietly(peer.socket, HUB_BACKPRESSURE_CLOSE_CODE, "backpressure");
    return;
  }

  if (isBackpressured(peer, options)) {
    closeQuietly(peer.socket, HUB_BACKPRESSURE_CLOSE_CODE, "backpressure");
  }
}

function cleanupClient(client: HubConnection, rooms: Map<string, HubRoom>, clients: Set<HubConnection>): void {
  if (!clients.delete(client)) return;
  if (client.helloTimer !== undefined) clearTimeout(client.helloTimer);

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

  const decoded = base64UrlToBytes(normalized);
  return decoded?.byteLength === 16 && bytesToBase64Url(decoded) === normalized;
}

function base64UrlToBytes(value: string): Uint8Array | undefined {
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return undefined;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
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
    isPeerBackpressured?: (peer: DenoHubPeerState) => boolean;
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

function normalizeRateLimit(rateLimit: DenoHubOptions["rateLimit"]): Required<DenoHubRateLimitOptions> | false {
  if (rateLimit === false) return false;
  return {
    windowMs: rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
    maxConnections: rateLimit?.maxConnections ?? DEFAULT_RATE_LIMIT.maxConnections,
  };
}

function consumeRateLimit(
  buckets: Map<string, RateLimitBucket>,
  ip: string,
  options: Required<DenoHubRateLimitOptions>,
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

function defaultClientIp(request: Request): string {
  const connectingIp = request.headers.get("cf-connecting-ip");
  if (connectingIp?.trim()) return connectingIp.trim();

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor?.trim()) {
    return forwardedFor.split(",")[0]?.trim() || "unknown";
  }

  return "unknown";
}

function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get("upgrade");
  return upgrade?.toLowerCase() === "websocket";
}

function frameByteLength(data: unknown): number {
  if (typeof data === "string") return TEXT_ENCODER.encode(data).byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (data instanceof Blob) return data.size;
  return Number.POSITIVE_INFINITY;
}

function isWebSocketSendData(data: unknown): data is WebSocketSendData {
  return typeof data === "string" || data instanceof ArrayBuffer || ArrayBuffer.isView(data) || data instanceof Blob;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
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

if (import.meta.main) {
  serveHub();
}
