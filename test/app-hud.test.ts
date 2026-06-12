import assert from "node:assert/strict";
import test from "node:test";
import {
  RULE_CHAR,
  buildFooter,
  buildHudLog,
  buildScreen,
  buildTitle,
  formatTurnLines,
  initialTerminalLogState,
  pageWithIndicator,
  reduceTerminalLog,
  sanitizeHudText,
  splitHudPages,
  splitLogLinesIntoPages,
  shouldSendScreen,
} from "../app/src/terminal-layout.js";

test("buildHudLog formats transcript and reply as terminal-style chat turns", () => {
  const log = buildHudLog({
    turns: [
      {
        transcript: "今日の予定を教えて",
        replyText: "午前は集中時間です。",
      },
    ],
  });

  assert.match(log, /^> 今日の予定を教えて\n\/ 午前は集中時間です。/);
});

test("buildTitle adds version and page position only for multipage logs", () => {
  assert.equal(buildTitle("0.2.0"), "OpenClaw v0.2.0");
  assert.equal(buildTitle("v0.2.0", { pageIndex: 1, totalPages: 3 }), "OpenClaw v0.2.0 (2/3)");
  assert.equal(buildTitle("0.2.0", { pageIndex: 0, totalPages: 1 }), "OpenClaw v0.2.0");
});

test("buildFooter uses the switchable rule character and new-content marker", () => {
  const footer = buildFooter("/ Waiting input", "[Tap=録音 / 2タップ=送信]", true, 4);

  assert.equal(footer, `${RULE_CHAR.repeat(4)}\n/ Waiting input  v NEW  [Tap=録音 / 2タップ=送信]`);
});

test("buildFooter can show a demo badge without changing status state", () => {
  const footer = buildFooter("/ Waiting input", "[Tap=録音]", false, 4, "DEMO");

  assert.equal(footer, `${RULE_CHAR.repeat(4)}\n/ Waiting input  DEMO  [Tap=録音]`);
});

test("buildScreen composes title, log page, rule, and footer status line", () => {
  const screen = buildScreen(
    buildTitle("0.2.0", { pageIndex: 0, totalPages: 2 }),
    "> hello",
    buildFooter("/ Waiting input", "[Tap=録音]", false, 4),
  );

  assert.equal(screen, `OpenClaw v0.2.0 (1/2)\n> hello\n${RULE_CHAR.repeat(4)}\n/ Waiting input  [Tap=録音]`);
});

test("status-only screen rebuilds keep the current detached page content", () => {
  const state = {
    pages: ["older page", "newer page"],
    pageIndex: 0,
    followTail: false,
    hasNewContent: true,
  };

  const first = buildScreen(
    buildTitle("0.2.0", { pageIndex: state.pageIndex, totalPages: state.pages.length }),
    state.pages[state.pageIndex],
    buildFooter("/ [REC 0s] |", "[Tap=停止]", state.hasNewContent, 4),
  );
  const second = buildScreen(
    buildTitle("0.2.0", { pageIndex: state.pageIndex, totalPages: state.pages.length }),
    state.pages[state.pageIndex],
    buildFooter("/ [REC 1s] /", "[Tap=停止]", state.hasNewContent, 4),
  );

  assert.match(first, /older page/);
  assert.match(second, /older page/);
  assert.equal(second.includes("newer page"), false);
  assert.match(second, /v NEW/);
});

test("buildScreen never exceeds ten lines for every splitHudPages page", () => {
  const content = buildHudLog({
    turns: Array.from({ length: 5 }, (_, index) => ({
      transcript: `question-${index} ${"あ".repeat(70)}`,
      replyText: `reply-${index} ${"い".repeat(70)}`,
    })),
    pendingInput: `pending ${"う".repeat(80)}`,
  });
  const pages = splitHudPages(content);

  assert.equal(pages.length > 1, true);
  for (const [index, page] of pages.entries()) {
    const screen = buildScreen(
      buildTitle("0.2.0", { pageIndex: index, totalPages: pages.length }),
      page,
      buildFooter("/ [REC 999s] |", "[Tap=停止 / 2タップ=送信]", true),
    );

    assert.equal(page.split("\n").length <= 7, true);
    assert.equal(screen.split("\n").length <= 10, true);
    assert.equal(Array.from(screen).length <= 2_000, true);
  }
});

