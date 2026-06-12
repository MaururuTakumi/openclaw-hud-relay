import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_TTS_VOICE,
  DEFAULT_WHISPER_MODEL,
  DEFAULT_BACKEND,
  DEFAULT_OPENCLAW_AGENT_ID,
  DEFAULT_OPENCLAW_TIMEOUT_MS,
  DEFAULT_RELAY_PORT,
  DEFAULT_SESSION_KEY,
  loadRelayConfig,
  parseEnv,
} from "../src/config.js";

const RELAY_ENV_KEYS = [
  "RELAY_SHARED_SECRET",
  "OPENCLAW_AGENT_ID",
  "OPENCLAW_TIMEOUT_MS",
  "BACKEND",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_MODEL",
  "SESSION_KEY",
  "RELAY_PORT",
  "GEMINI_API_KEY",
  "GEMINI_TTS_API_KEY",
  "GEMINI_TTS_MODEL",
  "GEMINI_TTS_VOICE",
  "GEMINI_LIVE_MODEL",
  "WHISPER_MODEL",
  "HUB_URL",
  "HUB_PAIR_ID",
  "HUB_E2E_KEY",
] as const;

function withCleanRelayProcessEnv<T>(fn: () => T): T {
  const snapshot = new Map<string, string | undefined>();
  for (const key of RELAY_ENV_KEYS) {
    snapshot.set(key, process.env[key]);
    delete process.env[key];
  }

  try {
    return fn();
  } finally {
    for (const [key, value] of snapshot) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("parseEnv reads keyed dotenv-style values and ignores unkeyed lines", () => {
  const env = parseEnv("unkeyed-secret\nOPENCLAW_AGENT_ID=agent-a\nSESSION_KEY='s1'\nRELAY_PORT=9000\n");

  assert.equal(env.get("OPENCLAW_AGENT_ID"), "agent-a");
  assert.equal(env.get("SESSION_KEY"), "s1");
  assert.equal(env.get("RELAY_PORT"), "9000");
  assert.equal(env.has("unkeyed-secret"), false);
});

test("loadRelayConfig preserves existing .env content and appends generated secret", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "unkeyed-secret\n", { mode: 0o600 });

      const config = loadRelayConfig({
        cwd: dir,
        generateSecret: () => "generated-secret",
      });

      assert.equal(DEFAULT_OPENCLAW_AGENT_ID, "");
      assert.equal(config.openclawAgentId, "");
      assert.equal(DEFAULT_BACKEND, "openclaw");
      assert.deepEqual(config.backend, { type: "openclaw", agentId: "" });
      assert.equal(config.sessionKey, DEFAULT_SESSION_KEY);
      assert.equal(config.port, DEFAULT_RELAY_PORT);
      assert.equal(config.openclawTimeoutMs, DEFAULT_OPENCLAW_TIMEOUT_MS);
      assert.equal(config.relaySharedSecret, "generated-secret");
      assert.equal(config.geminiTtsApiKey, undefined);
      assert.equal(config.geminiTtsModel, DEFAULT_GEMINI_TTS_MODEL);
      assert.equal(config.geminiTtsVoice, DEFAULT_GEMINI_TTS_VOICE);
      assert.equal(config.geminiLiveModel, DEFAULT_GEMINI_LIVE_MODEL);
      assert.equal(config.whisperModel, DEFAULT_WHISPER_MODEL);
      assert.equal(config.hub, undefined);
      assert.equal(readFileSync(envPath, "utf8"), "unkeyed-secret\nRELAY_SHARED_SECRET=generated-secret\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads optional Whisper model", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "WHISPER_MODEL=medium",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(config.whisperModel, "medium");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads OPENCLAW_TIMEOUT_MS and defaults to five minutes", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "OPENCLAW_TIMEOUT_MS=120000",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(DEFAULT_OPENCLAW_TIMEOUT_MS, 300_000);
      assert.equal(config.openclawTimeoutMs, 120_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig rejects invalid OPENCLAW_TIMEOUT_MS", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "OPENCLAW_TIMEOUT_MS=0",
        "",
      ].join("\n"), { mode: 0o600 });

      assert.throws(() => loadRelayConfig({ cwd: dir }), /OPENCLAW_TIMEOUT_MS must be a positive integer/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig treats empty OPENCLAW_AGENT_ID as default-main routing", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "OPENCLAW_AGENT_ID=   ",
        "SESSION_KEY=   ",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(config.openclawAgentId, "");
      assert.equal(config.sessionKey, DEFAULT_SESSION_KEY);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads non-empty OPENCLAW_AGENT_ID", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "OPENCLAW_AGENT_ID=agent-a",
        "SESSION_KEY=session-a",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(config.openclawAgentId, "agent-a");
      assert.equal(config.sessionKey, "session-a");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads OpenAI-compatible backend settings", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "BACKEND=openai-compatible",
        "OPENAI_BASE_URL=http://127.0.0.1:8642/v1",
        "OPENAI_API_KEY=test-key",
        "OPENAI_MODEL=test-model",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.deepEqual(config.backend, {
        type: "openai-compatible",
        baseUrl: "http://127.0.0.1:8642/v1",
        apiKey: "test-key",
        model: "test-model",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig keeps partial OpenAI-compatible config for friendly request-time error", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "BACKEND=openai-compatible",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.deepEqual(config.backend, {
        type: "openai-compatible",
        baseUrl: undefined,
        apiKey: undefined,
        model: undefined,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig rejects unknown backend", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "BACKEND=hermes",
        "",
      ].join("\n"), { mode: 0o600 });

      assert.throws(() => loadRelayConfig({ cwd: dir }), /BACKEND must be either openclaw or openai-compatible/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads optional Gemini TTS settings without generating them", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "GEMINI_TTS_API_KEY=test-key",
        "GEMINI_TTS_MODEL=gemini-test-model",
        "GEMINI_TTS_VOICE=Puck",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(config.geminiTtsApiKey, "test-key");
      assert.equal(config.geminiTtsModel, "gemini-test-model");
      assert.equal(config.geminiTtsVoice, "Puck");
      assert.equal(readFileSync(envPath, "utf8").includes("GEMINI_TTS_API_KEY=test-key"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig prefers GEMINI_API_KEY over GEMINI_TTS_API_KEY", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "GEMINI_API_KEY=preferred-key",
        "GEMINI_TTS_API_KEY=fallback-key",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(config.geminiTtsApiKey, "preferred-key");
      assert.equal(readFileSync(envPath, "utf8").includes("GEMINI_TTS_API_KEY=fallback-key"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads optional Gemini Live model", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "GEMINI_LIVE_MODEL=gemini-live-test",
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.equal(config.geminiLiveModel, "gemini-live-test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig reads optional hub connector settings", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      const pairId = Buffer.alloc(16, 7).toString("base64url");
      const e2eKey = Buffer.alloc(32, 8).toString("base64url");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "HUB_URL=wss://hub.example.test/hub#secret-fragment",
        `HUB_PAIR_ID=${pairId}`,
        `HUB_E2E_KEY=${e2eKey}`,
        "",
      ].join("\n"), { mode: 0o600 });

      const config = loadRelayConfig({ cwd: dir });

      assert.deepEqual(config.hub, {
        hubUrl: "wss://hub.example.test/hub",
        pairId,
        e2eKey,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig rejects partial hub connector settings", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "HUB_URL=wss://hub.example.test/hub",
        "",
      ].join("\n"), { mode: 0o600 });

      assert.throws(
        () => loadRelayConfig({ cwd: dir }),
        /HUB_URL, HUB_PAIR_ID, and HUB_E2E_KEY must be set together/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig can ignore partial hub environment during setup bootstrap", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, "RELAY_SHARED_SECRET=test-secret\n", { mode: 0o600 });
      process.env.HUB_URL = "ws://127.0.0.1:8789/hub";

      const config = loadRelayConfig({ cwd: dir, ignoreHub: true });

      assert.equal(config.hub, undefined);
      assert.throws(
        () => loadRelayConfig({ cwd: dir }),
        /HUB_URL, HUB_PAIR_ID, and HUB_E2E_KEY must be set together/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadRelayConfig rejects invalid hub connector identifiers", () => {
  withCleanRelayProcessEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "evenapp-config-"));
    try {
      const envPath = join(dir, ".env");
      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "HUB_URL=https://hub.example.test/hub",
        "HUB_PAIR_ID=short",
        `HUB_E2E_KEY=${Buffer.alloc(32, 8).toString("base64url")}`,
        "",
      ].join("\n"), { mode: 0o600 });

      assert.throws(() => loadRelayConfig({ cwd: dir }), /HUB_URL must use ws or wss/);

      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "HUB_URL=wss://hub.example.test/hub",
        "HUB_PAIR_ID=short",
        `HUB_E2E_KEY=${Buffer.alloc(32, 8).toString("base64url")}`,
        "",
      ].join("\n"), { mode: 0o600 });

      assert.throws(() => loadRelayConfig({ cwd: dir }), /HUB_PAIR_ID must be a 16-byte base64url value/);

      writeFileSync(envPath, [
        "RELAY_SHARED_SECRET=test-secret",
        "HUB_URL=wss://hub.example.test/hub",
        `HUB_PAIR_ID=${Buffer.alloc(16, 7).toString("base64url")}`,
        "HUB_E2E_KEY=short",
        "",
      ].join("\n"), { mode: 0o600 });

      assert.throws(() => loadRelayConfig({ cwd: dir }), /HUB_E2E_KEY must be a 32-byte base64url value/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
