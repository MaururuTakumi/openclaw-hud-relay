import { pcmS16leToWav } from './audio.js'
import type { AppApiTransport } from './api-client.js'
import type {
  LiveTranscriptionCallbacks,
  LiveTranscriptionHandle,
} from './live-transcription.js'
import type { HubPairing } from './pairing.js'
import {
  E2eeSessionHandshake,
  isE2eeInitMessage,
  type E2eePlaintext,
} from '../../shared/e2ee.js'

export interface HubApiTransportOptions {
  pairing: HubPairing
  crypto?: Pick<Crypto, 'subtle' | 'getRandomValues'>
  WebSocketCtor?: WebSocketConstructor
  requestTimeoutMs?: number
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event?: { data?: unknown }) => void,
  ): void
}

export interface WebSocketConstructor {
  readonly OPEN: number
  new(url: string): WebSocketLike
}

type HubControlMessage = { type: 'peer-online' } | { type: 'peer-offline' }
type HubLiveMessage =
  | { type: 'live-ready' }
  | { type: 'live-partial'; text: string }
  | { type: 'live-final'; text: string }
  | { type: 'live-error'; message?: string }
type PendingRequest = {
  resolve: (value: E2eePlaintext) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof globalThis.setTimeout> | undefined
  abortCleanup: () => void
}
type HubConnection = {
  socket: WebSocketLike
  session: E2eeSessionHandshake
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

export function createHubApiTransport(options: HubApiTransportOptions): AppApiTransport {
  return new HubApiTransport(options)
}

class HubApiTransport implements AppApiTransport {
  private readonly crypto: Pick<Crypto, 'subtle' | 'getRandomValues'>
  private readonly WebSocketCtor: WebSocketConstructor
  private readonly requestTimeoutMs: number
  private connectionPromise?: Promise<HubConnection>
  private connection?: HubConnection
  private pending = new Map<string, PendingRequest>()
  private liveClient?: HubLiveTranscriptionClient
  private sendQueue: Promise<void> = Promise.resolve()
  private requestSeq = 0
  private closed = false

  constructor(private readonly options: HubApiTransportOptions) {
    this.crypto = options.crypto ?? globalThis.crypto
    this.WebSocketCtor = options.WebSocketCtor ?? WebSocket
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  async transcribePcm(pcm: Uint8Array, signal: AbortSignal): Promise<string> {
    const wav = pcmS16leToWav(pcm)
    const reply = await this.request({
      type: 'transcribe',
      pcmBase64: bytesToBase64(wav),
    }, signal)
    if (reply.type === 'transcript') {
      const transcript = typeof reply.text === 'string' ? reply.text.trim() : ''
      if (transcript) return transcript
      throw new Error('音声を認識できませんでした。もう一度お試しください。')
    }
    throw publicHubError(reply)
  }

  async askOpenClaw(transcript: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const reply = await this.request({
      type: 'ask',
      text: transcript,
    }, signal)
    if (reply.type === 'reply') {
      return {
        replyText: typeof reply.text === 'string' ? reply.text : '',
      }
    }
    throw publicHubError(reply)
  }

  createLiveTranscription(callbacks: LiveTranscriptionCallbacks): LiveTranscriptionHandle {
    return new HubLiveTranscriptionClient(this, callbacks, this.requestTimeoutMs)
  }

  close(): void {
    this.closed = true
    this.liveClient?.close()
    this.liveClient = undefined
    this.rejectAll(new Error('Hub connection closed'))
    try {
      this.connection?.socket.close(1000, 'app closing')
    } catch {
      // Cleanup only.
    }
    this.connection = undefined
    this.connectionPromise = undefined
  }

  private async request(payload: E2eePlaintext, signal: AbortSignal): Promise<E2eePlaintext> {
    if (this.closed) {
      throw new Error('Hub connection closed')
    }
    if (signal.aborted) {
      throw abortError()
    }

    const requestId = this.nextRequestId()
    const plaintext = {
      ...payload,
      requestId,
    }
    await this.connect()

    return new Promise<E2eePlaintext>((resolve, reject) => {
      const cleanup = (): void => {
        if (timer !== undefined) globalThis.clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.pending.delete(requestId)
      }
      const onAbort = (): void => {
        cleanup()
        reject(abortError())
      }
      const timer = globalThis.setTimeout(() => {
        cleanup()
        reject(new Error('Hub request timed out'))
      }, this.requestTimeoutMs)

      this.pending.set(requestId, {
        resolve: (value) => {
          cleanup()
          resolve(value)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        timer,
        abortCleanup: () => signal.removeEventListener('abort', onAbort),
      })
      signal.addEventListener('abort', onAbort, { once: true })

      void this.sendPlaintext(plaintext).catch(() => {
        cleanup()
        reject(new Error('Hub send failed'))
      })
    })
  }

  async sendLivePlaintext(payload: E2eePlaintext): Promise<void> {
    await this.sendPlaintext(payload)
  }

  registerLiveClient(client: HubLiveTranscriptionClient): boolean {
    if (this.liveClient && this.liveClient !== client) return false
    this.liveClient = client
    return true
  }

  unregisterLiveClient(client: HubLiveTranscriptionClient): void {
    if (this.liveClient === client) {
      this.liveClient = undefined
    }
  }

  private async sendPlaintext(payload: E2eePlaintext): Promise<void> {
    const run = this.sendQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) throw new Error('Hub connection closed')
        const connection = await this.connect()
        const frame = await connection.session.encrypt(payload)
        if (this.closed || connection.socket.readyState !== this.WebSocketCtor.OPEN) {
          throw new Error('Hub connection closed')
        }
        connection.socket.send(JSON.stringify(frame))
      })
    this.sendQueue = run.catch(() => undefined)
    return run
  }

  private async connect(): Promise<HubConnection> {
    if (this.connection && this.connection.socket.readyState === this.WebSocketCtor.OPEN) {
      return this.connection
    }
    if (this.connectionPromise) return this.connectionPromise

    this.connectionPromise = this.openConnection()
    try {
      this.connection = await this.connectionPromise
      return this.connection
    } finally {
      this.connectionPromise = undefined
    }
  }

  private openConnection(): Promise<HubConnection> {
    return new Promise((resolve, reject) => {
      const socket = new this.WebSocketCtor(hubWebSocketUrl(this.options.pairing.hubUrl))
      let settled = false
      let session: E2eeSessionHandshake | undefined
      let connection: HubConnection | undefined
      let initSeen = false
      let inboundQueue: Promise<void> = Promise.resolve()
      const connectTimer = globalThis.setTimeout(() => {
        fail(new Error('Hub session timed out'))
      }, this.requestTimeoutMs)

      const fail = (error: Error): void => {
        globalThis.clearTimeout(connectTimer)
        if (!settled) {
          settled = true
          reject(error)
        }
        this.handleSocketClosed(socket, error)
      }

      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({
          type: 'hello',
          pairId: this.options.pairing.pairId,
          role: 'app',
        }))
      })

      socket.addEventListener('message', (event) => {
        inboundQueue = inboundQueue.then(async () => {
          const payload = parseJsonRecord(String(event?.data ?? ''))
          if (isHubControlMessage(payload)) {
            if (payload.type === 'peer-online') {
              const hadReadyConnection = connection !== undefined
              initSeen = false
              connection = undefined
              if (this.connection?.socket === socket) {
                this.connection = undefined
              }
              if (hadReadyConnection) {
                this.rejectAll(new Error('Hub peer reconnected'))
              }
              session = this.beginSession(socket)
            } else {
              session = undefined
              connection = undefined
              if (this.connection?.socket === socket) {
                this.connection = undefined
              }
              this.rejectAll(new Error('Hub peer is offline'))
            }
            return
          }

          if (isE2eeInitMessage(payload)) {
            if (initSeen) throw new Error('Hub session already initialized')
            initSeen = true
            if (!session) {
              session = this.beginSession(socket)
            }
            await session.acceptRemoteInit(payload)
            connection = { socket, session }
            if (!this.closed) {
              this.connection = connection
            }
            if (!settled) {
              globalThis.clearTimeout(connectTimer)
              settled = true
              resolve(connection)
            }
            return
          }

          if (!connection?.session.isReady()) {
            throw new Error('Hub session is not ready')
          }
          await this.handleEncryptedMessage(connection.session, payload)
        }).catch(() => {
          fail(new Error('Hub protocol error'))
        })
      })

      socket.addEventListener('close', () => {
        fail(new Error('Hub connection closed'))
      })
      socket.addEventListener('error', () => {
        fail(new Error('Hub connection failed'))
      })
    })
  }

  private beginSession(socket: WebSocketLike): E2eeSessionHandshake {
    const session = new E2eeSessionHandshake({
      crypto: this.crypto,
      pairId: this.options.pairing.pairId,
      e2eKey: this.options.pairing.e2eKey,
      role: 'app',
    })
    socket.send(JSON.stringify(session.getLocalInit()))
    return session
  }

  private async handleEncryptedMessage(session: E2eeSessionHandshake, payload: Record<string, unknown>): Promise<void> {
    const plaintext = await session.decrypt(payload)
    if (isHubLiveMessage(plaintext)) {
      this.liveClient?.handleLiveMessage(plaintext)
      return
    }

    const requestId = typeof plaintext.requestId === 'string' ? plaintext.requestId : ''
    const pending = this.pending.get(requestId)
    if (!pending) return

    if (plaintext.type === 'error') {
      pending.reject(publicHubError(plaintext))
      return
    }
    pending.resolve(plaintext)
  }

  private handleSocketClosed(socket: WebSocketLike, error: Error): void {
    if (this.connection?.socket === socket) {
      this.connection = undefined
    }
    this.connectionPromise = undefined
    this.rejectAll(error)
  }

  private rejectAll(error: Error): void {
    for (const [requestId, pending] of this.pending) {
      this.pending.delete(requestId)
      if (pending.timer !== undefined) globalThis.clearTimeout(pending.timer)
      pending.abortCleanup()
      pending.reject(error)
    }
    this.liveClient?.handleTransportError(error)
  }

  private nextRequestId(): string {
    this.requestSeq += 1
    return `app-${Date.now().toString(36)}-${this.requestSeq.toString(36)}`
  }
}