test("buildHudLog default keeps the 24 most recent turns", () => {
  const log = buildHudLog({
    turns: Array.from({ length: 30 }, (_, index) => ({
      transcript: `turn-${index}`,
      replyText: `reply-${index}`,
    })),
  });
  const pages = splitHudPages(log);

  assert.equal(log.includes("turn-5"), false);
  assert.equal(log.includes("turn-6"), true);
  assert.equal(log.includes("turn-29"), true);
  assert.equal(pages.every((page) => page.split("\n").length <= 7), true);
});

test("buildHudLog default caps content at 6000 chars while split pages stay within 7 lines", () => {
  const log = buildHudLog({
    turns: [{ transcript: "x".repeat(7_000) }],
    lineCharLimit: 7_002,
  });
  const pages = splitHudPages(log);

  assert.equal(Array.from(log).length, 6_000);
  assert.equal(Array.from(log).every((char) => char === "x"), true);
  assert.equal(pages.length > 1, true);
  assert.equal(pages.every((page) => page.split("\n").length <= 7), true);
});

test("buildHudLog can show a transcribed user turn before reply arrives", () => {
  const log = buildHudLog({
    turns: [{ transcript: "今の入力をすぐ表示して" }],
  });

  assert.match(log, /^> 今の入力をすぐ表示して/);
  assert.equal(log.includes("/ (no reply)"), false);
});

test("buildHudLog appends pending live input without losing previous turns", () => {
  const log = buildHudLog({
    turns: [{
      transcript: "今日の予定を教えて",
      replyText: "13時から打ち合わせです。",
    }],
    pendingInput: "次は明日の準備を",
  });

  assert.match(log, /> 今日の予定を教えて/);
  assert.match(log, /\/ 13時から打ち合わせです。/);
  assert.match(log, /> 次は明日の準備を$/);
});

test("formatTurnLines indents continuations and formats error rows", () => {
  assert.deepEqual(formatTurnLines({
    transcript: "123456789",
    replyText: "hello\nworld",
    errorText: "bad",
  }, 6), [
    "> 1234",
    "  5678",
    "  9",
    "/ hell",
    "  o",
    "  worl",
    "  d",
    "? bad",
  ]);
});

test("sanitizeHudText strips emoji and invisible variation characters", () => {
  assert.equal(sanitizeHudText("OK ✅\uFE0F\nnext\u200Dline  \n"), "OK\nnextline");
  assert.equal(sanitizeHudText("⏸ tap=続けて録音"), "tap=続けて録音");
});

test("splitLogLinesIntoPages paginates exact seven-line boundaries", () => {
  const lines = Array.from({ length: 14 }, (_, index) => `line-${index}`);
  const pages = splitLogLinesIntoPages(lines);

  assert.deepEqual(pages, [
    lines.slice(0, 7).join("\n"),
    lines.slice(7, 14).join("\n"),
  ]);
});

test("splitHudPages handles empty and long unbroken text with line-based pages", () => {
  assert.deepEqual(splitHudPages(""), [""]);

  const pages = splitHudPages("あ".repeat(1_000));
  assert.equal(pages.length, 4);
  assert.equal(pages[0].split("\n").length, 7);
  assert.equal(pages[1].split("\n").length, 7);
  assert.equal(pages[2].split("\n").length, 7);
  assert.equal(pages[3].split("\n").length, 3);
});

test("splitHudPages preserves wrapped turns across multiple turn boundaries", () => {
  const log = buildHudLog({
    turns: [
      { transcript: "turn0 " + "あ".repeat(80), replyText: "reply0 " + "い".repeat(80) },
      { transcript: "turn1 " + "う".repeat(80), replyText: "reply1 " + "え".repeat(80) },
    ],
  });
  const pages = splitHudPages(log);

  assert.equal(pages.length, 2);
  assert.equal(pages.every((page) => page.split("\n").length <= 7), true);
  assert.match(pages.join("\n"), /^> turn0/);
  assert.match(pages.join("\n"), /\/ reply1/);
});

test("splitHudPages preserves wrapped continuation indentation", () => {
  const lines = formatTurnLines({ transcript: "123456789" }, 6);
  const pages = splitHudPages(lines.join("\n"), 7, 6);

  assert.deepEqual(pages[0].split("\n"), lines);
});

test("buildTitle is the only multipage page indicator", () => {
  const page = pageWithIndicator("hello \n", 1, 3);
  const screen = buildScreen(
    buildTitle("0.2.0", { pageIndex: 1, totalPages: 3 }),
    page,
    buildFooter("/ Waiting input", "[Tap=録音]", false, 4),
  );

  assert.equal(page, "hello");
  assert.match(screen.split("\n")[0], /\(2\/3\)$/);
  assert.equal(screen.includes("^v"), false);
});

