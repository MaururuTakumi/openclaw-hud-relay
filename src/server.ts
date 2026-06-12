import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { safeEquals } from "./auth.js";
import { loadRelayConfig, type RelayConfig } from "./config.js";
import { attachRelayHubConnector } from "./hub-connector.js";
import { attachLiveWebSocketRelay, type LiveRelayOptions } from "./live.js";
import { BackendError, OpenClawError, runBackendAsk, type OpenClawAskResult } from "./openclaw.js";
import { synthesizeSpeech, type TtsAudio } from "./tts.js";
import { transcribeAudioBuffer, WhisperError } from "./whisper.js";

export type AskHandler = (input: { text: string; sessionKey: string }) => Promise<OpenClawAskResult>;
export type AudioTranscribeHandler = (input: { audioBuffer: Buffer }) => Promise<string>;
export type TtsSynthesizeHandler = (input: { text: string }) => Promise<TtsAudio>;
export interface RelayServerOptions {
  live?: LiveRelayOptions | false;
  hub?: false | {
    crypto?: Pick<Crypto, "subtle">;
    initialReconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
  };
  staticDistDir?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_AUDIO_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_STATIC_DIST_DIR = resolve(process.cwd(), "app", "dist");
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST,OPTIONS",
  "access-control-allow-headers": "X-Even-Secret,content-type",
  "access-control-max-age": "600",
};

export function createRelayServer(
  config: RelayConfig,
  askHandler?: AskHandler,
  audioTranscribeHandler?: AudioTranscribeHandler,
  ttsSynthesizeHandler?: TtsSynthesizeHandler,
  options: RelayServerOptions = {},
): Server {
  const ask = askHandler ?? ((input) => runBackendAsk({
    backend: config.backend ?? { type: "openclaw", agentId: config.openclawAgentId },
    sessionKey: input.sessionKey,
    text: input.text,
    processTimeoutMs: config.openclawTimeoutMs,
  }));
  const transcribe = audioTranscribeHandler ?? ((input) => transcribeAudioBuffer(input.audioBuffer, {
    model: config.whisperModel,
  }));
  const synthesize = ttsSynthesizeHandler ?? ((input) => synthesizeSpeech(input.text, {
    geminiApiKey: config.geminiTtsApiKey,
    geminiModel: config.geminiTtsModel,
    geminiVoice: config.geminiTtsVoice,
  }));
  const logRequests = (process.env.RELAY_REQUEST_LOG ?? "1") !== "0";
  const staticDistDir = resolve(options.staticDistDir ?? DEFAULT_STATIC_DIST_DIR);

  const server = createHttpServer(async (req, res) => {
    try {
      const path = requestPath(req);
      if (logRequests) {
        const _t0 = performance.now();
        res.on("finish", () => console.log(`[REQ] ${req.method} ${path} -> ${res.statusCode} ${Math.round(performance.now() - _t0)}ms`));
      }

      if (req.method === "GET" && path === "/health") {
        writeJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "OPTIONS" && (path === "/ask" || path === "/ask-audio" || path === "/transcribe")) {
        writeNoContent(res);
        return;
      }

      if (req.method === "POST" && path === "/ask") {
        if (!isAuthorized(req, config.relaySharedSecret)) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }

        const payload = await readJsonBody(req);
        const text = typeof payload.text === "string" ? payload.text.trim() : "";
        const requestedSessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey.trim() : "";

        if (!text) {
          writeJson(res, 400, { error: "text is required" });
          return;
        }

        const result = await ask({
          text,
          sessionKey: requestedSessionKey || config.sessionKey,
        });

        writeJson(res, 200, await withOptionalTts(req, result, result.replyText, synthesize));
        return;
      }

      if (req.method === "POST" && path === "/ask-audio") {
        if (!isAuthorized(req, config.relaySharedSecret)) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }

        const audioBuffer = await readBinaryBody(req, MAX_AUDIO_BODY_BYTES);
        if (audioBuffer.length === 0) {
          writeJson(res, 400, { error: "audio body is required" });
          return;
        }

        const start = performance.now();
        const transcript = (await transcribe({ audioBuffer })).trim();
        if (!transcript) {
          throw new WhisperError("whisper produced empty transcript", "missing_transcript");
        }

        const result = await ask({
          text: transcript,
          sessionKey: requestSessionKey(req) || config.sessionKey,
        });

        const payload = {
          transcript,
          replyText: result.replyText,
          latencyMs: Math.round(performance.now() - start),
        };
        writeJson(res, 200, await withOptionalTts(req, payload, result.replyText, synthesize));
        return;
      }

      if (req.method === "POST" && path === "/transcribe") {
        if (!isAuthorized(req, config.relaySharedSecret)) {
          writeJson(res, 401, { error: "unauthorized" });
          return;
        }

        const audioBuffer = await readBinaryBody(req, MAX_AUDIO_BODY_BYTES);
        if (audioBuffer.length === 0) {
          writeJson(res, 400, { error: "audio body is required" });
          return;
        }

        const start = performance.now();
        const transcript = (await transcribe({ audioBuffer })).trim();
        if (!transcript) {
          throw new WhisperError("whisper produced empty transcript", "missing_transcript");
        }

        writeJson(res, 200, {
          transcript,
          latencyMs: Math.round(performance.now() - start),
        });
        return;
      }

      if (await serveStaticApp(req, res, staticDistDir)) {
        return;
      }

      writeJson(res, 404, { error: "not found" });
    } catch (error) {
      const status = statusForError(error);
      writeJson(res, status, { error: publicErrorMessage(error) });
    }
  });

  if (options.live !== false) {
    attachLiveWebSocketRelay(server, config, options.live);
  }

  if (config.hub && options.hub !== false) {
    attachRelayHubConnector(server, {
      ...(options.hub ?? {}),
      hubUrl: config.hub.hubUrl,
      pairId: config.hub.pairId,
      e2eKey: config.hub.e2eKey,
      sessionKey: config.sessionKey,
      ask,
      transcribe,
      live: options.live === false ? false : {
        config,
        options: options.live ?? {},
      },
    });
  }

  return server;
}

