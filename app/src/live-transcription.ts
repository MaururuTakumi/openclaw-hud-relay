import { buildLiveTranscriptionUrl } from './api-client.js'

export const DEFAULT_REALTIME_ENABLED = true

export type LiveTranscriptionMessage =
  | { type: 'ready' }
  | { type: 'partial'; text: string }
  | { type: 'final'; text: string }
  | { type: 'error'; code?: string; message?: string }

export interface LiveTranscriptionCallbacks {
  onPartial?: (text: string) => void
  onFinal?: (text: string) => void
  onError?: (message: LiveTranscriptionMessage & { type: 'error' }) => void
}

export interface LiveTranscriptionOptions extends LiveTranscriptionCallbacks {
  relayUrl: string
  secret: string
  sessionKey?: string
  realtimeEnabled?: unknown
  WebSocket?: LiveWebSocketConstructor
  readyTimeoutMs?: number
  stopTimeoutMs?: number
}

export interface LiveTranscriptionHandle {
  start(): Promise<boolean>
  sendAudio(audio: Uint8Array): boolean
  stop(): Promise<string | undefined>
  close(): void
}

export interface LiveWebSocketLike {
  readonly readyState: number
  binaryType?: BinaryType
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

export interface LiveWebSocketConstructor {
  readonly CONNECTING?: number
  readonly OPEN?: number
  new (url: string): LiveWebSocketLike
}

type LiveTranscriptionState = 'idle' | 'connecting' | 'active' | 'closed'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

const CONNECTING = 0
const OPEN = 1
const DEFAULT_READY_TIMEOUT_MS = 5000
const DEFAULT_STOP_TIMEOUT_MS = 3000

export function resolveRealtimeEnabled(value: unknown): boolean {
  return parseConfigBoolean(value) ?? DEFAULT_REALTIME_ENABLED
}

export function parseConfigBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value

  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
    return undefined
  }

  if (typeof value !== 'string') return undefined

  const normalized = value.trim().toLowerCase()
  if (!normalized) return undefined
  if (['1', 'true', 'yes', 'y', 'on', 'enabled'].includes(normalized)) return true
  if (['0', 'false', 'no', 'n', 'off', 'disabled'].includes(normalized)) return false
  return undefined
}

export function createLiveTranscription(options: LiveTranscriptionOptions): LiveTranscriptionHandle {
  return new LiveTranscriptionClient(options)
}

export class LiveTranscriptionClient implements LiveTranscriptionHandle {
  private socket: LiveWebSocketLike | null = null
  private state: LiveTranscriptionState = 'idle'
  private failed = false
  private finalText: string | undefined
  private readyTimer: ReturnType<typeof setTimeout> | undefined
  private stopTimer: ReturnType<typeof setTimeout> | undefined
  private startDeferred: Deferred<boolean> | undefined
  private stopDeferred: Deferred<string | undefined> | undefined

  constructor(private readonly options: LiveTranscriptionOptions) {}

  start(): Promise<boolean> {
    if (!resolveRealtimeEnabled(this.options.realtimeEnabled)) return Promise.resolve(false)
    if (this.state === 'connecting' || this.state === 'active') {
      throw new Error('Live transcription is already active')
    }

    const WebSocketCtor = this.options.WebSocket ?? globalThis.WebSocket
    if (!WebSocketCtor) return Promise.resolve(false)

    this.close()
    this.state = 'connecting'
    this.failed = false
    this.finalText = undefined
    this.startDeferred = deferred<boolean>()

    try {
      const socket = new WebSocketCtor(buildLiveTranscriptionUrl(this.options.relayUrl))
      this.socket = socket
      socket.binaryType = 'arraybuffer'
      socket.onopen = () => this.handleOpen()
      socket.onmessage = (event) => this.handleMessage(event.data)
      socket.onerror = () => this.fail()
      socket.onclose = () => this.fail()
      this.readyTimer = setTimeout(() => this.fail(), this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)
    } catch {
      this.fail()
    }

    return this.startDeferred.promise
  }