test("shouldSendScreen suppresses identical screen redraws", () => {
  assert.equal(shouldSendScreen("same", "same"), false);
  assert.equal(shouldSendScreen("old", "new"), true);
  assert.equal(shouldSendScreen(undefined, "first"), true);
});

test("detached browsing suppresses recording ticker screen sends and keeps log lines unchanged", () => {
  const state = {
    pages: [
      Array.from({ length: 7 }, (_, index) => `old-log-${index}`).join("\n"),
      Array.from({ length: 7 }, (_, index) => `tail-log-${index}`).join("\n"),
    ],
    pageIndex: 0,
    followTail: false,
    hasNewContent: false,
  };
  const title = buildTitle("0.2.0", { pageIndex: state.pageIndex, totalPages: state.pages.length });
  const lastSent = buildScreen(
    title,
    state.pages[state.pageIndex],
    buildFooter("/ Waiting input", "[Tap=録音 / 2タップ=送信]", state.hasNewContent, 4),
  );

  for (const [second, spinner] of [[0, "|"], [1, "/"], [2, "-"], [3, "\\"]] as const) {
    const nextScreen = buildScreen(
      title,
      state.pages[state.pageIndex],
      buildFooter(`/ [REC ${second}s] ${spinner}`, "[Tap=停止 / 2タップ=送信]", state.hasNewContent, 4),
    );

    assert.equal(logSection(nextScreen), state.pages[state.pageIndex]);
    assert.equal(shouldSendScreen(lastSent, nextScreen, {
      followTail: state.followTail,
      updateKind: "status",
    }), false);
  }
});

test("detached browsing still allows non-status updates to send with the visible log page preserved", () => {
  const state = {
    pages: ["old visible", "tail"],
    pageIndex: 0,
    followTail: false,
    hasNewContent: true,
  };
  const lastSent = buildScreen(
    buildTitle("0.2.0", { pageIndex: state.pageIndex, totalPages: state.pages.length }),
    state.pages[state.pageIndex],
    buildFooter("/ Waiting input", "[Tap=録音]", false, 4),
  );
  const nextScreen = buildScreen(
    buildTitle("0.2.0", { pageIndex: state.pageIndex, totalPages: state.pages.length }),
    state.pages[state.pageIndex],
    buildFooter("/ Waiting input", "[Tap=録音]", state.hasNewContent, 4),
  );

  assert.equal(logSection(nextScreen), "old visible");
  assert.equal(shouldSendScreen(lastSent, nextScreen, {
    followTail: state.followTail,
    updateKind: "content",
  }), true);
});

test("buildHudLog retains recent turns within character limits", () => {
  const log = buildHudLog({
    turns: Array.from({ length: 5 }, (_, index) => ({
      transcript: `question-${index}`,
      replyText: "reply ".repeat(20),
    })),
    maxTurns: 3,
    maxChars: 260,
  });

  assert.equal(log.includes("question-0"), false);
  assert.equal(log.includes("question-4"), true);
  assert.equal(Array.from(log).length <= 260, true);
});

test("followTail reducer initializes at tail", () => {
  const state = initialTerminalLogState(["one", "two", "three"]);

  assert.deepEqual(state, {
    pages: ["one", "two", "three"],
    pageIndex: 2,
    followTail: true,
    hasNewContent: false,
  });
});

test("followTail reducer scrolls up once and disables tail following", () => {
  const state = reduceTerminalLog(initialTerminalLogState(["one", "two"]), { type: "SCROLL_TOP" });

  assert.equal(state.pageIndex, 0);
  assert.equal(state.followTail, false);
});

test("followTail reducer leaves first page unchanged on scroll up", () => {
  const atFirst = reduceTerminalLog(initialTerminalLogState(["one", "two"]), { type: "SCROLL_TOP" });
  const unchanged = reduceTerminalLog(atFirst, { type: "SCROLL_TOP" });

  assert.equal(unchanged, atFirst);
});

test("followTail reducer leaves tail page unchanged on scroll down", () => {
  const atTail = initialTerminalLogState(["one", "two"]);
  const unchanged = reduceTerminalLog(atTail, { type: "SCROLL_BOTTOM" });

  assert.equal(unchanged, atTail);
});

