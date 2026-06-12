import { webcrypto } from "node:crypto";
import type { Server } from "node:http";
import WebSocket, { type RawData } from "ws";
import {
  E2eeSessionHandshake,
  E2eeProtocolError,
  isE2eeInitMessage,
  type E2eeFrame,
  type E2eePlaintext,
  type E2eeRandomCryptoProvider,
} from "../shared/e2ee.js";
import type { RelayConfig } from "./config.js";
import {
  createGeminiLiveTranscriptionSession,
  type LiveRelayOptions,
  type LiveTranscriptionSession,
} from "./live.js";
import { BackendError, OpenClawError, type OpenClawAskResult } from "./openclaw.js";
import { WhisperError } from "./whisper.js";

export type RelayHubAskHandler = (input: { text: string; sessionKey: string }) => Promise<OpenClawAskResult>;
export type RelayHubTranscribeHandler = (input: { audioBuffer: Buffer }) => Promise<string>;

export interface RelayHubConnectorOptions extends E2eeRandomCryptoProvider {
  hubUrl: string;
  pairId: string;
  e2eKey: string;
  sessionKey: string;
  ask: RelayHubAskHandler;
  transcribe: RelayHubTranscribeHandler;
  live?: false | {
    config: RelayConfig;
    options?: LiveRelayOptions;
  };
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

export interface RelayHubConnector {
  start(): void;
  stop(): Promise<void>;
  isPeerOnline(): boolean;
}

type HubControlMessage = { type: "peer-online" } | { type: "peer-offline" };

const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 500;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 60_000;
const NODE_CRYPTO = webcrypto as unknown as Pick<Crypto, "subtle" | "getRandomValues">;

export function createRelayHubConnector(options: RelayHubConnectorOptions): RelayHubConnector {
  return new RelayHubConnectorImpl(options);
}

export function attachRelayHubConnector(server: Server, options: RelayHubConnectorOptions): RelayHubConnector {
  const connector = createRelayHubConnector(options);

  server.on("listening", () => connector.start());
  server.on("close", () => {
    void connector.stop();
  });

  return connector;
}

class RelayHubConnectorImpl implements RelayHubConnector {
  private socket?: WebSocket;
  private session?: E2eeSessionHandshake;
  private reconnectTimer?: NodeJS.Timeout;
  private stopped = true;
  private started = false;
  private helloSent = false;
  private peerOnline = false;
  private reconnectDelayMs: number;
  private inboundQueue: Promise<void> = Promise.resolve();
  private sendQueue: Promise<void> = Promise.resolve();
  private liveSession?: LiveTranscriptionSession;

  constructor(private readonly options: RelayHubConnectorOptions) {
    this.reconnectDelayMs = options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.helloSent = false;
    this.session = undefined;
    this.peerOnline = false;
    this.closeLiveSession();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    const socket = this.socket;
    this.socket = undefined;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;

    await new Promise<void>((resolve) => {
      const done = () => resolve();
      socket.once("close", done);
      try {
        if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
          socket.close(1000, "relay stopping");
        } else {
          done();
        }
      } catch {
        done();
      }
      setTimeout(done, 100).unref?.();
    });
  }

  isPeerOnline(): boolean {
    return this.peerOnline;
  }

  private async connect(): Promise<void> {
    try {
      if (this.stopped) return;

      const socket = new WebSocket(this.options.hubUrl);
      this.socket = socket;
      this.helloSent = false;
      this.session = undefined;
      this.peerOnline = false;

      socket.on("open", () => {
        this.reconnectDelayMs = this.options.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS;
        this.sendHello(socket);
      });
      socket.on("message", (data) => {
        void this.enqueueMessage(data);
      });
      socket.on("close", () => {
        if (this.socket === socket) {
          this.socket = undefined;
          this.helloSent = false;
          this.session = undefined;
          this.peerOnline = false;
          this.closeLiveSession();
        }
        this.scheduleReconnect();
      });
      socket.on("error", () => {
        try {
          if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
            socket.close();
          }
        } catch {
          socket.terminate();
        }
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  private sendHello(socket: WebSocket): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "hello",
      pairId: this.options.pairId,
      role: "relay",
    }));
    this.helloSent = true;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;

