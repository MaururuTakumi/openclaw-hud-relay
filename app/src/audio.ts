export interface EnergyVadOptions {
  sampleRateHz?: number
  frameSizeMs?: number
  speechThresholdDb?: number
  silenceThresholdMs?: number
  maxDurationMs?: number
}

export interface EnergyVadResult {
  shouldStop: boolean
  hasSpeech: boolean
  isSpeechFrame: boolean
  silenceMs: number
  recordedMs: number
  rmsDb: number
  processedFrames: number
}

const DEFAULT_SAMPLE_RATE_HZ = 16_000
const DEFAULT_CHANNELS = 1
const DEFAULT_BITS_PER_SAMPLE = 16
const DEFAULT_FRAME_SIZE_MS = 30
const DEFAULT_SPEECH_THRESHOLD_DB = -26
const DEFAULT_SILENCE_THRESHOLD_MS = 1_500
const DEFAULT_MAX_DURATION_MS = 30_000

// 現在アプリ本番経路では未使用（VAD自動停止は廃止済み）。テストは維持し、将来の自動停止復活用に保持。
export class EnergyVad {
  private readonly sampleRateHz: number
  private readonly frameSizeMs: number
  private readonly speechThresholdDb: number
  private readonly silenceThresholdMs: number
  private readonly maxDurationMs: number
  private readonly frameBytes: number
  private pending: Uint8Array<ArrayBuffer> = new Uint8Array(0)
  private lastResult: EnergyVadResult

  constructor(options: EnergyVadOptions = {}) {
    this.sampleRateHz = options.sampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ
    this.frameSizeMs = options.frameSizeMs ?? DEFAULT_FRAME_SIZE_MS
    this.speechThresholdDb = options.speechThresholdDb ?? DEFAULT_SPEECH_THRESHOLD_DB
    this.silenceThresholdMs = options.silenceThresholdMs ?? DEFAULT_SILENCE_THRESHOLD_MS
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
    this.frameBytes = Math.max(1, Math.round(this.sampleRateHz * this.frameSizeMs / 1000)) * 2
    this.lastResult = {
      shouldStop: false,
      hasSpeech: false,
      isSpeechFrame: false,
      silenceMs: 0,
      recordedMs: 0,
      rmsDb: Number.NEGATIVE_INFINITY,
      processedFrames: 0,
    }
  }

  acceptPcm(pcm: Uint8Array): EnergyVadResult {
    if (pcm.byteLength === 0) return { ...this.lastResult, processedFrames: 0 }

    this.pending = concatUint8Arrays([this.pending, pcm])
    let processedFrames = 0

    while (this.pending.byteLength >= this.frameBytes && !this.lastResult.shouldStop) {
      const frame = this.pending.slice(0, this.frameBytes)
      this.pending = this.pending.slice(this.frameBytes)
      this.processFrame(frame)
      processedFrames += 1
    }

    return { ...this.lastResult, processedFrames }
  }

  private processFrame(frame: Uint8Array): void {
    const rmsDb = pcmS16leRmsDb(frame)
    const isSpeechFrame = rmsDb >= this.speechThresholdDb
    const recordedMs = this.lastResult.recordedMs + this.frameSizeMs
    const hasSpeech = this.lastResult.hasSpeech || isSpeechFrame
    const silenceMs = isSpeechFrame ? 0 : this.lastResult.silenceMs + this.frameSizeMs
    const exceededSilence = hasSpeech && !isSpeechFrame && silenceMs >= this.silenceThresholdMs
    const exceededMaxDuration = recordedMs >= this.maxDurationMs

    this.lastResult = {
      shouldStop: exceededSilence || exceededMaxDuration,
      hasSpeech,
      isSpeechFrame,
      silenceMs,
      recordedMs,
      rmsDb,
      processedFrames: 1,
    }
  }
}

export function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const merged = new Uint8Array(totalLength)
  let offset = 0

  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return merged
}

export function pcmS16leToWav(pcm: Uint8Array, sampleRateHz = DEFAULT_SAMPLE_RATE_HZ): Uint8Array<ArrayBuffer> {
  if (pcm.byteLength % 2 !== 0) {
    throw new Error('PCM S16LE byte length must be even')
  }

  const wav = new Uint8Array(44 + pcm.byteLength)
  const view = new DataView(wav.buffer)
  const byteRate = sampleRateHz * DEFAULT_CHANNELS * (DEFAULT_BITS_PER_SAMPLE / 8)
  const blockAlign = DEFAULT_CHANNELS * (DEFAULT_BITS_PER_SAMPLE / 8)

  writeAscii(wav, 0, 'RIFF')
  view.setUint32(4, 36 + pcm.byteLength, true)
  writeAscii(wav, 8, 'WAVE')
  writeAscii(wav, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, DEFAULT_CHANNELS, true)
  view.setUint32(24, sampleRateHz, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, DEFAULT_BITS_PER_SAMPLE, true)
  writeAscii(wav, 36, 'data')
  view.setUint32(40, pcm.byteLength, true)
  wav.set(pcm, 44)

  return wav
}

export function pcmS16leRmsDb(pcm: Uint8Array): number {
  const sampleCount = Math.floor(pcm.byteLength / 2)
  if (sampleCount === 0) return Number.NEGATIVE_INFINITY

  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2)
  let sumSquares = 0

  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true) / 32768
    sumSquares += sample * sample
  }

  const rms = Math.sqrt(sumSquares / sampleCount)
  return rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY
}

function writeAscii(buffer: Uint8Array, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    buffer[offset + i] = value.charCodeAt(i)
  }
}
