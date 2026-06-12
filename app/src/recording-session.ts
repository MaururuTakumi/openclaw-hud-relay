import { concatUint8Arrays } from './audio.js'

export type RecordingSessionState = 'idle' | 'recording' | 'paused'

export class MultiSegmentRecordingSession {
  private chunks: Uint8Array[] = []
  private stateValue: RecordingSessionState = 'idle'

  get state(): RecordingSessionState {
    return this.stateValue
  }

  get isRecording(): boolean {
    return this.stateValue === 'recording'
  }

  get isPaused(): boolean {
    return this.stateValue === 'paused'
  }

  get hasBufferedAudio(): boolean {
    return this.bufferedBytes > 0
  }

  get bufferedBytes(): number {
    return this.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  }

  startFresh(): void {
    this.chunks = []
    this.stateValue = 'recording'
  }

  resume(): void {
    if (this.stateValue !== 'paused') {
      throw new Error('Cannot resume unless recording is paused')
    }
    this.stateValue = 'recording'
  }

  pause(): void {
    if (this.stateValue !== 'recording') return
    this.stateValue = 'paused'
  }

  append(pcm: Uint8Array): void {
    if (this.stateValue !== 'recording' || pcm.byteLength === 0) return
    this.chunks.push(new Uint8Array(pcm))
  }

  consume(): Uint8Array {
    const pcm = concatUint8Arrays(this.chunks)
    this.clear()
    return pcm
  }

  snapshot(): Uint8Array {
    return concatUint8Arrays(this.chunks)
  }

  clear(): void {
    this.chunks = []
    this.stateValue = 'idle'
  }
}
