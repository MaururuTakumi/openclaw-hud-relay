import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseEnv, type EnvMap } from "./config.js";

export interface HubPairingConfig {
  hubUrl: string;
  pairId: string;
  e2eKey: string;
}

export interface CreatePairingOptions {
  cwd?: string;
  envFile?: string;
  env?: NodeJS.ProcessEnv;
  hubUrl?: string;
  rotate?: boolean;
  generatePairId?: () => string;
  generateE2eKey?: () => string;
}

export interface CreatePairingResult {
  envPath: string;
  config: HubPairingConfig;
  pairingString: string;
}

export interface PairCliIo {
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
}

export interface PairCliOptions extends CreatePairingOptions {
  args?: string[];
  qr?: boolean;
}

const DEFAULT_ENV_FILE = ".env.hub";
const HUB_ENV_KEYS = new Set(["HUB_URL", "HUB_PAIR_ID", "HUB_E2E_KEY"]);
const KEY_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;

export function createHubPairing(options: CreatePairingOptions = {}): CreatePairingResult {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const envPath = resolve(cwd, options.envFile ?? DEFAULT_ENV_FILE);
  const currentContent = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const fileEnv = parseEnv(currentContent);

  const hubUrl = normalizeHubUrl(firstNonEmpty(
    options.hubUrl,
    env.HUB_URL,
    fileEnv.get("HUB_URL"),
  ));

  const pairId = options.rotate
    ? (options.generatePairId?.() ?? randomPairId())
    : existingOrGeneratedPairId(fileEnv, options.generatePairId);
  const e2eKey = options.rotate
    ? (options.generateE2eKey?.() ?? randomE2eKey())
    : existingOrGeneratedE2eKey(fileEnv, options.generateE2eKey);

  const config: HubPairingConfig = {
    hubUrl,
    pairId,
    e2eKey,
  };
  const pairingString = encodePairingString(config);
  const nextContent = updateEnvContent(currentContent, {
    HUB_URL: hubUrl,
    HUB_PAIR_ID: pairId,
    HUB_E2E_KEY: e2eKey,
  });

  writeFileSync(envPath, nextContent, { mode: 0o600 });
  try {
    chmodSync(envPath, 0o600);
  } catch {
    // Best effort. The pairing secret remains confined to .env.hub and the v2 string.
  }

  return {
    envPath,
    config,
    pairingString,
  };
}

export async function runPairCli(
  options: PairCliOptions = {},
  io: PairCliIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(options.args ?? process.argv.slice(2));
  } catch (error) {
    io.stderr.write(`${publicErrorMessage(error)}\n`);
    return 1;
  }

  if (parsed.help) {
    io.stdout.write([
      "Usage: npm run pair -- [--hub-url wss://host/hub] [--rotate] [--no-qr]",
      "",
      "HUB_URL can also be provided through the environment or an existing .env.hub.",
      "Use wss:// for public hubs. Local development hubs may use ws://127.0.0.1.",
      "The command writes HUB_URL, HUB_PAIR_ID, and HUB_E2E_KEY to .env.hub with mode 0600.",
      "",
    ].join("\n"));
    return 0;
  }

  try {
    const result = createHubPairing({
      ...options,
      envFile: parsed.envFile ?? options.envFile,
      hubUrl: parsed.hubUrl ?? options.hubUrl,
      rotate: parsed.rotate || options.rotate,
    });

    io.stdout.write(`${result.pairingString}\n`);
    if (parsed.qr && options.qr !== false) {
      writeQrCode(result.pairingString, io);
    }
    return 0;
  } catch (error) {
    io.stderr.write(`${publicErrorMessage(error)}\n`);
    return 1;
  }
}

export function encodePairingString(config: HubPairingConfig): string {
  return Buffer.from(JSON.stringify({
    v: 2,
    hubUrl: config.hubUrl,
    pairId: config.pairId,
    e2eKey: config.e2eKey,
  })).toString("base64url");
}

