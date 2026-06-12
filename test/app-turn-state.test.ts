import assert from "node:assert/strict";
import test from "node:test";
import { formatTurnLines, type ChatTurn } from "../app/src/terminal-layout.js";
import {
  addSegmentTranscript,
  clearDraft,
  createEmptyDraft,
  hasDraftText,
  markDraftSegmentPending,
  markTurnAskFailed,
  markTurnReply,
  promoteDraftToTurn,
  rejectDraftSegment,
  replaceDraftText,
  resolveDraftSegment,
  shouldStartDraftTranscription,
} from "../app/src/turn-state.js";

test("draft state appends segment transcripts and tracks pending background work", () => {
  let draft = createEmptyDraft();

  draft = addSegmentTranscript(draft, " 最初の発話 ");
  draft = markDraftSegmentPending(draft);
  draft = resolveDraftSegment(draft, "次の発話");

  assert.equal(draft.text, "最初の発話 次の発話");
  assert.equal(draft.pendingSegments, 0);
  assert.equal(hasDraftText(draft), true);
  assert.equal(shouldStartDraftTranscription({
    draft,
    hasBufferedAudio: true,
    liveTranscriptionActive: true,
    liveFallbackActive: false,
  }), false);
  assert.equal(shouldStartDraftTranscription({
    draft,
    hasBufferedAudio: true,
    liveTranscriptionActive: false,
    liveFallbackActive: false,
  }), true);
  assert.equal(shouldStartDraftTranscription({
    draft: createEmptyDraft(),
    hasBufferedAudio: true,
    liveTranscriptionActive: true,
    liveFallbackActive: false,
  }), true);
  assert.equal(shouldStartDraftTranscription({
    draft,
    hasBufferedAudio: false,
    liveTranscriptionActive: false,
    liveFallbackActive: false,
  }), false);
});

test("draft high-accuracy transcript can replace live partial text", () => {
  let draft = replaceDraftText(createEmptyDraft(), "きょうの会議");

  draft = markDraftSegmentPending(draft);
  draft = resolveDraftSegment(draft, "今日の会議", "replace");

  assert.deepEqual(draft, {
    text: "今日の会議",
    pendingSegments: 0,
  });
});

test("rejected draft segment keeps existing text and clears pending count", () => {
  const draft = rejectDraftSegment(markDraftSegmentPending(replaceDraftText(createEmptyDraft(), "仮の下書き")));

  assert.deepEqual(draft, {
    text: "仮の下書き",
    pendingSegments: 0,
  });
});

test("promoteDraftToTurn creates a user turn and clears the draft", () => {
  const promoted = promoteDraftToTurn(
    [{ transcript: "前の質問", replyText: "前の返答" }],
    replaceDraftText(createEmptyDraft(), "送信する下書き"),
  );

  assert.deepEqual(promoted.turns, [
    { transcript: "前の質問", replyText: "前の返答" },
    { transcript: "送信する下書き" },
  ]);
  assert.equal(promoted.turnIndex, 1);
  assert.deepEqual(promoted.draft, clearDraft());
});

test("promoteDraftToTurn does not create an empty turn", () => {
  const promoted = promoteDraftToTurn([], replaceDraftText(createEmptyDraft(), "   "));

  assert.deepEqual(promoted.turns, []);
  assert.equal(promoted.turnIndex, null);
  assert.deepEqual(promoted.draft, clearDraft());
});

test("markTurnAskFailed keeps transcript and formats an error row", () => {
  const turns: ChatTurn[] = [{ transcript: "最初の指示" }];
  const failed = markTurnAskFailed(turns, 0, "openclawの応答に時間がかかりすぎました。");

  assert.deepEqual(failed, [{
    transcript: "最初の指示",
    errorText: "エラー: openclawの応答に時間がかかりすぎました。",
  }]);
  assert.deepEqual(formatTurnLines(failed[0]), [
    "> 最初の指示",
    "? エラー: openclawの応答に時間がかかりすぎました。",
  ]);
});

test("failed ask turn can be followed by a successful second turn", () => {
  const failed = markTurnAskFailed([{ transcript: "一回目" }], 0, "502");
  const withSecondTurn = [...failed, { transcript: "二回目" }];
  const recovered = markTurnReply(withSecondTurn, 1, "成功しました");

  assert.deepEqual(recovered, [
    { transcript: "一回目", errorText: "エラー: 502" },
    { transcript: "二回目", replyText: "成功しました", errorText: undefined },
  ]);
});
