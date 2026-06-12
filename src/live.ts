import type { IncomingMessage, Server } from "node:http";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { safeEquals } from "./auth.js";
import type { RelayConfig } from "./config.js";

export const GEMINI_LIVE_AUDIO_MIME = "audio/pcm;rate=16000";
export const GEMINI_LIVE_WS_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const LIVE_UNAUTHORIZED_CLOSE_CODE = 4401;

const AUTH_TIMEOUT_MS = 5000;
const FINALIZE_DELAY_MS = 1200;
const TURN_COMPLETE_GRACE_MS = 250;
const MAX_PENDING_AUDIO_BYTES = 2 * 1024 * 1024;

export interface LiveRelayOptions {
  geminiEndpoint?: string;
  finalizeDelayMs?: number;
  turnCompleteGraceMs?: number;
  authTimeoutMs?: number;
}

export type LiveSessionErrorCode = "gemini_unavailable";

export type LiveSessionEvent =
  | { type: "ready" }
  | { type: "partial"; text: string }
  | { type: "final"; text: string }
  | { type: "error"; code: LiveSessionErrorCode; message: string };

export interface LiveSessionCallbacks {
  onReady?: () => void;
  onPartial?: (text: string) => void;
  onFinal?: (text: string) => void;
  onError?: (event: Extract<LiveSessionEvent, { type: "error" }>) => void;
}

export interface LiveTranscriptionSession {
  start(): void;
  sendAudio(chunk: Buffer): boolean;
  stop(): void;
  close(): void;
}

type LiveClientMessage =
  | { type: "auth"; secret: string; sessionKey?: string }
  | { type: "audio"; data: string }
  | { type: "stop" };

export function attachLiveWebSocketRelay(
  server: Server,
  config: RelayConfig,
  options: LiveRelayOptions = {},
): void {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();

  server.on("upgrade", (req, socket, head) => {
    if (requestPath(req) !== "/live") {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      wss.emit("connection", client, req);
    });
  });

  wss.on("connection", (client) => {
    clients.add(client);
    handleLiveClient(client, config, options);
    client.on("close", () => clients.delete(client));
  });

  server.on("close", () => {
    for (const client of clients) {
      closeQuietly(client, 1001, "server closing");
    }
    wss.close();
  });
}

export function buildGeminiLiveSetup(model: string): object {
  return {
    setup: {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
      },
      inputAudioTranscription: {},
    },
  };
}

export function buildGeminiAudioMessage(audioBuffer: Buffer): object {
  return {
    realtimeInput: {
      audio: {
        data: audioBuffer.toString("base64"),
        mimeType: GEMINI_LIVE_AUDIO_MIME,
      },
    },
  };
}

export function buildGeminiAudioStreamEndMessage(): object {
  return {
    realtimeInput: {
      audioStreamEnd: true,
    },
  };
}

export function createGeminiLiveUrl(apiKey: string, endpoint = GEMINI_LIVE_WS_ENDPOINT): string {
  const url = new URL(endpoint);
  url.searchParams.set("key", apiKey);
  return url.toString();
}

export function extractInputTranscriptionText(message: unknown): string {
  if (!isRecord(message)) return "";
  const serverContent = message.serverContent;
  if (!isRecord(serverContent)) return "";
  const inputTranscription = serverContent.inputTranscription;
  if (!isRecord(inputTranscription)) return "";
  return typeof inputTranscription.text === "string" ? inputTranscription.text : "";
}

export function mergeTranscript(current: string, next: string): string {
  if (!next) return current;
  if (!current) return next;
  if (next.startsWith(current)) return next;
  if (current.endsWith(next)) return current;
  return `${current}${next}`;
}

export function createGeminiLiveTranscriptionSession(
  config: RelayConfig,
  callbacks: LiveSessionCallbacks,
  options: LiveRelayOptions = {},
): LiveTranscriptionSession {
  return new GeminiLiveTranscriptionSession(config, callbacks, options);
}

