import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRelayServer, type TtsSynthesizeHandler } from "../src/server.js";
import type { RelayConfig } from "../src/config.js";
import { OpenClawError } from "../src/openclaw.js";
import { WhisperError } from "../src/whisper.js";

const baseConfig: RelayConfig = {
  envPath: "/tmp/evenapp-test.env",
  host: "127.0.0.1",
  port: 0,
  relaySharedSecret: "test-secret",
  openclawAgentId: "tech-lab-claude",
  sessionKey: "evenapp:glasses:main",
  openclawTimeoutMs: 300_000,
  geminiLiveModel: "gemini-3.1-flash-live-preview",
};

test("GET /health returns ok without exposing config", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    await close();
  }
});

test("GET / serves built app index without X-Even-Secret", async () => {
  const dist = await createStaticDist();
  const { origin, close } = await startTestServer(undefined, undefined, undefined, { staticDistDir: dist.path });
  try {
    const response = await fetch(`${origin}/`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(await response.text(), "<!doctype html><div id=\"root\"></div>");
  } finally {
    await close();
    await dist.cleanup();
  }
});

test("GET static assets and JSON use correct content types", async () => {
  const dist = await createStaticDist();
  const { origin, close } = await startTestServer(undefined, undefined, undefined, { staticDistDir: dist.path });
  try {
    const assetResponse = await fetch(`${origin}/assets/app.js`);
    assert.equal(assetResponse.status, 200);
    assert.equal(assetResponse.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(await assetResponse.text(), "console.log('evenapp');");

    const jsonResponse = await fetch(`${origin}/evenapp.config.json`);
    assert.equal(jsonResponse.status, 200);
    assert.equal(jsonResponse.headers.get("content-type"), "application/json; charset=utf-8");
    assert.deepEqual(await jsonResponse.json(), { relayUrl: "http://127.0.0.1:8788" });
  } finally {
    await close();
    await dist.cleanup();
  }
});

test("GET static rejects literal and encoded traversal", async () => {
  const dist = await createStaticDist();
  const { origin, close } = await startTestServer(undefined, undefined, undefined, { staticDistDir: dist.path });
  try {
    for (const path of [
      "/assets/../evenapp.config.json",
      "/assets/%2e%2e/evenapp.config.json",
      "/assets/%252e%252e/evenapp.config.json",
    ]) {
      const response = await rawGet(origin, path);
      assert.equal(response.status, 403);
      assert.deepEqual(JSON.parse(response.body), { error: "forbidden" });
    }
  } finally {
    await close();
    await dist.cleanup();
  }
});

test("GET static returns friendly 503 when app dist is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "evenapp-missing-dist-"));
  const missingDist = join(root, "dist");
  const { origin, close } = await startTestServer(undefined, undefined, undefined, { staticDistDir: missingDist });
  try {
    const response = await fetch(`${origin}/`);

    assert.equal(response.status, 503);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.deepEqual(await response.json(), { error: "app not built" });
  } finally {
    await close();
    await rm(root, { recursive: true, force: true });
  }
});

test("POST /ask requires X-Even-Secret", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/ask`, {
      method: "POST",
      body: JSON.stringify({ text: "hello" }),
    });

    assert.equal(response.status, 401);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  } finally {
    await close();
  }
});

test("OPTIONS /ask handles browser preflight for secret-bearing POST", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/ask`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "X-Even-Secret,content-type",
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("access-control-allow-methods"), "POST,OPTIONS");
    assert.equal(response.headers.get("access-control-allow-headers"), "X-Even-Secret,content-type");
    assert.equal(await response.text(), "");
  } finally {
    await close();
  }
});

test("OPTIONS /ask-audio handles browser preflight for secret-bearing audio POST", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/ask-audio`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "X-Even-Secret,content-type",
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("access-control-allow-methods"), "POST,OPTIONS");
    assert.equal(response.headers.get("access-control-allow-headers"), "X-Even-Secret,content-type");
    assert.equal(await response.text(), "");
  } finally {
    await close();
  }
});

test("OPTIONS /transcribe handles browser preflight for secret-bearing audio POST", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/transcribe`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "X-Even-Secret,content-type",
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("access-control-allow-methods"), "POST,OPTIONS");
    assert.equal(response.headers.get("access-control-allow-headers"), "X-Even-Secret,content-type");
    assert.equal(await response.text(), "");
  } finally {
    await close();
  }
});