test("followTail reducer scrolls down and restores tail following at the last page", () => {
  const atFirst = reduceTerminalLog(initialTerminalLogState(["one", "two", "three"]), { type: "SCROLL_TOP" });
  const middle = reduceTerminalLog(atFirst, { type: "SCROLL_BOTTOM" });
  const tail = reduceTerminalLog(middle, { type: "SCROLL_BOTTOM" });

  assert.equal(middle.pageIndex, 2);
  assert.equal(middle.followTail, true);
  assert.equal(tail.pageIndex, 2);
  assert.equal(tail.followTail, true);
  assert.equal(tail.hasNewContent, false);
});

test("followTail reducer scrolls down without restoring tail before the last page", () => {
  const detached = {
    pages: ["one", "two", "three"],
    pageIndex: 0,
    followTail: false,
    hasNewContent: true,
  };
  const middle = reduceTerminalLog(detached, { type: "SCROLL_BOTTOM" });

  assert.equal(middle.pageIndex, 1);
  assert.equal(middle.followTail, false);
  assert.equal(middle.hasNewContent, true);
});

test("followTail reducer clears new-content marker when scrolling back to tail", () => {
  const detached = {
    pages: ["one", "two"],
    pageIndex: 0,
    followTail: false,
    hasNewContent: true,
  };
  const tail = reduceTerminalLog(detached, { type: "SCROLL_BOTTOM" });

  assert.equal(tail.pageIndex, 1);
  assert.equal(tail.followTail, true);
  assert.equal(tail.hasNewContent, false);
});

test("followTail reducer jumps to new tail when following", () => {
  const state = reduceTerminalLog(initialTerminalLogState(["one"]), {
    type: "CONTENT_UPDATE",
    pages: ["one", "two", "three"],
  });

  assert.equal(state.pageIndex, 2);
  assert.equal(state.followTail, true);
  assert.equal(state.hasNewContent, false);
});

test("followTail reducer preserves viewed page and marks new content when detached", () => {
  const detached = reduceTerminalLog(initialTerminalLogState(["one", "two", "three"]), { type: "SCROLL_TOP" });
  const updated = reduceTerminalLog(detached, {
    type: "CONTENT_UPDATE",
    pages: ["one", "two", "three", "four"],
  });

  assert.equal(updated.pageIndex, 1);
  assert.equal(updated.followTail, false);
  assert.equal(updated.hasNewContent, true);
});

test("detached content updates keep the viewed log page while marking new content", () => {
  const originalPages = splitHudPages(buildHudLog({
    turns: [
      { transcript: "one " + "あ".repeat(80), replyText: "two " + "い".repeat(80) },
      { transcript: "three " + "う".repeat(40) },
    ],
  }));
  const detached = {
    pages: originalPages,
    pageIndex: 0,
    followTail: false,
    hasNewContent: false,
  };
  const nextPages = splitHudPages(buildHudLog({
    turns: [
      { transcript: "one " + "あ".repeat(80), replyText: "two " + "い".repeat(80) },
      { transcript: "three " + "う".repeat(40) },
    ],
    pendingInput: "new " + "え".repeat(80),
  }));
  const updated = reduceTerminalLog(detached, {
    type: "CONTENT_UPDATE",
    pages: nextPages,
  });

  assert.equal(updated.pageIndex, 0);
  assert.equal(updated.pages[updated.pageIndex], originalPages[0]);
  assert.equal(updated.hasNewContent, true);
});

test("detached content updates preserve the visible page even if new pages shift", () => {
  const detached = {
    pages: ["old visible", "old tail"],
    pageIndex: 0,
    followTail: false,
    hasNewContent: false,
  };
  const updated = reduceTerminalLog(detached, {
    type: "CONTENT_UPDATE",
    pages: ["changed visible", "changed tail", "new tail"],
  });

  assert.equal(updated.pageIndex, 0);
  assert.equal(updated.pages[0], "old visible");
  assert.equal(updated.pages[1], "changed tail");
  assert.equal(updated.hasNewContent, true);
});

test("followTail reducer clamps detached page when content shrinks", () => {
  const detached = {
    pages: ["one", "two", "three"],
    pageIndex: 2,
    followTail: false,
    hasNewContent: false,
  };
  const updated = reduceTerminalLog(detached, { type: "CONTENT_UPDATE", pages: ["one"] });

  assert.equal(updated.pageIndex, 0);
  assert.equal(updated.followTail, false);
  assert.equal(updated.hasNewContent, true);
});

function logSection(screen: string): string {
  const lines = screen.split("\n");
  return lines.slice(1, -2).join("\n");
}
