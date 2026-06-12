import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseHubPairingString } from "../app/src/pairing.js";
import { createHubPairing, runPairCli } from "../src/pair.js";

const HUB_URL = "wss://hub.example.test/hub";
const LOCAL_HUB_URL = "ws://127.0.0.1:8789/hub";

test("createHubPairing is idempotent for an existing .env.hub", () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-pair-"));
  try {
    const first = createHubPairing({ cwd: dir, hubUrl: HUB_URL });
    const second = createHubPairing({ cwd: dir, hubUrl: HUB_URL });

    assert.equal(second.pairingString, first.pairingString);
    assert.deepEqual(second.config, first.config);
    assert.deepEqual(decodePairing(second.pairingString), {
      v: 2,
      hubUrl: HUB_URL,
      pairId: first.config.pairId,
      e2eKey: first.config.e2eKey,
    });
    assert.deepEqual(parseHubPairingString(second.pairingString), {
      v: 2,
      hubUrl: HUB_URL.replace(/\/$/, ""),
      pairId: first.config.pairId,
      e2eKey: first.config.e2eKey,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPairCli reads HUB_URL from the environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-pair-"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const exitCode = await runPairCli({
      args: ["--no-qr"],
      cwd: dir,
      env: { HUB_URL },
    }, {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
      stderr: { write: (chunk: string) => { stderr.push(chunk); return true; } },
    });

    assert.equal(exitCode, 0);
    assert.equal(stderr.join(""), "");
    assert.equal(parseHubPairingString(stdout.join("").trim()).hubUrl, HUB_URL.replace(/\/$/, ""));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPairCli accepts local ws HUB_URL for setup E2E", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-pair-"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const exitCode = await runPairCli({
      args: ["--no-qr"],
      cwd: dir,
      env: { HUB_URL: LOCAL_HUB_URL },
    }, {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
      stderr: { write: (chunk: string) => { stderr.push(chunk); return true; } },
    });

    assert.equal(exitCode, 0);
    assert.equal(stderr.join(""), "");
    assert.equal(parseHubPairingString(stdout.join("").trim()).hubUrl, LOCAL_HUB_URL.replace(/\/$/, ""));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createHubPairing --rotate changes persisted pairing material", () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-pair-"));
  try {
    const first = createHubPairing({ cwd: dir, hubUrl: HUB_URL });
    const rotated = createHubPairing({ cwd: dir, hubUrl: HUB_URL, rotate: true });
    const after = createHubPairing({ cwd: dir, hubUrl: HUB_URL });

    assert.notEqual(rotated.pairingString, first.pairingString);
    assert.notEqual(rotated.config.pairId, first.config.pairId);
    assert.notEqual(rotated.config.e2eKey, first.config.e2eKey);
    assert.equal(after.pairingString, rotated.pairingString);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createHubPairing writes .env.hub with 0600 permissions and no raw secret log format", () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-pair-"));
  try {
    const result = createHubPairing({
      cwd: dir,
      hubUrl: `${HUB_URL}#ignored`,
      generatePairId: () => Buffer.alloc(16, 1).toString("base64url"),
      generateE2eKey: () => Buffer.alloc(32, 2).toString("base64url"),
    });
    const envPath = join(dir, ".env.hub");
    const content = readFileSync(envPath, "utf8");

    assert.equal(statSync(envPath).mode & 0o777, 0o600);
    assert.equal(result.config.hubUrl, HUB_URL);
    assert.match(content, /^HUB_URL=wss:\/\/hub\.example\.test\/hub\n/m);
    assert.match(content, /^HUB_PAIR_ID=AQEBAQEBAQEBAQEBAQEBAQ\n/m);
    assert.match(content, /^HUB_E2E_KEY=AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI\n/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPairCli returns a helpful error when HUB_URL is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evenapp-pair-"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const exitCode = await runPairCli({
      args: ["--no-qr"],
      cwd: dir,
      env: {},
    }, {
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } },
      stderr: { write: (chunk: string) => { stderr.push(chunk); return true; } },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.join(""), "");
    assert.match(stderr.join(""), /HUB_URL is required/);
    assert.match(stderr.join(""), /wss:\/\/your-hub\.example\/hub/);
    assert.match(stderr.join(""), /ws:\/\/127\.0\.0\.1:8789\/hub/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function decodePairing(pairingString: string): unknown {
  return JSON.parse(Buffer.from(pairingString, "base64url").toString("utf8"));
}