    const delayMs = Math.min(this.reconnectDelayMs, this.options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS);
    this.reconnectDelayMs = Math.min(delayMs * 2, this.options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async handleMessage(data: RawData): Promise<void> {
    const text = rawDataToBuffer(data).toString("utf8");
    let requestId: string | undefined;
    try {
      const payload = parseJsonRecord(text);
      if (isHubControlMessage(payload)) {
        this.peerOnline = payload.type === "peer-online";
        if (this.peerOnline) {
          this.beginSession();
        } else {
          this.session = undefined;
          this.closeLiveSession();
        }
        return;
      }

      if (isE2eeInitMessage(payload)) {
        await this.establishSession(payload);
        return;
      }

      if (!this.session?.isReady()) {
        throw new RelayHubProtocolError("e2ee session is not ready");
      }
      const frame = normalizeIncomingFrame(payload);
      const plaintext = await this.session.decrypt(frame);
      requestId = normalizeRequestId(plaintext.requestId);
      await this.handlePlaintext(plaintext, requestId);
    } catch (error) {
      await this.sendError(error, requestId);
    }
  }

  private enqueueMessage(data: RawData): Promise<void> {
    const run = this.inboundQueue
      .catch(() => undefined)
      .then(() => this.handleMessage(data));
    this.inboundQueue = run.catch(() => undefined);
    return run;
  }

  private async handlePlaintext(plaintext: E2eePlaintext, requestId: string | undefined): Promise<void> {
    switch (plaintext.type) {
      case "ask":
        await this.handleAsk(plaintext, requestId);
        return;
      case "transcribe":
        await this.handleTranscribe(plaintext, requestId);
        return;
      case "live-start":
        await this.handleLiveStart();
        return;
      case "live-audio":
        await this.handleLiveAudio(plaintext);
        return;
      case "live-stop":
        await this.handleLiveStop();
        return;
      default:
        throw new RelayHubProtocolError("unsupported message type");
    }
  }

  private async handleAsk(plaintext: E2eePlaintext, requestId: string | undefined): Promise<void> {
    const text = normalizeText(plaintext.text);
    const result = await this.options.ask({
      text,
      sessionKey: this.options.sessionKey,
    });
    await this.sendEncrypted({
      type: "reply",
      text: result.replyText,
      ...(requestId ? { requestId } : {}),
    });
  }

  private async handleTranscribe(plaintext: E2eePlaintext, requestId: string | undefined): Promise<void> {
    const audioBuffer = decodeBase64Payload(plaintext.pcmBase64);
    const transcript = await this.options.transcribe({ audioBuffer });
    await this.sendEncrypted({
      type: "transcript",
      text: transcript,
      ...(requestId ? { requestId } : {}),
    });
  }

  private async handleLiveStart(): Promise<void> {
    this.closeLiveSession();
    if (!this.options.live) {
      await this.sendLiveError("live transcription unavailable");
      return;
    }

    let liveSession: LiveTranscriptionSession | undefined;
    liveSession = createGeminiLiveTranscriptionSession(this.options.live.config, {
      onReady: () => {
        void this.sendEncrypted({ type: "live-ready" });
      },
      onPartial: (text) => {
        void this.sendEncrypted({ type: "live-partial", text });
      },
      onFinal: (text) => {
        void this.sendEncrypted({ type: "live-final", text }).finally(() => {
          if (this.liveSession === liveSession) this.liveSession = undefined;
        });
      },
      onError: (event) => {
        void this.sendLiveError(event.message).finally(() => {
          if (this.liveSession === liveSession) this.liveSession = undefined;
        });
      },
    }, this.options.live.options ?? {});
    this.liveSession = liveSession;
    liveSession.start();
  }

  private async handleLiveAudio(plaintext: E2eePlaintext): Promise<void> {
    const chunk = decodeBase64Payload(plaintext.pcmBase64);
    const liveSession = this.liveSession;
    if (!liveSession) {
      await this.sendLiveError("live transcription unavailable");
      return;
    }
    liveSession.sendAudio(chunk);
  }

  private async handleLiveStop(): Promise<void> {
    if (!this.liveSession) {
      await this.sendLiveError("live transcription unavailable");
      return;
    }
    this.liveSession.stop();
  }

  private async sendLiveError(message: string): Promise<void> {
    await this.sendEncrypted({
      type: "live-error",
      message: sanitizeLiveErrorMessage(message),
    });
  }

  private async sendError(error: unknown, requestId?: string): Promise<void> {
    if (!this.session?.isReady()) return;
    await this.sendEncrypted({
      type: "error",
      message: publicRelayHubErrorMessage(error),
      ...(requestId ? { requestId } : {}),
    });
  }

  private async sendEncrypted(plaintext: E2eePlaintext): Promise<void> {
    const run = this.sendQueue
      .catch(() => undefined)
      .then(async () => {
        const socket = this.socket;
        const session = this.session;
        if (!socket || socket.readyState !== WebSocket.OPEN || !this.helloSent || !session?.isReady()) return;

        const frame = await session.encrypt(plaintext);
        if (this.socket !== socket || socket.readyState !== WebSocket.OPEN || !this.helloSent) return;
        socket.send(JSON.stringify(frame));
      });
    this.sendQueue = run.catch(() => undefined);
    return run;
  }

  private beginSession(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.helloSent) return;

    this.closeLiveSession();
    const session = new E2eeSessionHandshake({
      crypto: this.options.crypto ?? NODE_CRYPTO,
      pairId: this.options.pairId,
      e2eKey: this.options.e2eKey,
      role: "relay",
    });
    this.session = session;
    socket.send(JSON.stringify(session.getLocalInit()));
  }