class HubLiveTranscriptionClient implements LiveTranscriptionHandle {
  private state: 'idle' | 'connecting' | 'active' | 'closed' = 'idle'
  private failed = false
  private finalText: string | undefined
  private readyTimer: ReturnType<typeof globalThis.setTimeout> | undefined
  private stopTimer: ReturnType<typeof globalThis.setTimeout> | undefined
  private startDeferred: Deferred<boolean> | undefined
  private stopDeferred: Deferred<string | undefined> | undefined

  constructor(
    private readonly transport: HubApiTransport,
    private readonly callbacks: LiveTranscriptionCallbacks,
    private readonly timeoutMs: number,
  ) {}

  start(): Promise<boolean> {
    if (this.state === 'connecting' || this.state === 'active') {
      throw new Error('Live transcription is already active')
    }
    if (!this.transport.registerLiveClient(this)) return Promise.resolve(false)

    this.state = 'connecting'
    this.failed = false
    this.finalText = undefined
    this.startDeferred = deferred<boolean>()
    this.readyTimer = globalThis.setTimeout(() => this.fail(), this.timeoutMs)

    void this.transport.sendLivePlaintext({ type: 'live-start' }).catch(() => this.fail())
    return this.startDeferred.promise
  }

  sendAudio(audio: Uint8Array): boolean {
    if (this.failed || this.state !== 'active') return false

    void this.transport.sendLivePlaintext({
      type: 'live-audio',
      pcmBase64: bytesToBase64(audio),
    }).catch(() => this.fail())
    return true
  }

