export interface SetupPromptParams {
  repoUrl: string
  hubUrl: string
}

export type SetupPromptLanguage = 'en' | 'ja'

export function buildSetupPrompt(lang: SetupPromptLanguage, params: SetupPromptParams): string {
  return (lang === 'ja' ? JA_TEMPLATE : EN_TEMPLATE)
    .replaceAll('{{REPO_URL}}', params.repoUrl)
    .replaceAll('{{HUB_URL}}', params.hubUrl)
    .trim()
}

const EN_TEMPLATE = `
I want to connect my Even Realities G2 smart glasses to you. The app "OpenClaw HUD" on my glasses talks to a small relay that runs on this machine. Everything stays local except one end-to-end-encrypted tunnel to a rendezvous hub that cannot read our messages. Please set it up for me, end to end, asking me only when a real choice is needed.

1. Get the code:
   git clone {{REPO_URL}} openclaw-hud-relay && cd openclaw-hud-relay
   (If the folder already exists, cd into it and run "git pull" instead.)
2. Skim setup.sh so you know what it does, then run:
   HUB_URL={{HUB_URL}} ./setup.sh
   It is idempotent (safe to re-run). It checks Node.js >= 20, installs dependencies, builds, creates a local .env (all secrets stay on this machine), connects the relay to the hub, sets up auto-start, runs a self-test, and prints a PAIRING STRING.
3. Backend: if the openclaw CLI is installed, the relay uses it automatically. Otherwise configure an OpenAI-compatible endpoint in .env (for Hermes: BACKEND=openai-compatible and OPENAI_BASE_URL=http://127.0.0.1:8642/v1; add OPENAI_API_KEY if your endpoint requires it).
4. If anything fails, fix the cause and re-run ./setup.sh until the self-test passes.
5. When it succeeds, show me the PAIRING STRING prominently (and the QR if printed) and tell me: "Open the Even Realities app on your phone, open OpenClaw HUD, and paste this string into the pairing field."

Never post the pairing string or any .env contents anywhere outside this conversation.
`

const JA_TEMPLATE = `
私の Even Realities G2 スマートグラスをあなたに接続したいです。メガネ側アプリ「OpenClaw HUD」は、このマシン上で動く小さな relay と通信します。通信はすべてローカルに留まり、外部へは「中身を読めないE2E暗号化トンネル（ランデブーhub）」だけが出ます。以下のセットアップを最後まで代行してください。本当に選択が必要なときだけ私に確認してください。

1. コード取得:
   git clone {{REPO_URL}} openclaw-hud-relay && cd openclaw-hud-relay
   （既にフォルダがある場合は cd して "git pull"）
2. setup.sh の内容をざっと確認してから実行:
   HUB_URL={{HUB_URL}} ./setup.sh
   冪等（何度実行しても安全）です。Node.js >= 20 の確認、依存インストール、ビルド、ローカル .env 生成（秘密情報はこのマシンから出ません）、hubへの接続、自動起動の設定、セルフテスト、最後に「ペアリング文字列」の表示まで行います。
3. バックエンド: openclaw CLI があれば自動で使われます。無い場合は .env に OpenAI互換エンドポイントを設定してください（Hermesの場合: BACKEND=openai-compatible と OPENAI_BASE_URL=http://127.0.0.1:8642/v1。必要なエンドポイントでは OPENAI_API_KEY も追加）。
4. 失敗したら原因を直して、セルフテストが通るまで ./setup.sh を再実行してください。
5. 成功したら「ペアリング文字列」（QRが出ていればそれも）を分かりやすく提示し、こう案内してください: 「スマホの Even Realities アプリで OpenClaw HUD を開き、ペアリング欄にこの文字列を貼り付けてください」。

ペアリング文字列と .env の内容は、この会話の外に絶対に出さないでください。
`
