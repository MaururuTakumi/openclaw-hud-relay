# OpenClaw HUD

OpenClaw HUD is a BYO-AI glasses HUD for Even Realities G2. The phone-side Even
Hub app records speech, shows the transcript and assistant reply on the glasses,
and can play optional audio in the phone WebView. Your OpenClaw relay runs on
your own machine; the public hub is only an opaque rendezvous transport for
end-to-end encrypted app-to-relay frames.

## Quickstart

Paste this prompt into the AI agent running on the machine that should host your
relay:

```text
I want to connect my Even Realities G2 smart glasses to you. The app "OpenClaw HUD" on my glasses talks to a small relay that runs on this machine. Everything stays local except one end-to-end-encrypted tunnel to a rendezvous hub that cannot read our messages. Please set it up for me, end to end, asking me only when a real choice is needed.
```

Manual setup:

```bash
git clone https://github.com/MaururuTakumi/openclaw-hud-relay
cd openclaw-hud-relay
HUB_URL=wss://hub.example.com/hub ./setup.sh
```

`setup.sh` installs dependencies, builds the relay, creates local secrets in
`.env`, starts the relay on macOS with launchd, checks the hub connection, and
prints a pairing string for the glasses app. Replace the placeholder `HUB_URL`
with the WebSocket URL for your deployed hub.

For local prototype packaging, keep a gitignored `app/app.local.json`. If it
exists, `npm --prefix app run pack` uses it before the public `app/app.json`.
Force the public manifest with:

```bash
EVENAPP_MANIFEST=app.json npm --prefix app run pack
```

## Architecture

```text
[Even G2 glasses]
        |
        | BLE display, gestures, microphone
        v
[Phone: Even Hub app]
        |
        | E2EE WebSocket frames
        v
[Public hub: opaque rendezvous only]
        |
        | E2EE WebSocket frames
        v
[User machine: OpenClaw relay]
        |
        | local CLI / local HTTP only
        v
[OpenClaw]
```

The hub pairs the app and relay by pair id, forwards encrypted frames unchanged,
and cannot read transcripts, prompts, replies, secrets, or audio contents.

## Requirements

- Even Realities G2 with Even Hub app support.
- Node.js 20 or newer.
- npm.
- macOS for the default launchd persistence flow in `setup.sh`.
- A reachable hub URL, for example a Deno Deploy WebSocket endpoint.
- Local OpenClaw configured on the relay machine.
- Optional local speech tools used by the relay, such as Whisper and macOS
  `say`, depending on the selected mode.

## Development

```bash
npm install
npm test
npm --prefix app install
npm --prefix app run build
npm --prefix app run test
```

Run the Node hub locally with `npm run dev:hub`. The Deno Deploy entrypoint is
`hub/main.ts`; check it with:

```bash
deno check hub/main.ts
```

## License

MIT placeholder. Replace this section with the final license file before public
release.
