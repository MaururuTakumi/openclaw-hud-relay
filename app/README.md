# OpenClaw Voice HUD

Even Hub G2 app for talking to the local OpenClaw relay from real glasses. The
phone-side app records microphone PCM, sends a WAV to the Mac relay, then shows
the transcript and OpenClaw reply on the HUD. Optional TTS audio is played in the
phone WebView when the relay returns it.

## Runtime Config

The app never receives the OpenClaw token or Gemini key. It only needs the relay
URL and the relay shared secret.

Create `app/public/evenapp.config.json`:

```json
{
  "relayUrl": "http://<LAN-IP>:8788",
  "sharedSecret": "<same value as RELAY_SHARED_SECRET>",
  "sessionKey": "evenapp:glasses:main",
  "fixedPrompt": "こんばんは。Even G2 からの接続テストです。短く返答してください。",
  "ttsEnabled": true
}
```

For real-device testing, `relayUrl` must use the Mac LAN IP, not `127.0.0.1`.
The app runs on the phone, so `127.0.0.1` would point at the phone instead of the
Mac relay. The same LAN-IP rule applies to the QR URL below.

Simulator-only local testing can use `http://127.0.0.1:8788`, but do not leave
that value in `evenapp.config.json` for real glasses.

## Startup

Start the Mac relay from the repository root:

```bash
npm install
npm run build
npm start
```

The relay listens on `0.0.0.0:8788` by default and reads `RELAY_SHARED_SECRET`
from the root `.env`. If the secret is missing, relay startup creates one in
`.env`; copy that exact value into `app/public/evenapp.config.json`.

Start the app dev server from `app/`:

```bash
cd app
npm install
npm run dev
```

Vite serves the app on port `5173` with LAN access enabled.

For real glasses, generate the QR from `app/` after the relay and dev server are
running:

```bash
npx evenhub qr --url http://<LAN-IP>:5173
```

Use the Mac LAN IP for both `http://<LAN-IP>:5173` and
`http://<LAN-IP>:8788`.

## Voice Flow

On startup, the app waits for the Even bridge, creates the HUD containers, loads
runtime config, then shows:

```text
Tap: record/pause.
Double-tap: send.
```

Tap once to start recording. The app stops any active TTS playback, clears the
pending audio buffer, starts `audioControl(true)`, and shows `REC` /
`Listening...`. Incoming 16 kHz mono PCM is buffered in memory.

Tap again to pause the current segment. The app calls `audioControl(false)` and
keeps the buffered PCM. The paused HUD shows:

```text
⏸ tap=続けて録音 / double-tap=送信
```

Tap while paused to resume recording and append a new segment to the same
buffer. You can repeat record/pause as many times as needed.

Double-tap sends the accumulated audio. If recording is active, double-tap first
turns the microphone off, then concatenates all buffered PCM, wraps it as WAV,
posts it to `/ask-audio`, and shows `Thinking...`. Empty double-tap sends are
guarded with `入力がありません`, and in-flight sends are ignored to prevent
duplicate requests.

The relay returns `transcript`, `replyText`, and optionally TTS audio. The HUD
keeps recent turns in a chat-style log: `> transcript` for what was heard and
`< reply` for the OpenClaw response.

Double-tap no longer exits the page container in prototype mode. Personal-use
testing delegates exit to the native Even app controls. If this app is prepared
for store/public submission later, the root double-tap exit requirement must be
revisited. `SYSTEM_EXIT`, `ABNORMAL_EXIT`, and page teardown still call
`audioControl(false)` so the microphone is stopped cleanly.

Long replies are split into pages. Scroll up/down moves between pages and the
HUD shows a page indicator when more than one page exists.

## Entry Points

| File | Purpose |
|---|---|
| `src/main.ts` | Bridge startup, tap/double-tap/scroll handling, multisegment recording lifecycle, relay audio POST, HUD updates. |
| `src/audio.ts` | PCM concatenation, WAV wrapping, legacy Energy VAD helper tests. |
| `src/recording-session.ts` | Small stateful buffer for preserving PCM across record/pause/resume segments. |
| `src/tts-client.ts` | Relay URL helpers and phone WebView TTS playback. |
| `public/evenapp.config.example.json` | Runtime config shape without secrets. |
| `public/assets/icon.svg` | Combined greyscale app icon for browser/build output. |
| `public/assets/icon-foreground.svg` | Greyscale foreground icon asset for Even Hub listing. |
| `public/assets/icon-background.svg` | Greyscale background icon asset for Even Hub listing. |
| `app.json` | Public-safe Even Hub manifest with the placeholder hub whitelist. |
| `app.local.json` | Optional gitignored local manifest. When present, dev/build version injection and `npm run pack` use it first. |

## Package

Build and pack locally from `app/`:

```bash
npm run build
npm run pack
```

This creates `out.ehpk` locally. If `app.local.json` exists, `npm run pack` uses
it to preserve local sideload/prototype behavior. To force the public manifest,
run `EVENAPP_MANIFEST=app.json npm run pack`. Do not submit or upload the package
until the human review step approves that action.