  private async establishSession(payload: Record<string, unknown>): Promise<void> {
    if (!this.session) {
      this.beginSession();
    }
    if (!this.session) {
      throw new RelayHubProtocolError("e2ee session is not ready");
    }
    await this.session.acceptRemoteInit(payload);
  }

  private closeLiveSession(): void {
    const liveSession = this.liveSession;
    this.liveSession = undefined;
    liveSession?.close();
  }
}

class RelayHubProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayHubProtocolError";
  }
}

function normalizeIncomingFrame(payload: Record<string, unknown>): E2eeFrame {
  if (payload.dir !== "a") {
    throw new E2eeProtocolError("E2EE direction is invalid");
  }

  return payload as unknown as E2eeFrame;
}

function normalizeText(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new RelayHubProtocolError("text is required");
  }
  return value.trim();
}

function normalizeRequestId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const requestId = value.trim();
  return requestId ? requestId.slice(0, 128) : undefined;
}

function decodeBase64Payload(value: unknown): Buffer {
  if (typeof value !== "string" || !value.trim()) {
    throw new RelayHubProtocolError("pcmBase64 is required");
  }

  const normalized = value.trim();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 === 1) {
    throw new RelayHubProtocolError("pcmBase64 is invalid");
  }

  const buffer = Buffer.from(normalized, "base64");
  if (buffer.length === 0) {
    throw new RelayHubProtocolError("pcmBase64 is required");
  }
  return buffer;
}

function publicRelayHubErrorMessage(error: unknown): string {
  if (error instanceof RelayHubProtocolError) return error.message;
  if (error instanceof E2eeProtocolError) return "invalid encrypted message";
  if (error instanceof OpenClawError && error.code === "timeout") return "openclaw timed out";
  if (error instanceof OpenClawError) return "openclaw request failed";
  if (error instanceof BackendError && error.code === "configuration") return error.message;
  if (error instanceof BackendError && error.code === "timeout") return "backend timed out";
  if (error instanceof BackendError) return "backend request failed";
  if (error instanceof WhisperError && error.code === "missing_transcript") return "audio transcript is empty";
  if (error instanceof WhisperError) return "transcription failed";
  return "internal error";
}

function sanitizeLiveErrorMessage(message: string): string {
  const trimmed = message.trim();
  return trimmed ? trimmed.slice(0, 180) : "live transcription unavailable";
}

function parseJsonRecord(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Invalid hub payloads are reported as encrypted-message errors below.
  }
  throw new E2eeProtocolError("E2EE frame is invalid");
}

function isHubControlMessage(payload: Record<string, unknown>): payload is HubControlMessage {
  return payload.type === "peer-online" || payload.type === "peer-offline";
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