  stop(): Promise<string | undefined> {
    if (this.failed) return Promise.resolve(undefined)
    if (this.finalText !== undefined) return Promise.resolve(this.finalText)
    if (this.stopDeferred) return this.stopDeferred.promise
    if (this.state !== 'active' && this.state !== 'connecting') return Promise.resolve(undefined)

    this.stopDeferred = deferred<string | undefined>()
    this.stopTimer = globalThis.setTimeout(() => this.resolveStop(undefined), this.timeoutMs)
    void this.transport.sendLivePlaintext({ type: 'live-stop' }).catch(() => this.fail())
    return this.stopDeferred.promise
  }

  close(): void {
    this.closeLocal(true)
  }

  handleLiveMessage(message: HubLiveMessage): void {
    if (this.failed || this.state === 'closed') return

    if (message.type === 'live-ready') {
      this.state = 'active'
      this.clearReadyTimer()
      this.resolveStart(true)
      return
    }

    if (message.type === 'live-partial') {
      this.callbacks.onPartial?.(message.text)
      return
    }

    if (message.type === 'live-final') {
      this.finalText = message.text
      this.callbacks.onFinal?.(message.text)
      this.resolveStop(message.text)
      this.closeLocal(false)
      return
    }

    this.callbacks.onError?.({
      type: 'error',
      message: message.message,
    })
    this.fail()
  }

