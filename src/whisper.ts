import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface WhisperOptions {
  command?: string;
  model?: string;
  language?: string;
  task?: string;
  timeoutMs?: number;
  tempParentDir?: string;
}

export class WhisperError extends Error {
  constructor(
    message: string,
    public readonly code: "spawn_failed" | "timeout" | "nonzero_exit" | "invalid_json" | "missing_transcript",
  ) {
    super(message);
    this.name = "WhisperError";
  }
}

const DEFAULT_WHISPER_COMMAND = "/opt/homebrew/bin/whisper";
export const DEFAULT_WHISPER_MODEL = "large-v3-turbo";
const DEFAULT_WHISPER_LANGUAGE = "ja";
const DEFAULT_WHISPER_TASK = "transcribe";
const DEFAULT_WHISPER_TIMEOUT_MS = 300_000;
const OUTPUT_LIMIT_BYTES = 1024 * 1024;
const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;

export async function transcribeAudioBuffer(audioBuffer: Buffer, options: WhisperOptions = {}): Promise<string> {
  const tempDir = await mkdtemp(join(options.tempParentDir ?? tmpdir(), "evenapp-whisper-"));
  try {
    const wavPath = join(tempDir, "input.wav");
    await writeFile(wavPath, ensureWavBuffer(audioBuffer), { mode: 0o600 });

    await runWhisper(wavPath, tempDir, options);

    const jsonPath = join(tempDir, "input.json");
    return extractWhisperTranscript(await readFile(jsonPath, "utf8"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function buildWhisperArgs(wavPath: string, outputDir: string, options: WhisperOptions = {}): string[] {
  return [
    wavPath,
    "--model",
    resolveWhisperModel(options),
    "--language",
    options.language ?? DEFAULT_WHISPER_LANGUAGE,
    "--task",
    options.task ?? DEFAULT_WHISPER_TASK,
    "--output_format",
    "json",
    "--output_dir",
    outputDir,
  ];
}

function resolveWhisperModel(options: WhisperOptions): string {
  if (options.model !== undefined) return options.model;

  const envModel = process.env.WHISPER_MODEL?.trim();
  return envModel || DEFAULT_WHISPER_MODEL;
}

export function ensureWavBuffer(audioBuffer: Buffer): Buffer {
  if (isWavBuffer(audioBuffer)) return audioBuffer;
  return pcmS16leToWav(audioBuffer);
}

export function pcmS16leToWav(pcmBuffer: Buffer): Buffer {
  const wav = Buffer.alloc(44 + pcmBuffer.length);
  const byteRate = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8);
  const blockAlign = CHANNELS * (BITS_PER_SAMPLE / 8);

  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + pcmBuffer.length, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(CHANNELS, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(BITS_PER_SAMPLE, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(pcmBuffer.length, 40);
  pcmBuffer.copy(wav, 44);

  return wav;
}

export function extractWhisperTranscript(json: string): string {
  let parsed: unknown;

  try {
    parsed = JSON.parse(json);
  } catch {
    throw new WhisperError("whisper returned invalid JSON", "invalid_json");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WhisperError("whisper JSON did not include text", "missing_transcript");
  }

  const text = (parsed as Record<string, unknown>).text;
  if (typeof text !== "string" || !text.trim()) {
    throw new WhisperError("whisper produced empty transcript", "missing_transcript");
  }

  return text.trim();
}

async function runWhisper(wavPath: string, outputDir: string, options: WhisperOptions): Promise<void> {
  const command = options.command ?? DEFAULT_WHISPER_COMMAND;
  const args = buildWhisperArgs(wavPath, outputDir, options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_WHISPER_TIMEOUT_MS;
  await runProcess(command, args, timeoutMs);
}

function isWavBuffer(audioBuffer: Buffer): boolean {
  return audioBuffer.length >= 12
    && audioBuffer.toString("ascii", 0, 4) === "RIFF"
    && audioBuffer.toString("ascii", 8, 12) === "WAVE";
}

async function runProcess(command: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new WhisperError("whisper timed out", "timeout"));
    }, timeoutMs);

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
      reject(new WhisperError("whisper command not found", "spawn_failed"));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        reject(new WhisperError(summarizeFailure(stderrChunks), "nonzero_exit"));
        return;
      }

      resolve();
    });
  });
}

function summarizeFailure(_chunks: Buffer[]): string {
  return "whisper exited with a non-zero status";
}
