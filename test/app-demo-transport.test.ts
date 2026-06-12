import assert from "node:assert/strict";
import test from "node:test";
import { createDemoApiTransport, demoTurnInputs } from "../app/src/demo-transport.js";

test("demo transport rotates fixed transcripts by completed demo turns", async () => {
  const transport = createDemoApiTransport();
  const signal = new AbortController().signal;
  const inputs = demoTurnInputs();

  const first = await transport.transcribePcm(new Uint8Array(), signal);
  assert.equal(first, inputs[0]);
  assert.equal(await transport.transcribePcm(new Uint8Array([9, 0]), signal), inputs[0]);
  await transport.askOpenClaw(first, signal);

  const second = await transport.transcribePcm(new Uint8Array([1, 0]), signal);
  assert.equal(second, inputs[1]);
  await transport.askOpenClaw(second, signal);

  const third = await transport.transcribePcm(new Uint8Array([2, 0]), signal);
  assert.equal(third, inputs[2]);
  await transport.askOpenClaw(third, signal);

  assert.equal(await transport.transcribePcm(new Uint8Array([3, 0]), signal), inputs[0]);
});

test("demo transport returns deterministic local replies", async () => {
  const transport = createDemoApiTransport();
  const signal = new AbortController().signal;
  const transcript = await transport.transcribePcm(new Uint8Array([1, 0]), signal);

  const first = await transport.askOpenClaw(transcript, signal);
  const second = await transport.askOpenClaw(transcript, signal);

  assert.deepEqual(first, second);
  assert.equal(first.demo, true);
  assert.equal(typeof first.replyText, "string");
  assert.match(first.replyText as string, /demo mode/i);
  assert.equal(sentenceCount(first.replyText as string) >= 2, true);
  assert.equal(sentenceCount(first.replyText as string) <= 3, true);
});

function sentenceCount(text: string): number {
  return text.split(/[.!?。！？]+/).map((part) => part.trim()).filter(Boolean).length;
}
