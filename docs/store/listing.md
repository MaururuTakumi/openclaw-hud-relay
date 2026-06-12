# Even Hub Store Listing — OpenClaw HUD

## Name
OpenClaw HUD — Bring Your Own AI

## Tagline (EN)
Talk to YOUR AI agent through your glasses. Your keys, your machine, your assistant.

## Tagline (JA)
あなた自身のAIエージェントと、メガネで話す。鍵もデータも、あなたの手元に。

## Description (EN)
OpenClaw HUD connects your Even G2 glasses to the AI agent you already run — OpenClaw, Hermes, or any OpenAI-compatible assistant on your own computer.

- Tap to talk, see your words before sending, double-tap to send. Replies appear on your HUD in a clean terminal-style chat, with optional voice replies in your earphones.
- Setup is done BY your agent: copy one prompt from the app into your assistant, and it installs and pairs everything for you. Paste the pairing string back — done.
- Private by design: your conversations travel through an end-to-end-encrypted tunnel. The relay hub cannot read your messages, your keys never leave your machine, and there are no accounts and no analytics.
- Try the built-in demo to feel the experience before connecting your own agent.

Requirements: your own AI agent running on a computer (OpenClaw, Hermes, or any OpenAI-compatible endpoint), Node.js 20+, and an internet connection.

## Description (JA)
OpenClaw HUD は、あなたが既に使っているAIエージェント（OpenClaw / Hermes / OpenAI互換のアシスタント）と Even G2 を繋ぐアプリです。

- タップで話す → 送信前に自分の言葉を確認 → ダブルタップで送信。返答はターミナル風チャットでHUDに表示、イヤホンがあれば音声でも返ります。
- セットアップは「あなたのエージェント自身」が行います。アプリに表示されるプロンプトを1つ貼るだけで、インストールからペアリング準備まで完了。返ってきたペアリング文字列を貼り戻せば接続できます。
- プライバシー最優先設計: 会話はE2E暗号化トンネルを通り、中継ハブは内容を読めません。鍵はあなたのマシンから出ず、アカウント登録も行動計測もありません。
- 接続前でも内蔵デモで操作感を試せます。

必要なもの: ご自身のAIエージェント（OpenClaw / Hermes / OpenAI互換エンドポイント）が動くコンピュータ、Node.js 20以上、インターネット接続。

## Privacy Policy (EN)

**OpenClaw HUD Privacy Policy** (last updated: 2026-06)

- **Your data stays yours.** Voice audio and conversation text are exchanged only between your glasses, your phone, and the relay software running on YOUR computer. The developer operates a rendezvous hub that forwards traffic between your phone and your relay, but every frame is end-to-end encrypted with a key that only your devices hold. The hub cannot decrypt or read your content.
- **What the hub can observe:** connection metadata only (a random pairing identifier, IP addresses, timestamps, encrypted frame sizes). This is used solely to route your traffic and protect the service from abuse. It is not stored beyond operational logs and is never sold or shared.
- **Microphone:** the G2 microphone is used only while you actively record (tap to start, tap to stop). Audio is sent—encrypted—to your own relay for transcription and is not retained by the developer.
- **No accounts, no analytics, no ads.** The app stores its settings (pairing information) on your phone via the Even app's local storage.
- **AI processing:** your speech and messages are processed by the AI backend YOU configure (e.g., your own OpenClaw/Hermes instance and any API services you connect to it). Their handling of data is governed by your own configuration and those services' policies.
- **Contact:** takumi2002929@icloud.com

## Privacy Policy (JA・要旨)
音声・会話はあなたのメガネ・スマホ・あなたのPC上のrelayの間でのみやり取りされます。開発者が運用する中継ハブはE2E暗号化された通信を転送するだけで、内容を復号できません。ハブが扱うのは接続メタデータ（ランダムなペアリングID・IPアドレス・タイムスタンプ・暗号化フレームサイズ）のみで、ルーティングと不正利用対策にだけ使われます。マイクは録音操作中のみ使用。アカウント・行動計測・広告はありません。AI処理はあなたが設定したバックエンドで行われます。連絡先: takumi2002929@icloud.com

## Screenshots plan (3 required)
1. HUD terminal chat mid-conversation (`> ` user line + `/ ` reply, title bar, footer) — sim glasses capture 576×288
2. Draft-before-send state (`[送信前] Tap=続けて録音 / 2タップ=送信` footer) — sim capture
3. Phone onboarding screen with setup prompt + pairing field (webview)

## Exit dialog
Required by review checklist — already implemented (SYSTEM_EXIT handling + teardown).