test("POST /ask calls handler with default session and returns reply", async () => {
  const seen: Array<{ text: string; sessionKey: string }> = [];
  let ttsCalls = 0;
  const { origin, close } = await startTestServer(async (input) => {
    seen.push(input);
    return { replyText: "world", latencyMs: 12 };
  }, undefined, async () => {
    ttsCalls += 1;
    return { audioBuffer: Buffer.from("unused"), mime: "audio/wav" };
  });
  try {
    const response = await fetch(`${origin}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-even-secret": "test-secret",
      },
      body: JSON.stringify({ text: "hello" }),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await response.json(), { replyText: "world", latencyMs: 12 });
    assert.deepEqual(seen, [{ text: "hello", sessionKey: "evenapp:glasses:main" }]);
    assert.equal(ttsCalls, 0);
  } finally {
    await close();
  }
});

test("POST /ask with tts=1 adds synthesized audio fields", async () => {
  const seenTts: string[] = [];
  const { origin, close } = await startTestServer(
    async () => ({ replyText: "音声返答です", latencyMs: 12 }),
    undefined,
    async (input) => {
      seenTts.push(input.text);
      return { audioBuffer: Buffer.from("RIFFtest-audio"), mime: "audio/wav" };
    },
  );
  try {
    const response = await fetch(`${origin}/ask?tts=1`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-even-secret": "test-secret",
      },
      body: JSON.stringify({ text: "hello" }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      replyText: "音声返答です",
      latencyMs: 12,
      ttsAudioBase64: Buffer.from("RIFFtest-audio").toString("base64"),
      ttsMime: "audio/wav",
    });
    assert.deepEqual(seenTts, ["音声返答です"]);
  } finally {
    await close();
  }
});

test("POST /ask with tts=1 keeps text response when TTS fails", async () => {
  const { origin, close } = await startTestServer(
    async () => ({ replyText: "text still works", latencyMs: 12 }),
    undefined,
    async () => {
      throw new Error("local TTS failed");
    },
  );
  try {
    const response = await fetch(`${origin}/ask?tts=1`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-even-secret": "test-secret",
      },
      body: JSON.stringify({ text: "hello" }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { replyText: "text still works", latencyMs: 12 });
  } finally {
    await close();
  }
});

test("POST /ask maps openclaw timeout to friendly 502 response", async () => {
  const { origin, close } = await startTestServer(async () => {
    throw new OpenClawError("openclaw timed out", "timeout");
  });
  try {
    const response = await fetch(`${origin}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-even-secret": "test-secret",
      },
      body: JSON.stringify({ text: "hello" }),
    });

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      error: "openclawの応答に時間がかかりすぎました。少し待ってからもう一度お試しください。",
    });
  } finally {
    await close();
  }
});

test("POST /ask uses configured OpenAI-compatible backend through the default ask handler", async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const backend = await startMockOpenAiServer(async (req, res, body) => {
    seen.push({
      url: req.url ?? "",
      body: JSON.parse(body || "{}") as unknown,
    });
    writeMockJson(res, 200, {
      choices: [{ message: { content: "direct compatible reply" } }],
    });
  });
  const { origin, close } = await startTestServer(
    undefined,
    undefined,
    undefined,
    { live: false },
    {
      ...baseConfig,
      backend: {
        type: "openai-compatible",
        baseUrl: `${backend.origin}/v1`,
      },
    },
  );

  try {
    const response = await fetch(`${origin}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-even-secret": "test-secret",
      },
      body: JSON.stringify({ text: "hello direct" }),
    });

    assert.equal(response.status, 200);
    const payload = await response.json() as { replyText: string; latencyMs: number };
    assert.equal(payload.replyText, "direct compatible reply");
    assert.equal(typeof payload.latencyMs, "number");
  } finally {
    await close();
    await backend.close();
  }

  assert.deepEqual(seen, [{
    url: "/v1/chat/completions",
    body: {
      messages: [{ role: "user", content: "hello direct" }],
      stream: false,
    },
  }]);
});

test("POST /ask maps OpenAI-compatible partial config to friendly 502 response", async () => {
  const { origin, close } = await startTestServer(
    undefined,
    undefined,
    undefined,
    { live: false },
    {
      ...baseConfig,
      backend: {
        type: "openai-compatible",
      },
    },
  );
  try {
    const response = await fetch(`${origin}/ask`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-even-secret": "test-secret",
      },
      body: JSON.stringify({ text: "hello" }),
    });

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {
      error: "OPENAI_BASE_URL is required when BACKEND=openai-compatible",
    });
  } finally {
    await close();
  }
});

test("POST /ask-audio requires X-Even-Secret", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/ask-audio`, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  } finally {
    await close();
  }
});

test("POST /transcribe requires X-Even-Secret", async () => {
  const { origin, close } = await startTestServer();
  try {
    const response = await fetch(`${origin}/transcribe`, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "unauthorized" });
  } finally {
    await close();
  }
});

