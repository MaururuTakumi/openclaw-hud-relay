# Sprint 2 Evidence

## S2a (relay /ask-audio + whisper) — claude independent verify
- 16kHz mono WAV (say+afconvert) of "明日の予定を3つ教えてください" → POST /ask-audio
  → {"transcript":"明日の予定を3つ教えてください", replyText: <real openclaw calendar>, latencyMs:27517}
- no-secret → 401.

## S2b (app recording/VAD) — claude sim smoke (automation API)
- 01-listening.png: single-tap → audioControl(true) → mic streams 16kHz PCM (audioEvents) → HUD "Listening…"
- auto-stop (30s timer/VAD) → audioControl(false) → "Thinking…" → WAV → POST /ask-audio
- 02-...png: silence → empty transcript → 502 handled gracefully (no crash). isSending guard verified.
- Real spoken transcript E2E deferred to hardware (proven in S2a at relay level).

## Lesson (sim stability)
Do NOT restart the dev server or hot-edit files while the simulator is connected — it puts the
Tauri bridge into a reload loop ("Couldn't find callback id ... app reloaded while Rust running async"),
breaking onEvenHubEvent dispatch. Start relay+dev, THEN launch sim once; keep stable during a test.
