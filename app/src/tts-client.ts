export interface TtsPlaybackHandle {
  stop(): void
}

interface AudioContextLike {
  destination: unknown
  decodeAudioData(buffer: ArrayBuffer): Promise<unknown> | unknown
  createBufferSource(): AudioBufferSourceLike
  close?(): Promise<void> | void
  resume?(): Promise<void> | void
}

interface AudioBufferSourceLike {
  buffer?: unknown
  onended?: (() => void) | null
  connect(destination: unknown): void
  disconnect?(): void
  start(): void
  stop(): void
}

interface AudioElementLike {
  src: string
  currentTime: number
  onended?: (() => void) | null
  onerror?: (() => void) | null
  pause(): void
  play(): Promise<void> | void
}

export interface TtsPlaybackRuntime {
  AudioContext?: new () => AudioContextLike
  webkitAudioContext?: new () => AudioContextLike
  Audio?: new (src?: string) => AudioElementLike
  atob?: (data: string) => string
}

interface DecodedTtsAudio {
  base64: string
  bytes: Uint8Array
  mime: string
}

export class TtsPlaybackController {
  private activePlayback: TtsPlaybackHandle | null = null
  private generation = 0

  constructor(private readonly runtime: TtsPlaybackRuntime = defaultPlaybackRuntime()) {}

  async play(payload: unknown, options: { enabled?: boolean } = {}): Promise<void> {
    const generation = this.nextGeneration()
    this.stopActivePlayback()

    if (options.enabled === false) return

    const playback = await playRelayTtsPayload(payload, this.runtime)
    if (generation !== this.generation) {
      playback?.stop()
      return
    }

    this.activePlayback = playback ?? null
  }

  stop(): void {
    this.nextGeneration()
    this.stopActivePlayback()
  }

  private nextGeneration(): number {
    this.generation += 1
    return this.generation
  }

  private stopActivePlayback(): void {
    const playback = this.activePlayback
    this.activePlayback = null
    playback?.stop()
  }
}

export async function playRelayTtsPayload(
  payload: unknown,
  runtime: TtsPlaybackRuntime = defaultPlaybackRuntime(),
): Promise<TtsPlaybackHandle | undefined> {
  const audio = decodeRelayTtsAudio(payload, runtime)
  if (!audio) return undefined

  const webAudioPlayback = await swallowPlaybackFailure(() => playWithWebAudio(audio, runtime))
  if (webAudioPlayback) return webAudioPlayback

  return swallowPlaybackFailure(() => playWithHtmlAudio(audio, runtime))
}

function decodeRelayTtsAudio(payload: unknown, runtime: TtsPlaybackRuntime): DecodedTtsAudio | undefined {
  if (!isRecord(payload)) return undefined

  const base64 = stringValue(payload.ttsAudioBase64)?.trim()
  const mime = stringValue(payload.ttsMime)?.trim().toLowerCase()
  if (!base64 || mime !== 'audio/wav') return undefined

  try {
    return {
      base64,
      bytes: base64ToBytes(base64, runtime),
      mime,
    }
  } catch {
    return undefined
  }
}

async function playWithWebAudio(
  audio: DecodedTtsAudio,
  runtime: TtsPlaybackRuntime,
): Promise<TtsPlaybackHandle | undefined> {
  const AudioContextCtor = runtime.AudioContext ?? runtime.webkitAudioContext
  if (!AudioContextCtor) return undefined

  const context = new AudioContextCtor()
  try {
    await Promise.resolve(context.resume?.())
    const decoded = await Promise.resolve(context.decodeAudioData(copyToArrayBuffer(audio.bytes)))
    const source = context.createBufferSource()
    source.buffer = decoded
    source.connect(context.destination)
    source.onended = () => {
      closeAudioContext(context)
    }
    source.start()

    let stopped = false
    return {
      stop() {
        if (stopped) return
        stopped = true
        source.onended = null
        try {
          source.stop()
        } catch {
          // The source may already have ended; stopping playback is best effort.
        }
        try {
          source.disconnect?.()
        } catch {
          // Ignore disconnect failures during teardown.
        }
        closeAudioContext(context)
      },
    }
  } catch (error) {
    closeAudioContext(context)
    throw error
  }
}

async function playWithHtmlAudio(
  audio: DecodedTtsAudio,
  runtime: TtsPlaybackRuntime,
): Promise<TtsPlaybackHandle | undefined> {
  const AudioCtor = runtime.Audio
  if (!AudioCtor) return undefined

  const element = new AudioCtor(`data:${audio.mime};base64,${audio.base64}`)
  await Promise.resolve(element.play())

  let stopped = false
  return {
    stop() {
      if (stopped) return
      stopped = true
      element.onended = null
      element.onerror = null
      try {
        element.pause()
      } catch {
        // Ignore pause failures during teardown.
      }
      try {
        element.currentTime = 0
        element.src = ''
      } catch {
        // Some embedded runtimes expose a minimal Audio implementation.
      }
    },
  }
}

async function swallowPlaybackFailure(
  attempt: () => Promise<TtsPlaybackHandle | undefined>,
): Promise<TtsPlaybackHandle | undefined> {
  try {
    return await attempt()
  } catch {
    return undefined
  }
}

function base64ToBytes(base64: string, runtime: TtsPlaybackRuntime): Uint8Array {
  const decode = runtime.atob ?? defaultPlaybackRuntime().atob
  if (!decode) throw new Error('No base64 decoder available')

  const binary = decode(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function closeAudioContext(context: AudioContextLike): void {
  try {
    void Promise.resolve(context.close?.()).catch(() => {})
  } catch {
    // Ignore close failures during teardown.
  }
}

function defaultPlaybackRuntime(): TtsPlaybackRuntime {
  return globalThis as unknown as TtsPlaybackRuntime
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
