import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { resolve } from "node:path";
import type { BackendConfig } from "./openclaw.js";
import { DEFAULT_WHISPER_MODEL } from "./whisper.js";

export { DEFAULT_WHISPER_MODEL } from "./whisper.js";

export type EnvMap = Map<string, string>;

export interface RelayHubConfig {
  hubUrl: string;
  pairId: string;
  e2eKey: string;
}

export interface RelayConfig {
  envPath: string;
  host: string;
  port: number;
  relaySharedSecret: string;
  openclawAgentId: string;
  sessionKey: string;
  openclawTimeoutMs: number;
  backend?: BackendConfig;
  geminiTtsApiKey?: string;
  geminiTtsModel?: string;
  geminiTtsVoice?: string;
  geminiLiveModel: string;
  whisperModel?: string;
  hub?: RelayHubConfig;
}

export interface LoadConfigOptions {
  cwd?: string;
  envPath?: string;
  generateSecret?: () => string;
  ignoreHub?: boolean;
}

export const DEFAULT_OPENCLAW_AGENT_ID = "";
export const DEFAULT_SESSION_KEY = "evenapp:glasses:main";
export const DEFAULT_RELAY_PORT = 8788;
export const DEFAULT_RELAY_HOST = "0.0.0.0";
export const DEFAULT_OPENCLAW_TIMEOUT_MS = 300_000;
export const DEFAULT_BACKEND = "openclaw";
export const DEFAULT_GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts";
export const DEFAULT_GEMINI_TTS_VOICE = "Kore";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-3.1-flash-live-preview";

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseEnv(content: string): EnvMap {
  const env = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const eq = rawLine.indexOf("=");
    if (eq <= 0) continue;

    const key = rawLine.slice(0, eq).trim();
    if (!KEY_RE.test(key)) continue;

    env.set(key, stripMatchingQuotes(rawLine.slice(eq + 1).trim()));
  }

  return env;
}

export function loadRelayConfig(options: LoadConfigOptions = {}): RelayConfig {
  const envPath = resolve(options.cwd ?? process.cwd(), options.envPath ?? ".env");
  const currentContent = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const fileEnv = parseEnv(currentContent);
  const merged = new Map(fileEnv);

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) merged.set(key, value);
  }

  let relaySharedSecret = merged.get("RELAY_SHARED_SECRET")?.trim() ?? "";
  if (!relaySharedSecret) {
    relaySharedSecret = options.generateSecret?.() ?? randomBytes(32).toString("base64url");
    appendEnvEntry(envPath, currentContent, "RELAY_SHARED_SECRET", relaySharedSecret);
    merged.set("RELAY_SHARED_SECRET", relaySharedSecret);
  }

  const port = parsePort(merged.get("RELAY_PORT"));
  const openclawTimeoutMs = parsePositiveInteger(
    merged.get("OPENCLAW_TIMEOUT_MS"),
    DEFAULT_OPENCLAW_TIMEOUT_MS,
    "OPENCLAW_TIMEOUT_MS",
  );
  const openclawAgentId = nonEmpty(merged.get("OPENCLAW_AGENT_ID"), DEFAULT_OPENCLAW_AGENT_ID);

  return {
    envPath,
    host: DEFAULT_RELAY_HOST,
    port,
    relaySharedSecret,
    openclawAgentId,
    sessionKey: nonEmpty(merged.get("SESSION_KEY"), DEFAULT_SESSION_KEY),
    openclawTimeoutMs,
    backend: parseBackendConfig(merged, openclawAgentId),
    geminiTtsApiKey: nonEmptyOptional(merged.get("GEMINI_API_KEY")) ?? nonEmptyOptional(merged.get("GEMINI_TTS_API_KEY")),
    geminiTtsModel: nonEmpty(merged.get("GEMINI_TTS_MODEL"), DEFAULT_GEMINI_TTS_MODEL),
    geminiTtsVoice: nonEmpty(merged.get("GEMINI_TTS_VOICE"), DEFAULT_GEMINI_TTS_VOICE),
    geminiLiveModel: nonEmpty(merged.get("GEMINI_LIVE_MODEL"), DEFAULT_GEMINI_LIVE_MODEL),
    whisperModel: nonEmpty(merged.get("WHISPER_MODEL"), DEFAULT_WHISPER_MODEL),
    hub: options.ignoreHub ? undefined : parseHubConfig(merged),
  };
}