function existingOrGeneratedPairId(env: EnvMap, generatePairId?: () => string): string {
  const existing = firstNonEmpty(env.get("HUB_PAIR_ID"));
  if (!existing) return generatePairId?.() ?? randomPairId();
  return normalizeBase64UrlBytes(existing, 16, "HUB_PAIR_ID");
}

function existingOrGeneratedE2eKey(env: EnvMap, generateE2eKey?: () => string): string {
  const existing = firstNonEmpty(env.get("HUB_E2E_KEY"));
  if (!existing) return generateE2eKey?.() ?? randomE2eKey();
  return normalizeBase64UrlBytes(existing, 32, "HUB_E2E_KEY");
}

function randomPairId(): string {
  return randomBytes(16).toString("base64url");
}

function randomE2eKey(): string {
  return randomBytes(32).toString("base64url");
}

function normalizeHubUrl(value: string | undefined): string {
  if (!value) {
    throw new Error(
      "HUB_URL is required. Set HUB_URL=wss://your-hub.example/hub or ws://127.0.0.1:8789/hub for local development.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("HUB_URL must be a valid ws or wss URL.");
  }

  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("HUB_URL must use ws or wss.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("HUB_URL must not contain credentials.");
  }

  parsed.hash = "";
  return parsed.toString();
}

function normalizeBase64UrlBytes(value: string, expectedBytes: number, name: string): string {
  const normalized = value.trim().replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new Error(`${name} must be a ${expectedBytes}-byte base64url value.`);
  }

  const decoded = Buffer.from(normalized, "base64url");
  if (decoded.byteLength !== expectedBytes || decoded.toString("base64url") !== normalized) {
    throw new Error(`${name} must be a ${expectedBytes}-byte base64url value.`);
  }
  return normalized;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function updateEnvContent(content: string, entries: Record<string, string>): string {
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);
  const output: string[] = [];
  const hadTrailingNewline = content.endsWith("\n") || content.length === 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (index === lines.length - 1 && line === "" && hadTrailingNewline) continue;

    const match = line.match(KEY_RE);
    const key = match?.[1];
    if (key && HUB_ENV_KEYS.has(key)) {
      output.push(`${key}=${entries[key]}`);
      seen.add(key);
    } else {
      output.push(line);
    }
  }

  for (const key of ["HUB_URL", "HUB_PAIR_ID", "HUB_E2E_KEY"]) {
    if (!seen.has(key)) output.push(`${key}=${entries[key]}`);
  }

  return `${output.join("\n")}\n`;
}

interface ParsedArgs {
  envFile?: string;
  help: boolean;
  hubUrl?: string;
  qr: boolean;
  rotate: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    help: false,
    qr: true,
    rotate: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--rotate") {
      parsed.rotate = true;
    } else if (arg === "--no-qr") {
      parsed.qr = false;
    } else if (arg === "--hub-url") {
      parsed.hubUrl = requireValue(args, index, "--hub-url");
      index += 1;
    } else if (arg.startsWith("--hub-url=")) {
      parsed.hubUrl = arg.slice("--hub-url=".length);
    } else if (arg === "--hub-env-file") {
      parsed.envFile = requireValue(args, index, "--hub-env-file");
      index += 1;
    } else if (arg.startsWith("--hub-env-file=")) {
      parsed.envFile = arg.slice("--hub-env-file=".length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return parsed;
}

function requireValue(args: string[], index: number, name: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${name} requires a value.`);
  }
  return value;
}

function writeQrCode(pairingString: string, io: PairCliIo): void {
  const result = spawnSync("qrencode", ["-t", "UTF8", pairingString], {
    encoding: "utf8",
  });

  if (result.error || result.status !== 0 || !result.stdout) return;
  io.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
}

function publicErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "pairing failed";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const exitCode = await runPairCli();
  process.exitCode = exitCode;
}
