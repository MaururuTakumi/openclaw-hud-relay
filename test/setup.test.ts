import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const setupScript = readFileSync("setup.sh", "utf8");

test("setup.sh has valid POSIX shell syntax", () => {
  execFileSync("sh", ["-n", "setup.sh"], { stdio: "pipe" });
});

test("setup.sh supports SETUP_SKIP_PERSIST without launchd persistence", () => {
  assert.match(setupScript, /SETUP_SKIP_PERSIST/);
  assert.match(setupScript, /skip_persist_enabled\(\)/);
  assert.match(setupScript, /start_relay_without_persistence\(\)/);
  assert.match(setupScript, /nohup sh -c/);
  assert.match(setupScript, /PID:/);
  assert.match(setupScript, /常駐化はスキップされました。本番運用ではSETUP_SKIP_PERSISTなしで再実行してください/);
  assert.match(
    setupScript,
    /if skip_persist_enabled; then[\s\S]*start_relay_without_persistence[\s\S]*else[\s\S]*install_launchd_agent[\s\S]*fi/,
  );
});

test("setup.sh bootstrap config check ignores incomplete HUB environment", () => {
  assert.match(
    setupScript,
    /ensure_relay_env\(\) \{[\s\S]*loadRelayConfig\(\{ ignoreHub: true \}\)[\s\S]*\}/,
  );
});