  handleTransportError(_error: Error): void {
    this.fail()
  }

  private fail(): void {
    if (this.failed) return
    this.failed = true
    this.clearTimers()
    this.resolveStart(false)
    this.resolveStop(undefined)
    this.closeLocal(false)
  }

  private closeLocal(sendStop: boolean): void {
    const shouldSendStop = sendStop
      && !this.failed
      && (this.state === 'active' || this.state === 'connecting')
    this.clearTimers()
    this.resolveStart(false)
    this.resolveStop(undefined)
    this.state = 'closed'
    this.transport.unregisterLiveClient(this)

    if (shouldSendStop) {
      void this.transport.sendLivePlaintext({ type: 'live-stop' }).catch(() => undefined)
    }
  }

  private clearTimers(): void {
    this.clearReadyTimer()
    if (this.stopTimer) globalThis.clearTimeout(this.stopTimer)
    this.stopTimer = undefined
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) globalThis.clearTimeout(this.readyTimer)
    this.readyTimer = undefined
  }

  private resolveStart(value: boolean): void {
    const pending = this.startDeferred
    this.startDeferred = undefined
    pending?.resolve(value)
  }

  private resolveStop(value: string | undefined): void {
    if (this.stopTimer) globalThis.clearTimeout(this.stopTimer)
    this.stopTimer = undefined
    const pending = this.stopDeferred
    this.stopDeferred = undefined
    pending?.resolve(value)
  }
}

function hubWebSocketUrl(hubUrl: string): string {
  const url = new URL(hubUrl)
  if (url.protocol === 'https:') url.protocol = 'wss:'
  return url.toString()
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const payload: unknown = JSON.parse(text)
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    return payload as Record<string, unknown>
  }
  throw new Error('Hub payload is invalid')
}

function isHubControlMessage(payload: Record<string, unknown>): payload is HubControlMessage {
  return payload.type === 'peer-online' || payload.type === 'peer-offline'
}

function isHubLiveMessage(payload: E2eePlaintext): payload is HubLiveMessage {
  if (payload.type === 'live-ready') return true
  if ((payload.type === 'live-partial' || payload.type === 'live-final') && typeof payload.text === 'string') return true
  return payload.type === 'live-error'
}

function publicHubError(payload: E2eePlaintext): Error {
  if (payload.type === 'error' && typeof payload.message === 'string' && payload.message.trim()) {
    return new Error(payload.message.trim().slice(0, 180))
  }
  return new Error('Hub request failed')
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolveValue: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => {
    resolveValue = resolve
  })
  return { promise, resolve: resolveValue }
}