  sendAudio(audio: Uint8Array): boolean {
    const socket = this.socket
    if (!socket || this.failed || this.state !== 'active' || socket.readyState !== socketOpenState(this.options.WebSocket)) {
      return false
    }

    try {
      socket.send(audio)
      return true
    } catch {
      this.fail()
      return false
    }
  }

  stop(): Promise<string | undefined> {
    if (this.failed) return Promise.resolve(undefined)
    if (this.finalText !== undefined) return Promise.resolve(this.finalText)
    if (this.stopDeferred) return this.stopDeferred.promise

    const socket = this.socket
    if (!socket || socket.readyState !== socketOpenState(this.options.WebSocket)) {
      return Promise.resolve(undefined)
    }

    this.stopDeferred = deferred<string | undefined>()
    this.stopTimer = setTimeout(
      () => this.resolveStop(undefined),
      this.options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
    )

    try {
      socket.send(JSON.stringify({ type: 'stop' }))
    } catch {
      this.fail()
    }

    return this.stopDeferred.promise
  }

  close(): void {
    this.clearTimers()
    this.resolveStart(false)
    this.resolveStop(undefined)
    const socket = this.socket
    this.socket = null
    this.state = 'closed'

    if (!socket) return
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    try {
      if (socket.readyState === CONNECTING || socket.readyState === OPEN) {
        socket.close()
      }
    } catch {
      // Closing is best effort during app teardown.
    }
  }

  private handleOpen(): void {
    const socket = this.socket
    if (!socket || this.failed) return

    try {
      socket.send(JSON.stringify({
        type: 'auth',
        secret: this.options.secret,
        sessionKey: this.options.sessionKey,
      }))
    } catch {
      this.fail()
    }
  }

  private handleMessage(data: unknown): void {
    if (this.failed) return

    const message = parseLiveMessage(data)
    if (!message) return

    if (message.type === 'ready') {
      this.state = 'active'
      this.clearReadyTimer()
      this.resolveStart(true)
      return
    }

    if (message.type === 'partial') {
      this.options.onPartial?.(message.text)
      return
    }

    if (message.type === 'final') {
      this.finalText = message.text
      this.options.onFinal?.(message.text)
      this.resolveStop(message.text)
      this.close()
      return
    }

    this.options.onError?.(message)
    this.fail()
  }

  private fail(): void {
    if (this.failed) return
    this.failed = true
    this.clearTimers()
    this.resolveStart(false)
    this.resolveStop(undefined)
    this.close()
  }

  private clearTimers(): void {
    this.clearReadyTimer()
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = undefined
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) clearTimeout(this.readyTimer)
    this.readyTimer = undefined
  }

  private resolveStart(value: boolean): void {
    const pending = this.startDeferred
    this.startDeferred = undefined
    pending?.resolve(value)
  }

  private resolveStop(value: string | undefined): void {
    if (this.stopTimer) clearTimeout(this.stopTimer)
    this.stopTimer = undefined
    const pending = this.stopDeferred
    this.stopDeferred = undefined
    pending?.resolve(value)
  }
}

function parseLiveMessage(data: unknown): LiveTranscriptionMessage | undefined {
  if (typeof data !== 'string') return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(data) as unknown
  } catch {
    return undefined
  }

  if (!isRecord(parsed) || typeof parsed.type !== 'string') return undefined
  if (parsed.type === 'ready') return { type: 'ready' }
  if ((parsed.type === 'partial' || parsed.type === 'final') && typeof parsed.text === 'string') {
    return { type: parsed.type, text: parsed.text }
  }
  if (parsed.type === 'error') {
    return {
      type: 'error',
      code: typeof parsed.code === 'string' ? parsed.code : undefined,
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
    }
  }
  return undefined
}

function deferred<T>(): Deferred<T> {
  let resolveValue: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => {
    resolveValue = resolve
  })
  return { promise, resolve: resolveValue }
}

function socketOpenState(ctor: LiveWebSocketConstructor | undefined): number {
  return ctor?.OPEN ?? globalThis.WebSocket?.OPEN ?? OPEN
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
