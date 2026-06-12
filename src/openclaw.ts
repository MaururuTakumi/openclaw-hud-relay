import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

export type BackendType = "openclaw" | "openai-compatible";

export interface OpenClawBackendConfig {
  type: "openclaw";
  command?: string;
  agentId: string;
}

export interface OpenAiCompatibleBackendConfig {
  type: "openai-compatible";
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export type BackendConfig = OpenClawBackendConfig | OpenAiCompatibleBackendConfig;

export interface BackendAskOptions {
  backend: BackendConfig;
  sessionKey: string;
  text: string;
  processTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OpenClawAskOptions {
  command?: string;
  agentId: string;
  sessionKey: string;
  text: string;
  processTimeoutMs?: number;
}

export interface OpenClawAskResult {
  replyText: string;
  latencyMs: number;
}

export type BackendErrorCode =
  | "configuration"
  | "timeout"
  | "http_error"
  | "network_error"
  | "invalid_response"
  | "missing_reply";

export class BackendError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = "BackendError";
  }
}

export type OpenClawErrorCode = "spawn_failed" | "timeout" | "nonzero_exit" | "invalid_json" | "missing_reply";

export class OpenClawError extends BackendError {
  constructor(
    message: string,
    public readonly code: OpenClawErrorCode,
  ) {
    super(message, code === "invalid_json" ? "invalid_response" : code);
    this.name = "OpenClawError";
  }
}

export const DEFAULT_PROCESS_TIMEOUT_MS = 300_000;
const OUTPUT_LIMIT_BYTES = 1024 * 1024;

export async function runBackendAsk(options: BackendAskOptions): Promise<OpenClawAskResult> {
  if (options.backend.type === "openclaw") {
    return runOpenClawAsk({
      command: options.backend.command,
      agentId: options.backend.agentId,
      sessionKey: options.sessionKey,
      text: options.text,
      processTimeoutMs: options.processTimeoutMs,
    });
  }

  return runOpenAiCompatibleAsk({
    ...options.backend,
    text: options.text,
    processTimeoutMs: options.processTimeoutMs,
    fetchImpl: options.fetchImpl,
  });
}

export function buildOpenClawArgs(options: OpenClawAskOptions): string[] {
  const args = [
    "agent",
    "--session-key",
    options.sessionKey,
    "--message",
    options.text,
    "--json",
  ];

  const agentId = options.agentId.trim();
  if (agentId) {
    args.splice(1, 0, "--agent", agentId);
  }

  return args;
}

export async function runOpenClawAsk(options: OpenClawAskOptions): Promise<OpenClawAskResult> {
  const command = options.command ?? "openclaw";
  const args = buildOpenClawArgs(options);
  const timeoutMs = options.processTimeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
  const start = performance.now();
  const stdout = await runProcess(command, args, timeoutMs);
  const latencyMs = Math.round(performance.now() - start);

  return {
    replyText: extractReplyText(stdout),
    latencyMs,
  };
}

export function extractReplyText(stdout: string): string {
  let parsed: unknown;

  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new OpenClawError("openclaw returned invalid JSON", "invalid_json");
  }

  const replyText = getPath(parsed, ["result", "payloads", 0, "text"]);
  if (typeof replyText !== "string" || !replyText.trim()) {
    throw new OpenClawError("openclaw JSON did not include result.payloads[0].text", "missing_reply");
  }

  return replyText;
}

interface OpenAiCompatibleAskOptions extends OpenAiCompatibleBackendConfig {
  text: string;
  processTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function runOpenAiCompatibleAsk(options: OpenAiCompatibleAskOptions): Promise<OpenClawAskResult> {
  const baseUrl = normalizeOpenAiBaseUrl(options.baseUrl);
  const apiKey = normalizeOpenAiApiKey(options.apiKey, baseUrl);
  const endpoint = buildOpenAiChatCompletionsUrl(baseUrl);
  const timeoutMs = options.processTimeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();

  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const response = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(buildOpenAiChatCompletionsBody(options.text, options.model)),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new BackendError(`OpenAI-compatible backend returned HTTP ${response.status}`, "http_error");
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new BackendError("OpenAI-compatible backend returned invalid JSON", "invalid_response");
    }

    return {
      replyText: extractOpenAiCompatibleReplyText(payload),
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (error) {
    if (error instanceof BackendError) throw error;
    if (isAbortError(error)) {
      throw new BackendError("OpenAI-compatible backend timed out", "timeout");
    }
    throw new BackendError("OpenAI-compatible backend request failed", "network_error");
  } finally {
    clearTimeout(timer);
  }
}

function buildOpenAiChatCompletionsBody(text: string, model: string | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = {
    messages: [{ role: "user", content: text }],
    stream: false,
  };

  const normalizedModel = model?.trim();
  if (normalizedModel) {
    body.model = normalizedModel;
  }

  return body;
}

function extractOpenAiCompatibleReplyText(payload: unknown): string {
  const replyText = getPath(payload, ["choices", 0, "message", "content"]);
  if (typeof replyText !== "string" || !replyText.trim()) {
    throw new BackendError("OpenAI-compatible response did not include choices[0].message.content", "missing_reply");
  }

  return replyText;
}

async function runProcess(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new OpenClawError("openclaw timed out", "timeout"));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes < OUTPUT_LIMIT_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < OUTPUT_LIMIT_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new OpenClawError("failed to start openclaw", "spawn_failed"));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        reject(new OpenClawError(summarizeFailure(stderrChunks), "nonzero_exit"));
        return;
      }

      resolve(Buffer.concat(stdoutChunks).toString("utf8"));
    });
  });
}

function summarizeFailure(_chunks: Buffer[]): string {
  return "openclaw exited with a non-zero status";
}

function normalizeOpenAiBaseUrl(value: string | undefined): URL {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) {
    throw new BackendError("OPENAI_BASE_URL is required when BACKEND=openai-compatible", "configuration");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BackendError("OPENAI_BASE_URL must be a valid http or https URL", "configuration");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BackendError("OPENAI_BASE_URL must use http or https", "configuration");
  }
  if (parsed.username || parsed.password) {
    throw new BackendError("OPENAI_BASE_URL must not contain credentials", "configuration");
  }

  parsed.hash = "";
  return parsed;
}

function normalizeOpenAiApiKey(value: string | undefined, baseUrl: URL): string | undefined {
  const apiKey = value?.trim();
  if (apiKey) return apiKey;
  if (isLocalOpenAiBaseUrl(baseUrl)) return undefined;

  throw new BackendError("OPENAI_API_KEY is required for non-local OPENAI_BASE_URL", "configuration");
}

function isLocalOpenAiBaseUrl(baseUrl: URL): boolean {
  const hostname = baseUrl.hostname.toLowerCase();
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function buildOpenAiChatCompletionsUrl(baseUrl: URL): string {
  const endpoint = new URL(baseUrl.toString());
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/chat/completions`;
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint.toString();
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

function getPath(value: unknown, path: Array<string | number>): unknown {
  let current = value;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
      continue;
    }

    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}
