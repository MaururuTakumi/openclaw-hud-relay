import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_GEMINI_TTS_MODEL, DEFAULT_GEMINI_TTS_VOICE } from "./config.js";

export interface TtsAudio {
  audioBuffer: Buffer;
  mime: string;
}

export interface TtsOptions {
  geminiApiKey?: string;
  geminiModel?: string;
  geminiVoice?: string;
  fetchImpl?: FetchLike;
  sayCommand?: string;
  afconvertCommand?: string;
  timeoutMs?: number;
  tempParentDir?: string;
}

export class TtsError extends Error {
  constructor(
    message: string,
    public readonly code: "empty_text" | "gemini_failed" | "local_failed" | "timeout",
  ) {
    super(message);
    this.name = "TtsError";
  }
}

type FetchLike = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

interface GeminiInlineAudio {
  data: string;
  mimeType?: string;
}

const DEFAULT_TTS_TIMEOUT_MS = 60_000;
const DEFAULT_SAY_COMMAND = "/usr/bin/say";
const DEFAULT_AFCONVERT_COMMAND = "/usr/bin/afconvert";
const GEMINI_TTS_SAMPLE_RATE = 24_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const OUTPUT_LIMIT_BYTES = 1024 * 1024;

export async function synthesizeSpeech(text: string, options: TtsOptions = {}): Promise<TtsAudio> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new TtsError("text-to-speech input is empty", "empty_text");
  }

  if (options.geminiApiKey?.trim()) {
    try {
      return await synthesizeSpeechWithGemini(trimmed, options);
    } catch {
      // Gemini is the primary provider, but S3a requires local fallback to keep text responses alive.
    }
  }

  return synthesizeSpeechWithSay(trimmed, options);
}

export async function synthesizeSpeechWithGemini(text: string, options: TtsOptions = {}): Promise<TtsAudio> {
  const apiKey = options.geminiApiKey?.trim();
  if (!apiKey) {
    throw new TtsError("Gemini TTS API key is missing", "gemini_failed");
  }

  const model = options.geminiModel?.trim() || DEFAULT_GEMINI_TTS_MODEL;
  const voiceName = options.geminiVoice?.trim() || DEFAULT_GEMINI_TTS_VOICE;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(buildGeminiTtsRequest(text, model, voiceName)),
      signal: controller.signal,
    });
  } catch {
    throw new TtsError("Gemini TTS request failed", "gemini_failed");
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new TtsError(`Gemini TTS returned ${response.status}`, "gemini_failed");
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new TtsError("Gemini TTS returned invalid JSON", "gemini_failed");
  }

  const inlineAudio = extractGeminiInlineAudio(payload);
  if (!inlineAudio) {
    throw new TtsError("Gemini TTS response did not include audio", "gemini_failed");
  }

  const audioBuffer = Buffer.from(inlineAudio.data, "base64");
  if (audioBuffer.length === 0) {
    throw new TtsError("Gemini TTS response included empty audio", "gemini_failed");
  }

  if (isWavBuffer(audioBuffer)) {
    return { audioBuffer, mime: "audio/wav" };
  }

  return {
    audioBuffer: pcmS16leToWav(audioBuffer, GEMINI_TTS_SAMPLE_RATE),
    mime: "audio/wav",
  };
}

export async function synthesizeSpeechWithSay(text: string, options: TtsOptions = {}): Promise<TtsAudio> {
  const tempDir = await mkdtemp(join(options.tempParentDir ?? tmpdir(), "evenapp-tts-"));
  try {
    const textPath = join(tempDir, "input.txt");
    const aiffPath = join(tempDir, "speech.aiff");
    const wavPath = join(tempDir, "speech.wav");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;

    await writeFile(textPath, text, { mode: 0o600 });
    await runProcess(options.sayCommand ?? DEFAULT_SAY_COMMAND, ["-o", aiffPath, "-f", textPath], timeoutMs, "local_failed");
    await runProcess(
      options.afconvertCommand ?? DEFAULT_AFCONVERT_COMMAND,
      ["-f", "WAVE", "-d", "LEI16@24000", aiffPath, wavPath],
      timeoutMs,
      "local_failed",
    );

    const audioBuffer = await readFile(wavPath);
    if (!isWavBuffer(audioBuffer) || audioBuffer.length <= 44) {
      throw new TtsError("local text-to-speech returned invalid audio", "local_failed");
    }

    return { audioBuffer, mime: "audio/wav" };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function buildGeminiTtsRequest(text: string, model: string, voiceName: string): object {
  // Gemini TTS requires a read-aloud instruction wrapper; passing raw text yields
  // 400 "Model tried to generate text" or a 200 with no audio. Verified 2026-06-09.
  return {
    contents: [{
      parts: [{ text: `次の文を、余計な言葉を加えず、書かれた通りに読み上げてください: ${text}` }],
    }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
      },
    },
    model,
  };
}

export function extractGeminiInlineAudio(payload: unknown): GeminiInlineAudio | undefined {
  if (!isRecord(payload)) return undefined;
  const candidates = payload.candidates;
  if (!Array.isArray(candidates)) return undefined;

  for (const candidate of candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) continue;

    for (const part of candidate.content.parts) {
      if (!isRecord(part)) continue;
      const inlineData = isRecord(part.inlineData) ? part.inlineData : isRecord(part.inline_data) ? part.inline_data : undefined;
      if (!inlineData) continue;

      const data = inlineData.data;
      if (typeof data !== "string" || !data.trim()) continue;

      const mimeType = typeof inlineData.mimeType === "string"
        ? inlineData.mimeType
        : typeof inlineData.mime_type === "string"
          ? inlineData.mime_type
          : undefined;
      return { data, mimeType };
    }
  }

  return undefined;
}

export function pcmS16leToWav(pcmBuffer: Buffer, sampleRate: number): Buffer {
  const wav = Buffer.alloc(44 + pcmBuffer.length);
  const byteRate = sampleRate * CHANNELS * (BITS_PER_SAMPLE / 8);
  const blockAlign = CHANNELS * (BITS_PER_SAMPLE / 8);

  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + pcmBuffer.length, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(CHANNELS, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(BITS_PER_SAMPLE, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(pcmBuffer.length, 40);
  pcmBuffer.copy(wav, 44);

  return wav;
}

function isWavBuffer(audioBuffer: Buffer): boolean {
  return audioBuffer.length >= 12
    && audioBuffer.toString("ascii", 0, 4) === "RIFF"
    && audioBuffer.toString("ascii", 8, 12) === "WAVE";
}

async function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  failureCode: TtsError["code"],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new TtsError("text-to-speech command timed out", "timeout"));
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
      reject(new TtsError("text-to-speech command failed", failureCode));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        reject(new TtsError("text-to-speech command failed", failureCode));
        return;
      }

      resolve();
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