function parseBackendConfig(env: EnvMap, openclawAgentId: string): BackendConfig {
  const backend = nonEmpty(env.get("BACKEND"), DEFAULT_BACKEND);
  if (backend === "openclaw") {
    return {
      type: "openclaw",
      agentId: openclawAgentId,
    };
  }

  if (backend === "openai-compatible") {
    return {
      type: "openai-compatible",
      baseUrl: nonEmptyOptional(env.get("OPENAI_BASE_URL")),
      apiKey: nonEmptyOptional(env.get("OPENAI_API_KEY")),
      model: nonEmptyOptional(env.get("OPENAI_MODEL")),
    };
  }

  throw new Error("BACKEND must be either openclaw or openai-compatible");
}

function parseHubConfig(env: EnvMap): RelayHubConfig | undefined {
  const hubUrl = nonEmptyOptional(env.get("HUB_URL"));
  const pairId = nonEmptyOptional(env.get("HUB_PAIR_ID"));
  const e2eKey = nonEmptyOptional(env.get("HUB_E2E_KEY"));

  if (!hubUrl && !pairId && !e2eKey) return undefined;
  if (!hubUrl || !pairId || !e2eKey) {
    throw new Error("HUB_URL, HUB_PAIR_ID, and HUB_E2E_KEY must be set together");
  }

  return {
    hubUrl: normalizeHubUrl(hubUrl),
    pairId: normalizeHubPairId(pairId),
    e2eKey: normalizeHubE2eKey(e2eKey),
  };
}

function appendEnvEntry(envPath: string, existingContent: string, key: string, value: string): void {
  const prefix = existingContent.length > 0 && !existingContent.endsWith("\n") ? "\n" : "";
  const content = `${existingContent}${prefix}${key}=${value}\n`;
  writeFileSync(envPath, content, { mode: 0o600 });
  try {
    chmodSync(envPath, 0o600);
  } catch {
    // Best effort only. The secret is still kept in .env and never logged.
  }
}

function parsePort(value: string | undefined): number {
  if (!value?.trim()) return DEFAULT_RELAY_PORT;

  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("RELAY_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (!value?.trim()) return fallback;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function nonEmpty(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function nonEmptyOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeHubUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("HUB_URL must be a valid ws or wss URL");
  }

  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("HUB_URL must use ws or wss");
  }
  if (parsed.username || parsed.password) {
    throw new Error("HUB_URL must not contain credentials");
  }

  parsed.hash = "";
  return parsed.toString();
}

function normalizeHubPairId(value: string): string {
  const pairId = value.trim();
  if (!/^[A-Za-z0-9_-]{22}$/.test(pairId)) {
    throw new Error("HUB_PAIR_ID must be a 16-byte base64url value");
  }

  const decoded = Buffer.from(pairId, "base64url");
  if (decoded.byteLength !== 16 || decoded.toString("base64url") !== pairId) {
    throw new Error("HUB_PAIR_ID must be a 16-byte base64url value");
  }
  return pairId;
}

function normalizeHubE2eKey(value: string): string {
  const e2eKey = value.trim();
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(e2eKey)) {
    throw new Error("HUB_E2E_KEY must be a 32-byte base64url value");
  }

  const normalized = e2eKey.replace(/=+$/, "");
  const decoded = Buffer.from(normalized, "base64url");
  if (decoded.byteLength !== 32 || decoded.toString("base64url") !== normalized) {
    throw new Error("HUB_E2E_KEY must be a 32-byte base64url value");
  }
  return normalized;
}

function stripMatchingQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}
