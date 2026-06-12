#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const relayUrl = process.argv[2] ?? "ws://127.0.0.1:8788/live";
const wavPath = process.argv[3] ?? "/tmp/user_voice_16k.wav";
const env = readEnv(".env");
const secret = process.env.RELAY_SHARED_SECRET ?? env.RELAY_SHARED_SECRET;
const sessionKey = process.env.SESSION_KEY ?? env.SESSION_KEY ?? "evenapp:glasses:main";

if (!secret) {
  console.error("RELAY_SHARED_SECRET is required in process env or .env");
  process.exit(2);
}

const audio = extractWavPcm(readFileSync(wavPath));
const socket = new WebSocket(relayUrl);
const partials = [];
let finalText = "";
let sawReady = false;
let streamStarted = false;

const timeout = setTimeout(() => {
  console.error("Timed out waiting for live transcription");
  socket.close();
  process.exit(1);
}, 30000);

socket.on("open", () => {
  console.log(`connected ${redactRelayUrl(relayUrl)}`);
  socket.send(JSON.stringify({ type: "auth", secret, sessionKey }));
});

socket.on("message", async (data) => {
  const payload = JSON.parse(data.toString("utf8"));

  if (payload.type === "ready" && !streamStarted) {
    sawReady = true;
    streamStarted = true;
    console.log(`ready; streaming ${audio.length} bytes from ${wavPath}`);
    await streamAudio(socket, audio);
    socket.send(JSON.stringify({ type: "stop" }));
    return;
  }

  if (payload.type === "partial") {
    partials.push(payload.text);
    console.log(`partial: ${payload.text}`);
    return;
  }

  if (payload.type === "final") {
    finalText = payload.text;
    console.log(`final: ${finalText}`);
    clearTimeout(timeout);
    socket.close();
    return;
  }

  if (payload.type === "error") {
    console.error(`relay error: ${payload.code ?? "unknown"}`);
    clearTimeout(timeout);
    socket.close();
    process.exit(1);
  }
});

socket.on("close", () => {
  clearTimeout(timeout);
  if (!sawReady || partials.length === 0) {
    console.error(`closed before partial transcript; ready=${sawReady} partials=${partials.length}`);
    process.exit(1);
  }
  console.log(`ok partials=${partials.length} finalLength=${finalText.length}`);
});

socket.on("error", (error) => {
  clearTimeout(timeout);
  console.error(`websocket error: ${error.message}`);
  process.exit(1);
});

async function streamAudio(ws, buffer) {
  const chunkBytes = 3200;
  for (let offset = 0; offset < buffer.length; offset += chunkBytes) {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(buffer.subarray(offset, offset + chunkBytes));
    await sleep(100);
  }
}

function readEnv(path) {
  try {
    const values = {};
    for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = rawLine.indexOf("=");
      if (eq <= 0) continue;
      const key = rawLine.slice(0, eq).trim();
      const value = rawLine.slice(eq + 1).trim();
      values[key] = stripQuotes(value);
    }
    return values;
  } catch {
    return {};
  }
}

function stripQuotes(value) {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  return (first === last && (first === "\"" || first === "'")) ? value.slice(1, -1) : value;
}

function extractWavPcm(wav) {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("input must be a WAV file");
  }

  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt ") {
      channels = wav.readUInt16LE(start + 2);
      sampleRate = wav.readUInt32LE(start + 4);
      bitsPerSample = wav.readUInt16LE(start + 14);
    } else if (id === "data") {
      dataStart = start;
      dataSize = size;
      break;
    }
    offset = start + size + (size % 2);
  }

  if (sampleRate !== 16000 || channels !== 1 || bitsPerSample !== 16) {
    throw new Error(`expected 16kHz mono 16-bit PCM WAV, got rate=${sampleRate} channels=${channels} bits=${bitsPerSample}`);
  }
  if (dataStart < 0 || dataSize <= 0) {
    throw new Error("WAV data chunk not found");
  }
  return wav.subarray(dataStart, dataStart + dataSize);
}

function redactRelayUrl(url) {
  const parsed = new URL(url);
  parsed.search = "";
  return parsed.toString();
}