test("POST /transcribe returns transcript without calling openclaw", async () => {
  let askCalls = 0;
  const seenAudio: Buffer[] = [];
  const { origin, close } = await startTestServer(
    async () => {
      askCalls += 1;
      return { replyText: "unused", latencyMs: 0 };
    },
    async (input) => {
      seenAudio.push(input.audioBuffer);
      return "これはテストです";
    },
  );
  try {
    const response = await fetch(`${origin}/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        "x-even-secret": "test-secret",
      },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 200);
    assert.equal(askCalls, 0);
    assert.equal(seenAudio.length, 1);
    assert.deepEqual(seenAudio[0], Buffer.from([1, 2, 3, 4]));

    const payload = await response.json() as { transcript: string; latencyMs: number };
    assert.equal(payload.transcript, "これはテストです");
    assert.equal(typeof payload.latencyMs, "number");
    assert.equal(payload.latencyMs >= 0, true);
  } finally {
    await close();
  }
});

test("POST /transcribe maps empty transcript to friendly 422 response", async () => {
  let askCalls = 0;
  const { origin, close } = await startTestServer(
    async () => {
      askCalls += 1;
      return { replyText: "unused", latencyMs: 0 };
    },
    async () => "",
  );
  try {
    const response = await fetch(`${origin}/transcribe`, {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        "x-even-secret": "test-secret",
      },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error: "音声を認識できませんでした。もう一度お試しください。" });
    assert.equal(askCalls, 0);
  } finally {
    await close();
  }
});

test("POST /ask-audio transcribes audio and calls openclaw with transcript", async () => {
  const seenAsk: Array<{ text: string; sessionKey: string }> = [];
  const seenAudio: Buffer[] = [];
  const { origin, close } = await startTestServer(
    async (input) => {
      seenAsk.push(input);
      return { replyText: "返答です", latencyMs: 12 };
    },
    async (input) => {
      seenAudio.push(input.audioBuffer);
      return "これはテストです";
    },
  );
  try {
    const response = await fetch(`${origin}/ask-audio?sessionKey=audio-session`, {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        "x-even-secret": "test-secret",
      },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(seenAsk, [{ text: "これはテストです", sessionKey: "audio-session" }]);
    assert.equal(seenAudio.length, 1);
    assert.deepEqual(seenAudio[0], Buffer.from([1, 2, 3, 4]));

    const payload = await response.json() as { transcript: string; replyText: string; latencyMs: number };
    assert.equal(payload.transcript, "これはテストです");
    assert.equal(payload.replyText, "返答です");
    assert.equal(typeof payload.latencyMs, "number");
    assert.equal(payload.latencyMs >= 0, true);
  } finally {
    await close();
  }
});

test("POST /ask-audio with tts=1 adds synthesized reply audio", async () => {
  const { origin, close } = await startTestServer(
    async () => ({ replyText: "返答です", latencyMs: 12 }),
    async () => "これはテストです",
    async () => ({ audioBuffer: Buffer.from("RIFFaudio"), mime: "audio/wav" }),
  );
  try {
    const response = await fetch(`${origin}/ask-audio?sessionKey=audio-session&tts=1`, {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        "x-even-secret": "test-secret",
      },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 200);
    const payload = await response.json() as { ttsAudioBase64?: string; ttsMime?: string };
    assert.equal(payload.ttsAudioBase64, Buffer.from("RIFFaudio").toString("base64"));
    assert.equal(payload.ttsMime, "audio/wav");
  } finally {
    await close();
  }
});

test("POST /ask-audio maps STT failures to safe 502 response", async () => {
  const { origin, close } = await startTestServer(
    async () => ({ replyText: "unused", latencyMs: 0 }),
    async () => {
      throw new WhisperError("whisper command not found", "spawn_failed");
    },
  );
  try {
    const response = await fetch(`${origin}/ask-audio`, {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        "x-even-secret": "test-secret",
      },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "whisper command not found" });
  } finally {
    await close();
  }
});

test("POST /ask-audio maps empty transcript to friendly 422 response", async () => {
  let askCalls = 0;
  const { origin, close } = await startTestServer(
    async () => {
      askCalls += 1;
      return { replyText: "unused", latencyMs: 0 };
    },
    async () => "",
  );
  try {
    const response = await fetch(`${origin}/ask-audio`, {
      method: "POST",
      headers: {
        "content-type": "audio/wav",
        "x-even-secret": "test-secret",
      },
      body: Buffer.from([1, 2, 3, 4]),
    });

    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error: "音声を認識できませんでした。もう一度お試しください。" });
    assert.equal(askCalls, 0);
  } finally {
    await close();
  }
});

async function startTestServer(
  askHandler?: Parameters<typeof createRelayServer>[1],
  audioTranscribeHandler?: Parameters<typeof createRelayServer>[2],
  ttsSynthesizeHandler?: TtsSynthesizeHandler,
  options?: Parameters<typeof createRelayServer>[4],
  config: RelayConfig = baseConfig,
) {
  const server = createRelayServer(config, askHandler, audioTranscribeHandler, ttsSynthesizeHandler, options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function startMockOpenAiServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => Promise<void> | void,
) {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    await handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeMockJson(res: ServerResponse, statusCode: number, body: object): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function createStaticDist(): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), "evenapp-dist-"));
  await mkdir(join(path, "assets"));
  await writeFile(join(path, "index.html"), "<!doctype html><div id=\"root\"></div>");
  await writeFile(join(path, "assets", "app.js"), "console.log('evenapp');");
  await writeFile(join(path, "evenapp.config.json"), JSON.stringify({ relayUrl: "http://127.0.0.1:8788" }));

  return {
    path,
    cleanup: () => rm(path, { recursive: true, force: true }),
  };
}

function rawGet(origin: string, path: string): Promise<{ status: number; body: string }> {
  const url = new URL(origin);
  return new Promise((resolvePromise, reject) => {
    const req = request({
      hostname: url.hostname,
      port: url.port,
      path,
      method: "GET",
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}
