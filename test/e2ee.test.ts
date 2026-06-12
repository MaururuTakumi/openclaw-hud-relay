import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import {
  E2eeDecryptError,
  E2eeReplayError,
  E2eeSessionHandshake,
  createE2eeSessionCodec,
  createE2eeCodec,
  decryptE2eeFrame,
  deriveE2eeSessionKey,
  deriveE2eeNonce,
  encryptE2eeFrame,
  parseE2eeFrame,
  type E2eeFrame,
  type E2eePlaintext,
} from "../shared/e2ee.js";

const NODE_CRYPTO = webcrypto as unknown as Crypto;
const VECTOR = {
  key: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8",
  pairId: "pair-test-0000001",
  dir: "a" as const,
  seq: 7,
  nonceHex: "455632410000000000000007",
  plaintext: { type: "text", text: "hello", t: 123 } satisfies E2eePlaintext,
  ct: "mIziPrd5Yew4AvgV4ck2xN6GYcVuKBdRA+EsHfM7kXD5/k9Ei+4ZfqNjERV9fT01dpwKmFTu",
};
const SESSION_VECTOR = {
  key: VECTOR.key,
  appSalt: "EBESExQVFhcYGRobHB0eHw",
  relaySalt: "ICEiIyQlJicoKSorLC0uLw",
  sessionKey: "Ktp9PcSga6Vnxeg_j2hSeNiTBlPEAzSWjT9B4JeLoUg",
};

test("E2EE test vector fixes nonce and ciphertext", async () => {
  assert.equal(Buffer.from(deriveE2eeNonce(VECTOR.dir, VECTOR.seq)).toString("hex"), VECTOR.nonceHex);

  const frame = await encryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    dir: VECTOR.dir,
    seq: VECTOR.seq,
    plaintext: VECTOR.plaintext,
  });

  assert.deepEqual(frame, {
    v: 2,
    dir: VECTOR.dir,
    seq: VECTOR.seq,
    ct: VECTOR.ct,
  });
  assert.deepEqual(await decryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    frame,
  }), VECTOR.plaintext);
});

test("E2EE HKDF session key test vector is stable", async () => {
  assert.equal(await deriveE2eeSessionKey({
    crypto: NODE_CRYPTO,
    e2eKey: SESSION_VECTOR.key,
    appSalt: SESSION_VECTOR.appSalt,
    relaySalt: SESSION_VECTOR.relaySalt,
  }), SESSION_VECTOR.sessionKey);
});

test("E2EE session codecs derive per-session keys from exchanged salts", async () => {
  const firstApp = await createE2eeSessionCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: SESSION_VECTOR.key,
    sendDir: "a",
    appSalt: SESSION_VECTOR.appSalt,
    relaySalt: SESSION_VECTOR.relaySalt,
  });
  const firstRelay = await createE2eeSessionCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: SESSION_VECTOR.key,
    sendDir: "r",
    appSalt: SESSION_VECTOR.appSalt,
    relaySalt: SESSION_VECTOR.relaySalt,
  });
  const secondApp = await createE2eeSessionCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: SESSION_VECTOR.key,
    sendDir: "a",
    appSalt: "MDEyMzQ1Njc4OWFiY2RlZg",
    relaySalt: SESSION_VECTOR.relaySalt,
  });

  const firstFrame = await firstApp.encrypt({ type: "ask", text: "same seq" });
  const secondFrame = await secondApp.encrypt({ type: "ask", text: "same seq" });

  assert.equal(firstFrame.seq, 1);
  assert.equal(secondFrame.seq, 1);
  assert.notEqual(firstFrame.ct, secondFrame.ct);
  assert.deepEqual(await firstRelay.decrypt(firstFrame), { type: "ask", text: "same seq" });
});

test("E2EE session handshake rejects encrypted frames until e2ee-init is exchanged", async () => {
  const relay = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    role: "relay",
    localSalt: SESSION_VECTOR.relaySalt,
  });

  await assert.rejects(() => relay.decrypt({
    v: 2,
    dir: "a",
    seq: 1,
    ct: VECTOR.ct,
  }), /E2EE session is not initialized/);
});

