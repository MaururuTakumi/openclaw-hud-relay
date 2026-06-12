import { pcmS16leToWav } from './audio.js'
import type {
  LiveTranscriptionCallbacks,
  LiveTranscriptionHandle,
} from './live-transcription.js'

export interface RelayUrlOptions {
  relayUrl: string
  ttsEnabled: boolean
}

export interface RelayApiConfig {
  relayUrl: string
  sharedSecret: string
  sessionKey: string
  ttsEnabled: boolean
}

export interface AppApiTransport {
  transcribePcm(pcm: Uint8Array, signal: AbortSignal): Promise<string>
  askOpenClaw(transcript: string, signal: AbortSignal): Promise<Record<string, unknown>>
  createLiveTranscription?(callbacks: LiveTranscriptionCallbacks): LiveTranscriptionHandle
  close?(): void
}

export function createDirectApiTransport(config: RelayApiConfig): AppApiTransport {
  return {
    transcribePcm: (pcm, signal) => transcribePcm(pcm, config, signal),
    askOpenClaw: (transcript, signal) => askOpenClaw(transcript, config, signal),
  }
}

export function buildTranscribeUrl(options: Pick<RelayUrlOptions, 'relayUrl'>): string {
  return relayEndpointUrl(options.relayUrl, '/transcribe').toString()
}

export function buildAskUrl(options: RelayUrlOptions): string {
  const url = relayEndpointUrl(options.relayUrl, '/ask')
  addTtsParam(url, options.ttsEnabled)
  return url.toString()
}

export function buildLiveTranscriptionUrl(relayUrl: string): string {
  const url = new URL(relayUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const basePath = url.pathname.replace(/\/+$/, '')
  url.pathname = `${basePath}/live`
  url.search = ''
  url.hash = ''
  return url.toString()
}

export async function transcribePcm(pcm: Uint8Array, config: RelayApiConfig, signal: AbortSignal): Promise<string> {
  const wav = pcmS16leToWav(pcm)
  const response = await fetch(buildTranscribeUrl({ relayUrl: config.relayUrl }), {
    method: 'POST',
    headers: {
      'content-type': 'audio/wav',
      'x-even-secret': config.sharedSecret,
    },
    body: new Blob([wav], { type: 'audio/wav' }),
    signal,
  })
  const payload = await readJson(response)

  if (!response.ok) {
    throw new Error(errorFromPayload(payload) ?? `Relay returned ${response.status}`)
  }

  const transcript = typeof payload.transcript === 'string' ? payload.transcript.trim() : ''
  if (!transcript) {
    throw new Error('音声を認識できませんでした。もう一度お試しください。')
  }

  return transcript
}

export async function askOpenClaw(
  transcript: string,
  config: RelayApiConfig,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(buildAskUrl({
    relayUrl: config.relayUrl,
    ttsEnabled: config.ttsEnabled,
  }), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-even-secret': config.sharedSecret,
    },
    body: JSON.stringify({
      text: transcript,
      sessionKey: config.sessionKey,
    }),
    signal,
  })
  const payload = await readJson(response)

  if (!response.ok) {
    throw new Error(errorFromPayload(payload) ?? `Relay returned ${response.status}`)
  }

  return payload
}

function relayEndpointUrl(relayUrl: string, path: string): URL {
  const base = relayUrl.replace(/\/+$/, '')
  return new URL(`${base}${path}`)
}

function addTtsParam(url: URL, ttsEnabled: boolean): void {
  if (ttsEnabled) {
    url.searchParams.set('tts', '1')
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const payload: unknown = await response.json()
    return isRecord(payload) ? payload : {}
  } catch {
    return {}
  }
}

function errorFromPayload(payload: Record<string, unknown>): string | undefined {
  return typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
