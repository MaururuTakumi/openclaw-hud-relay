import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BackendError,
  DEFAULT_PROCESS_TIMEOUT_MS,
  buildOpenClawArgs,
  extractReplyText,
  runBackendAsk,
} from "../src/openclaw.js";

test("default openclaw process timeout is five minutes", () => {
  assert.equal(DEFAULT_PROCESS_TIMEOUT_MS, 300_000);
});

test("buildOpenClawArgs includes non-empty agent and omits deliver", () => {
  const args = buildOpenClawArgs({
    agentId: "tech-lab-claude",
    sessionKey: "evenapp:glasses:main",
    text: "hello",
  });

  assert.deepEqual(args, [
    "agent",
    "--agent",
    "tech-lab-claude",
    "--session-key",
    "evenapp:glasses:main",
    "--message",
    "hello",
    "--json",
  ]);
  assert.equal(args.includes("--deliver"), false);
});

test("buildOpenClawArgs omits empty or whitespace agent and omits deliver", () => {
  for (const agentId of ["", "   "]) {
    const args = buildOpenClawArgs({
      agentId,
      sessionKey: "evenapp:glasses:main",
      text: "hello",
    });

    assert.deepEqual(args, [
      "agent",
      "--session-key",
      "evenapp:glasses:main",
      "--message",
      "hello",
      "--json",
    ]);
    assert.equal(args.includes("--agent"), false);
    assert.equal(args.includes("--deliver"), false);
  }
});

test("extractReplyText reads result.payloads[0].text", () => {
  const reply = extractReplyText(JSON.stringify({
    result: {
      payloads: [{ text: "PONG", mediaUrl: null }],
    },
  }));

  assert.equal(reply, "PONG");
});

test("runBackendAsk uses the current openclaw CLI path when backend is openclaw", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evenapp-openclaw-"));
  const command = join(dir, "fake-openclaw");
  await writeFile(command, [
    "#!/bin/sh",
    "printf '%s\\n' '{\"result\":{\"payloads\":[{\"text\":\"openclaw reply\"}]}}'",
    "",
  ].join("\n"), { mode: 0o700 });
  await chmod(command, 0o700);

  try {
    const result = await runBackendAsk({
      backend: {
        type: "openclaw",
        command,
        agentId: "test-agent",
      },
      sessionKey: "test-session",
      text: "hello",
      processTimeoutMs: 1000,
    });

    assert.equal(result.replyText, "openclaw reply");
    assert.equal(typeof result.latencyMs, "number");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runBackendAsk posts to OpenAI-compatible chat completions and returns message content", async () => {
  const seen: Array<{ url: string; authorization?: string; body: unknown }> = [];
  const server = await startMockOpenAiServer(async (req, res, body) => {
    seen.push({
      url: req.url ?? "",
      authorization: req.headers.authorization,
      body: JSON.parse(body || "{}") as unknown,
    });
    writeJson(res, 200, {
      choices: [{ message: { content: "compatible reply" } }],
    });
  });

  try {
    const result = await runBackendAsk({
      backend: {
        type: "openai-compatible",
        baseUrl: `${server.origin}/v1/`,
        apiKey: "test-openai-key",
        model: "test-model",
      },
      sessionKey: "ignored-by-openai",
      text: "hello",
      processTimeoutMs: 1000,
    });

    assert.equal(result.replyText, "compatible reply");
    assert.deepEqual(seen, [{
      url: "/v1/chat/completions",
      authorization: "Bearer test-openai-key",
      body: {
        messages: [{ role: "user", content: "hello" }],
        stream: false,
        model: "test-model",
      },
    }]);
  } finally {
    await server.close();
  }
});