class GeminiLiveTranscriptionSession implements LiveTranscriptionSession {
  private closed = false;
  private stopping = false;
  private transcript = "";
  private geminiReady = false;
  private pendingAudioBytes = 0;
  private pendingAudio: Buffer[] = [];
  private gemini: WebSocket | undefined;
  private finalizeTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly config: RelayConfig,
    private readonly callbacks: LiveSessionCallbacks,
    private readonly options: LiveRelayOptions,
  ) {}

  start(): void {
    if (this.closed || this.gemini) return;

    const apiKey = this.config.geminiTtsApiKey;
    if (!apiKey) {
      this.emitUnavailable();
      return;
    }

    this.gemini = new WebSocket(createGeminiLiveUrl(apiKey, this.options.geminiEndpoint));
    this.gemini.on("open", () => {
      this.gemini?.send(JSON.stringify(buildGeminiLiveSetup(this.config.geminiLiveModel)));
    });
    this.gemini.on("message", (data) => this.handleGeminiMessage(data));
    this.gemini.on("error", () => this.emitUnavailable());
    this.gemini.on("close", () => {
      if (!this.closed && !this.stopping) this.emitUnavailable();
    });
  }

  sendAudio(chunk: Buffer): boolean {
    if (chunk.length === 0) return true;
    if (this.closed) return false;
    if (!this.gemini || this.gemini.readyState === WebSocket.CLOSING || this.gemini.readyState === WebSocket.CLOSED) {
      this.emitUnavailable();
      return false;
    }
    if (this.geminiReady && this.gemini.readyState === WebSocket.OPEN) {
      this.gemini.send(JSON.stringify(buildGeminiAudioMessage(chunk)));
      return true;
    }

    this.pendingAudioBytes += chunk.length;
    if (this.pendingAudioBytes > MAX_PENDING_AUDIO_BYTES) {
      this.emitUnavailable();
      return false;
    }
    this.pendingAudio.push(chunk);
    return true;
  }

  stop(): void {
    this.finalize();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.finalizeTimer) clearTimeout(this.finalizeTimer);
    if (this.gemini) closeQuietly(this.gemini, 1000, "live session closed");
  }

  private handleGeminiMessage(data: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToBuffer(data).toString("utf8"));
    } catch {
      return;
    }

    if (isRecord(parsed) && isRecord(parsed.setupComplete)) {
      this.geminiReady = true;
      this.callbacks.onReady?.();
      this.flushPendingAudio();
      return;
    }

    const nextText = extractInputTranscriptionText(parsed);
    if (nextText) {
      this.transcript = mergeTranscript(this.transcript, nextText);
      this.callbacks.onPartial?.(this.transcript);
    }

    const serverContent = isRecord(parsed) ? parsed.serverContent : undefined;
    if (this.stopping && isRecord(serverContent)
      && (serverContent.turnComplete === true || serverContent.generationComplete === true)) {
      this.scheduleFinal(this.options.turnCompleteGraceMs ?? TURN_COMPLETE_GRACE_MS);
    }
  }

  private flushPendingAudio(): void {
    if (!this.geminiReady || !this.gemini || this.gemini.readyState !== WebSocket.OPEN) return;
    for (const chunk of this.pendingAudio) {
      this.gemini.send(JSON.stringify(buildGeminiAudioMessage(chunk)));
    }
    this.pendingAudio = [];
    this.pendingAudioBytes = 0;
    if (this.stopping) {
      this.gemini.send(JSON.stringify(buildGeminiAudioStreamEndMessage()));
    }
  }

  private sendFinalAndClose(): void {
    if (this.closed) return;
    this.callbacks.onFinal?.(this.transcript.trim());
    this.close();
  }

  private scheduleFinal(delayMs: number): void {
    if (this.finalizeTimer) clearTimeout(this.finalizeTimer);
    this.finalizeTimer = setTimeout(() => this.sendFinalAndClose(), delayMs);
  }

  private finalize(): void {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    if (this.geminiReady && this.gemini?.readyState === WebSocket.OPEN) {
      this.gemini.send(JSON.stringify(buildGeminiAudioStreamEndMessage()));
    }
    this.scheduleFinal(this.options.finalizeDelayMs ?? FINALIZE_DELAY_MS);
  }

  private emitUnavailable(): void {
    if (this.closed) return;
    this.callbacks.onError?.({
      type: "error",
      code: "gemini_unavailable",
      message: "live transcription unavailable",
    });
    this.close();
  }
}