test("E2EE session handshake resets replay guard across new sessions", async () => {
  const app = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    role: "app",
    localSalt: SESSION_VECTOR.appSalt,
  });
  const relay = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    role: "relay",
    localSalt: SESSION_VECTOR.relaySalt,
  });
  await app.acceptRemoteInit(relay.getLocalInit());
  await relay.acceptRemoteInit(app.getLocalInit());
  assert.deepEqual(await relay.decrypt(await app.encrypt({ type: "ask", text: "first session" })), {
    type: "ask",
    text: "first session",
  });

  const nextApp = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    role: "app",
    localSalt: "MDEyMzQ1Njc4OWFiY2RlZg",
  });
  const nextRelay = new E2eeSessionHandshake({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    role: "relay",
    localSalt: "ZGVmY2JhOTg3NjU0MzIxMA",
  });
  await nextApp.acceptRemoteInit(nextRelay.getLocalInit());
  await nextRelay.acceptRemoteInit(nextApp.getLocalInit());
  const frame = await nextApp.encrypt({ type: "ask", text: "new session seq one" });

  assert.equal(frame.seq, 1);
  assert.deepEqual(await nextRelay.decrypt(frame), { type: "ask", text: "new session seq one" });
});

test("E2EE codecs round trip app to relay and relay to app with managed seq", async () => {
  const app = await createE2eeCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    sendDir: "a",
  });
  const relay = await createE2eeCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    sendDir: "r",
  });

  const appFrame = await app.encrypt({ type: "ask", text: "status?" });
  assert.equal(appFrame.dir, "a");
  assert.equal(appFrame.seq, 1);
  assert.deepEqual(await relay.decrypt(appFrame), { type: "ask", text: "status?" });
  assert.equal(relay.getLastReceivedSeq("a"), 1);

  const relayFrame = await relay.encrypt({ type: "reply", text: "ready" });
  assert.equal(relayFrame.dir, "r");
  assert.equal(relayFrame.seq, 1);
  assert.deepEqual(await app.decrypt(relayFrame), { type: "reply", text: "ready" });
  assert.equal(app.getLastReceivedSeq("r"), 1);
  assert.equal(app.getSendSeq(), 1);
  assert.equal(relay.getSendSeq(), 1);
});

test("E2EE replay rejects non-increasing seq per direction", async () => {
  const app = await createE2eeCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    sendDir: "a",
  });
  const relay = await createE2eeCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    sendDir: "r",
  });

  const frame = await app.encrypt({ type: "ask", text: "once" });
  assert.deepEqual(await relay.decrypt(frame), { type: "ask", text: "once" });
  await assert.rejects(() => relay.decrypt(frame), E2eeReplayError);

  const relayOutOfOrder = await createE2eeCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    sendDir: "r",
  });
  const seq1Frame = await encryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    dir: "a",
    seq: 1,
    plaintext: { type: "ask", text: "older" },
  });
  const seq2Frame = await encryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    dir: "a",
    seq: 2,
    plaintext: { type: "ask", text: "newer" },
  });

  assert.deepEqual(await relayOutOfOrder.decrypt(seq2Frame), { type: "ask", text: "newer" });
  await assert.rejects(() => relayOutOfOrder.decrypt(seq1Frame), E2eeReplayError);
});

test("E2EE rejects AAD and ciphertext tampering", async () => {
  const frame = await encryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    dir: "a",
    seq: 1,
    plaintext: { type: "ask", text: "tamper-check" },
  });

  await assert.rejects(() => decryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: "other-pair-id",
    e2eKey: VECTOR.key,
    frame,
  }), E2eeDecryptError);

  await assert.rejects(() => decryptE2eeFrame({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: VECTOR.key,
    frame: tamperCiphertext(frame),
  }), E2eeDecryptError);
});

test("E2EE validation rejects malformed inputs without sensitive material in errors", async () => {
  const badFrame = {
    v: 2,
    dir: "a",
    seq: 1,
    ct: VECTOR.ct,
  };

  assert.throws(() => parseE2eeFrame({ ...badFrame, v: 1 }));
  assert.throws(() => parseE2eeFrame({ ...badFrame, dir: "x" }));
  assert.throws(() => parseE2eeFrame({ ...badFrame, seq: -1 }), (error) => {
    assert.equal(error instanceof Error, true);
    assert.equal((error as Error).message.includes(VECTOR.key), false);
    assert.equal((error as Error).message.includes(VECTOR.ct), false);
    return true;
  });
  await assert.rejects(() => createE2eeCodec({
    crypto: NODE_CRYPTO,
    pairId: VECTOR.pairId,
    e2eKey: "short",
    sendDir: "a",
  }));
});

function tamperCiphertext(frame: E2eeFrame): E2eeFrame {
  const bytes = Buffer.from(frame.ct, "base64");
  bytes[0] ^= 0x01;
  return {
    ...frame,
    ct: bytes.toString("base64"),
  };
}