test("runBackendAsk allows localhost OpenAI-compatible backend without an API key or model", async () => {
  const seen: Array<{ authorization?: string; body: unknown }> = [];
  const server = await startMockOpenAiServer(async (req, res, body) => {
    seen.push({
      authorization: req.headers.authorization,
      body: JSON.parse(body || "{}") as unknown,
    });
    writeJson(res, 200, {
      choices: [{ message: { content: "local reply" } }],
    });
  });

  try {
    const result = await runBackendAsk({
      backend: {
        type: "openai-compatible",
        baseUrl: `${server.origin}/v1`,
      },
      sessionKey: "ignored",
      text: "hello",
      processTimeoutMs: 1000,
    });

    assert.equal(result.replyText, "local reply");
    assert.deepEqual(seen, [{
      authorization: undefined,
      body: {
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      },
    }]);
  } finally {
    await server.close();
  }
});

test("runBackendAsk maps OpenAI-compatible HTTP errors without leaking URL, key, or body", async () => {
  const server = await startMockOpenAiServer(async (_req, res) => {
    writeJson(res, 500, {
      error: "secret details test-openai-key http://127.0.0.1/private",
    });
  });

  try {
    const error = await rejectBackendAsk({
      backend: {
        type: "openai-compatible",
        baseUrl: `${server.origin}/v1`,
        apiKey: "test-openai-key",
      },
      sessionKey: "ignored",
      text: "hello",
      processTimeoutMs: 1000,
    });

    assert.equal(error.code, "http_error");
    assert.equal(error.message, "OpenAI-compatible backend returned HTTP 500");
    assert.equal(error.message.includes(server.origin), false);
    assert.equal(error.message.includes("test-openai-key"), false);
    assert.equal(error.message.includes("secret details"), false);
  } finally {
    await server.close();
  }
});

test("runBackendAsk maps OpenAI-compatible missing reply to sanitized error", async () => {
  const server = await startMockOpenAiServer(async (_req, res) => {
    writeJson(res, 200, { choices: [{ message: { content: "" } }] });
  });

  try {
    const error = await rejectBackendAsk({
      backend: {
        type: "openai-compatible",
        baseUrl: `${server.origin}/v1`,
      },
      sessionKey: "ignored",
      text: "hello",
      processTimeoutMs: 1000,
    });

    assert.equal(error.code, "missing_reply");
    assert.equal(error.message, "OpenAI-compatible response did not include choices[0].message.content");
  } finally {
    await server.close();
  }
});

test("runBackendAsk aborts OpenAI-compatible requests using OPENCLAW_TIMEOUT_MS", async () => {
  const server = await startMockOpenAiServer(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  try {
    const error = await rejectBackendAsk({
      backend: {
        type: "openai-compatible",
        baseUrl: `${server.origin}/v1`,
      },
      sessionKey: "ignored",
      text: "hello",
      processTimeoutMs: 25,
    });

    assert.equal(error.code, "timeout");
    assert.equal(error.message, "OpenAI-compatible backend timed out");
  } finally {
    await server.close();
  }
});

test("runBackendAsk returns friendly partial config errors for OpenAI-compatible backend", async () => {
  const missingBaseUrl = await rejectBackendAsk({
    backend: {
      type: "openai-compatible",
    },
    sessionKey: "ignored",
    text: "hello",
    processTimeoutMs: 1000,
  });

  assert.equal(missingBaseUrl.code, "configuration");
  assert.equal(missingBaseUrl.message, "OPENAI_BASE_URL is required when BACKEND=openai-compatible");

  const missingApiKey = await rejectBackendAsk({
    backend: {
      type: "openai-compatible",
      baseUrl: "https://api.example.test/v1",
    },
    sessionKey: "ignored",
    text: "hello",
    processTimeoutMs: 1000,
  });

  assert.equal(missingApiKey.code, "configuration");
  assert.equal(missingApiKey.message, "OPENAI_API_KEY is required for non-local OPENAI_BASE_URL");
});

async function rejectBackendAsk(options: Parameters<typeof runBackendAsk>[0]): Promise<BackendError> {
  try {
    await runBackendAsk(options);
  } catch (error) {
    assert.equal(error instanceof BackendError, true);
    return error as BackendError;
  }
  throw new Error("expected runBackendAsk to reject");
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

function writeJson(res: ServerResponse, statusCode: number, body: object): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