function handleLiveClient(client: WebSocket, config: RelayConfig, options: LiveRelayOptions): void {
  let authenticated = false;
  let closed = false;
  let session: LiveTranscriptionSession | undefined;
  const authTimeout = setTimeout(() => {
    if (!authenticated) closeUnauthorized(client);
  }, options.authTimeoutMs ?? AUTH_TIMEOUT_MS);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(authTimeout);
    session?.close();
  };

  const sendClientJson = (payload: object) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(payload));
    }
  };

  const closeWithError = (event: Extract<LiveSessionEvent, { type: "error" }>) => {
    if (closed) return;
    sendClientJson({ type: "error", code: event.code });
    cleanup();
    closeQuietly(client, 1011, "gemini unavailable");
  };

  const queueOrSendAudio = (chunk: Buffer) => {
    if (!session?.sendAudio(chunk)) {
      closeWithError({
        type: "error",
        code: "gemini_unavailable",
        message: "live transcription unavailable",
      });
    }
  };

  client.on("message", (data, isBinary) => {
    if (closed) return;

    if (!authenticated) {
      if (isBinary) {
        closeUnauthorized(client);
        return;
      }

      const auth = parseClientJson(rawDataToBuffer(data));
      if (!isAuthMessage(auth) || !safeEquals(auth.secret, config.relaySharedSecret)) {
        closeUnauthorized(client);
        return;
      }

      authenticated = true;
      clearTimeout(authTimeout);
      session = createGeminiLiveTranscriptionSession(config, {
        onReady: () => sendClientJson({ type: "ready" }),
        onPartial: (text) => sendClientJson({ type: "partial", text }),
        onFinal: (text) => {
          sendClientJson({ type: "final", text });
          cleanup();
          closeQuietly(client, 1000, "live complete");
        },
        onError: closeWithError,
      }, options);
      session.start();
      return;
    }

    if (isBinary) {
      queueOrSendAudio(rawDataToBuffer(data));
      return;
    }

    const message = parseClientJson(rawDataToBuffer(data));
    if (!isClientMessage(message)) return;

    if (message.type === "stop") {
      session?.stop();
      return;
    }

    if (message.type === "audio") {
      queueOrSendAudio(Buffer.from(message.data, "base64"));
    }
  });

  client.on("close", cleanup);
  client.on("error", cleanup);
}

function requestPath(req: IncomingMessage): string {
  return new URL(req.url ?? "/", "http://localhost").pathname;
}

function parseClientJson(data: Buffer): unknown {
  try {
    return JSON.parse(data.toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function isAuthMessage(message: unknown): message is Extract<LiveClientMessage, { type: "auth" }> {
  return isRecord(message)
    && message.type === "auth"
    && typeof message.secret === "string"
    && (message.sessionKey === undefined || typeof message.sessionKey === "string");
}

function isClientMessage(message: unknown): message is LiveClientMessage {
  if (!isRecord(message) || typeof message.type !== "string") return false;
  if (message.type === "stop") return true;
  if (message.type === "audio") return typeof message.data === "string";
  return isAuthMessage(message);
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function closeUnauthorized(client: WebSocket): void {
  closeQuietly(client, LIVE_UNAUTHORIZED_CLOSE_CODE, "unauthorized");
}

function closeQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      socket.close(code, reason);
    }
  } catch {
    // The close path is best effort and must not surface secrets through errors.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