function requestPath(req: IncomingMessage): string {
  return parseRequestUrl(req).pathname;
}

function requestSessionKey(req: IncomingMessage): string {
  return parseRequestUrl(req).searchParams.get("sessionKey")?.trim() ?? "";
}

function requestWantsTts(req: IncomingMessage): boolean {
  return parseRequestUrl(req).searchParams.get("tts") === "1";
}

function parseRequestUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? "/", "http://localhost");
}

function isAuthorized(req: IncomingMessage, expectedSecret: string): boolean {
  const header = req.headers["x-even-secret"];
  return typeof header === "string" && header.length > 0 && safeEquals(header, expectedSecret);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) {
      throw new HttpError(413, "request body too large");
    }
    chunks.push(buffer);
  }

  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid payload");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) {
      throw new HttpError(413, "request body too large");
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

function writeJson(res: ServerResponse, statusCode: number, body: object): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function writeNoContent(res: ServerResponse): void {
  res.writeHead(204, {
    ...CORS_HEADERS,
    "content-length": 0,
    "cache-control": "no-store",
  });
  res.end();
}

async function serveStaticApp(req: IncomingMessage, res: ServerResponse, distDir: string): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false;

  let filePath: string;
  try {
    filePath = resolveStaticFilePath(req, distDir);
  } catch (error) {
    if (error instanceof HttpError) {
      writeJson(res, error.status, { error: error.message });
      return true;
    }
    throw error;
  }

  try {
    const distStats = await stat(distDir);
    if (!distStats.isDirectory()) {
      writeJson(res, 503, { error: "app not built" });
      return true;
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      writeJson(res, 503, { error: "app not built" });
      return true;
    }
    throw error;
  }

  try {
    const fileStats = await stat(filePath);
    if (!fileStats.isFile()) {
      writeJson(res, 404, { error: "not found" });
      return true;
    }

    res.writeHead(200, {
      "content-type": contentTypeForPath(filePath),
      "content-length": fileStats.size,
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return true;
    }

    await streamFile(filePath, res);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      writeJson(res, 404, { error: "not found" });
      return true;
    }
    throw error;
  }
}

function resolveStaticFilePath(req: IncomingMessage, distDir: string): string {
  const rawPath = rawRequestPath(req);
  const decodedPath = fullyDecodePath(rawPath);
  if (decodedPath.includes("\0") || decodedPath.split("/").includes("..")) {
    throw new HttpError(403, "forbidden");
  }

  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const filePath = resolve(join(distDir, relativePath));
  if (!isPathInside(filePath, distDir)) {
    throw new HttpError(403, "forbidden");
  }

  return filePath;
}

function rawRequestPath(req: IncomingMessage): string {
  return (req.url ?? "/").split(/[?#]/, 1)[0] || "/";
}

function fullyDecodePath(rawPath: string): string {
  let decoded = rawPath;
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) return next;
      decoded = next;
    } catch {
      throw new HttpError(400, "invalid path");
    }
  }
  return decoded;
}

function isPathInside(filePath: string, parentDir: string): boolean {
  const relativePath = relative(resolve(parentDir), resolve(filePath));
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

function contentTypeForPath(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

function streamFile(filePath: string, res: ServerResponse): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    res.on("error", reject);
    res.on("finish", resolvePromise);
    stream.pipe(res);
  });
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function withOptionalTts<T extends object>(
  req: IncomingMessage,
  payload: T,
  replyText: string,
  synthesize: TtsSynthesizeHandler,
): Promise<T | (T & { ttsAudioBase64: string; ttsMime: string })> {
  if (!requestWantsTts(req)) return payload;

  try {
    const audio = await synthesize({ text: replyText });
    if (audio.audioBuffer.length === 0) return payload;

    return {
      ...payload,
      ttsAudioBase64: audio.audioBuffer.toString("base64"),
      ttsMime: audio.mime,
    };
  } catch {
    return payload;
  }
}

function statusForError(error: unknown): number {
  if (error instanceof HttpError) return error.status;
  if (error instanceof BackendError) return 502;
  if (error instanceof WhisperError && error.code === "missing_transcript") return 422;
  if (error instanceof WhisperError) return 502;
  return 500;
}

function publicErrorMessage(error: unknown): string {
  if (error instanceof HttpError) return error.message;
  if (error instanceof OpenClawError && error.code === "timeout") {
    return "openclawの応答に時間がかかりすぎました。少し待ってからもう一度お試しください。";
  }
  if (error instanceof OpenClawError) return error.message;
  if (error instanceof BackendError && error.code === "timeout") {
    return "AIバックエンドの応答に時間がかかりすぎました。少し待ってからもう一度お試しください。";
  }
  if (error instanceof BackendError) return error.message;
  if (error instanceof WhisperError && error.code === "missing_transcript") {
    return "音声を認識できませんでした。もう一度お試しください。";
  }
  if (error instanceof WhisperError) return error.message;
  return "internal error";
}

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadRelayConfig();
  const server = createRelayServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`evenapp relay listening on ${config.host}:${config.port}`);
  });
}
