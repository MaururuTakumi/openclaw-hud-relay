import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PUBLIC_HUB_URL,
  DEFAULT_PUBLIC_REPO_URL,
  loadAppConfig,
  loadAppConnection,
} from "../app/src/app-config.js";
import {
  serializeHubPairing,
  type HubPairing,
  type PairingStorage,
} from "../app/src/pairing.js";

const STORED_PAIRING: HubPairing = {
  v: 2,
  hubUrl: "wss://hub.example.test",
  pairId: Buffer.alloc(16, 2).toString("base64url"),
  e2eKey: Buffer.alloc(32, 3).toString("base64url"),
};

test("loadAppConnection prefers bundled direct config and bypasses onboarding storage", async () => {
  const storage = new FakeStorage(serializeHubPairing(STORED_PAIRING));
  const connection = await loadAppConnection(storage, {
    env: {},
    fetchConfig: jsonFetch({
      relayUrl: "http://127.0.0.1:8788",
      sharedSecret: "direct-secret",
      sessionKey: "direct-session",
      ttsEnabled: false,
      realtimeEnabled: false,
    }),
  });

  assert.equal(connection.mode, "direct");
  assert.equal(connection.source, "runtime-config");
  if (connection.mode === "direct") {
    assert.deepEqual(connection.config, {
      relayUrl: "http://127.0.0.1:8788",
      sharedSecret: "direct-secret",
      sessionKey: "direct-session",
      ttsEnabled: false,
      realtimeEnabled: false,
    });
  }
  assert.deepEqual(storage.getCalls, []);
});

test("loadAppConnection lets bundled config override Vite env direct values", async () => {
  const storage = new FakeStorage("");
  const connection = await loadAppConnection(storage, {
    env: {
      VITE_EVEN_RELAY_URL: "http://env-relay.example.test:8788",
      VITE_EVEN_SHARED_SECRET: "env-secret",
      VITE_EVEN_SESSION_KEY: "env-session",
      VITE_EVEN_TTS_ENABLED: "true",
    },
    fetchConfig: jsonFetch({
      relayUrl: "http://127.0.0.1:8788",
      sharedSecret: "runtime-secret",
      sessionKey: "runtime-session",
      ttsEnabled: false,
    }),
  });

  assert.equal(connection.mode, "direct");
  assert.equal(connection.source, "runtime-config");
  if (connection.mode === "direct") {
    assert.equal(connection.config.relayUrl, "http://127.0.0.1:8788");
    assert.equal(connection.config.sharedSecret, "runtime-secret");
    assert.equal(connection.config.sessionKey, "runtime-session");
    assert.equal(connection.config.ttsEnabled, false);
  }
  assert.deepEqual(storage.getCalls, []);
});

test("loadAppConnection restores saved v2 pairing when direct config is absent", async () => {
  const storage = new FakeStorage(serializeHubPairing(STORED_PAIRING));
  const connection = await loadAppConnection(storage, {
    env: {},
    fetchConfig: missingFetch(),
  });

  assert.equal(connection.mode, "hub");
  if (connection.mode === "hub") {
    assert.deepEqual(connection.pairing, STORED_PAIRING);
    assert.deepEqual(connection.publicConfig, {
      publicRepoUrl: DEFAULT_PUBLIC_REPO_URL,
      publicHubUrl: DEFAULT_PUBLIC_HUB_URL,
    });
  }
  assert.deepEqual(storage.getCalls, ["openclaw-hud:pairing:v2"]);
});

test("loadAppConnection returns onboarding when neither direct config nor stored pairing exists", async () => {
  const storage = new FakeStorage("");
  const connection = await loadAppConnection(storage, {
    env: {},
    fetchConfig: missingFetch(),
  });

  assert.deepEqual(connection, {
    mode: "onboarding",
    publicConfig: {
      publicRepoUrl: DEFAULT_PUBLIC_REPO_URL,
      publicHubUrl: DEFAULT_PUBLIC_HUB_URL,
    },
    source: "missing-config",
  });
});

test("loadAppConnection carries public onboarding URLs without enabling direct mode", async () => {
  const storage = new FakeStorage("");
  const connection = await loadAppConnection(storage, {
    env: {},
    fetchConfig: jsonFetch({
      publicRepoUrl: "https://github.com/example/openclaw-hud-relay",
      publicHubUrl: "wss://hub.example.test/hub",
    }),
  });

  assert.deepEqual(connection, {
    mode: "onboarding",
    publicConfig: {
      publicRepoUrl: "https://github.com/example/openclaw-hud-relay",
      publicHubUrl: "wss://hub.example.test/hub",
    },
    source: "missing-config",
  });
  assert.deepEqual(storage.getCalls, ["openclaw-hud:pairing:v2"]);
});

test("loadAppConnection reads public onboarding URLs from Vite env", async () => {
  const storage = new FakeStorage("");
  const connection = await loadAppConnection(storage, {
    env: {
      VITE_EVEN_PUBLIC_REPO_URL: "https://github.com/env/openclaw-hud-relay",
      VITE_EVEN_PUBLIC_HUB_URL: "wss://hub.env.example/hub",
    },
    fetchConfig: missingFetch(),
  });

  assert.equal(connection.mode, "onboarding");
  if (connection.mode === "onboarding") {
    assert.deepEqual(connection.publicConfig, {
      publicRepoUrl: "https://github.com/env/openclaw-hud-relay",
      publicHubUrl: "wss://hub.env.example/hub",
    });
  }
});

test("loadAppConfig keeps legacy direct error when no shared secret is configured", async () => {
  await assert.rejects(
    loadAppConfig({
      env: {},
      fetchConfig: missingFetch(),
    }),
    /Set sharedSecret in evenapp.config.json or VITE_EVEN_SHARED_SECRET/,
  );
});

class FakeStorage implements PairingStorage {
  readonly getCalls: string[] = [];
  readonly setCalls: Array<[string, string]> = [];

  constructor(private value: string) {}

  async getLocalStorage(key: string): Promise<string> {
    this.getCalls.push(key);
    return this.value;
  }

  async setLocalStorage(key: string, value: string): Promise<boolean> {
    this.setCalls.push([key, value]);
    this.value = value;
    return true;
  }
}

function jsonFetch(payload: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function missingFetch(): typeof fetch {
  return async () => new Response("", { status: 404 });
}
