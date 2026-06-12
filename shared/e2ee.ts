export const E2EE_FRAME_VERSION = 2
export const E2EE_INIT_MESSAGE_TYPE = 'e2ee-init'
export const E2EE_SESSION_INFO = 'evenapp-e2ee-v2'
export const E2EE_SALT_BYTES = 16

export type E2eeDirection = 'a' | 'r'
export type E2eeEndpointRole = 'app' | 'relay'
export type E2eePlaintext = { type: string; [key: string]: unknown }

export interface E2eeFrame {
  v: 2
  dir: E2eeDirection
  seq: number
  ct: string
}

export interface E2eeCryptoProvider {
  crypto?: Pick<Crypto, 'subtle'>
}

export interface E2eeRandomCryptoProvider {
  crypto?: Pick<Crypto, 'subtle'> & Partial<Pick<Crypto, 'getRandomValues'>>
}

export interface E2eeCodecOptions extends E2eeCryptoProvider {
  pairId: string
  e2eKey: string
  sendDir: E2eeDirection
  initialSendSeq?: number
  lastReceivedSeq?: Partial<Record<E2eeDirection, number>>
}

export interface E2eeCodec {
  readonly sendDir: E2eeDirection
  encrypt(plaintext: E2eePlaintext): Promise<E2eeFrame>
  decrypt(frame: unknown): Promise<E2eePlaintext>
  getSendSeq(): number
  getLastReceivedSeq(dir: E2eeDirection): number
}

export interface E2eeEncryptOptions extends E2eeCryptoProvider {
  pairId: string
  e2eKey: string
  dir: E2eeDirection
  seq: number
  plaintext: E2eePlaintext
}

export interface E2eeDecryptOptions extends E2eeCryptoProvider {
  pairId: string
  e2eKey: string
  frame: unknown
}

export interface E2eeSessionKeyOptions extends E2eeCryptoProvider {
  e2eKey: string
  appSalt: string
  relaySalt: string
}

export interface E2eeSessionCodecOptions extends E2eeSessionKeyOptions {
  pairId: string
  sendDir: E2eeDirection
}

export interface E2eeSaltOptions extends E2eeRandomCryptoProvider {}

export interface E2eeSessionHandshakeOptions extends E2eeRandomCryptoProvider {
  pairId: string
  e2eKey: string
  role: E2eeEndpointRole
  localSalt?: string
}

export interface E2eeInitMessage {
  type: typeof E2EE_INIT_MESSAGE_TYPE
  salt: string
}

export class E2eeProtocolError extends Error {
  constructor(message = 'E2EE protocol error') {
    super(message)
    this.name = 'E2eeProtocolError'
  }
}

export class E2eeDecryptError extends E2eeProtocolError {
  constructor() {
    super('E2EE decrypt failed')
    this.name = 'E2eeDecryptError'
  }
}

export class E2eeReplayError extends E2eeProtocolError {
  constructor() {
    super('E2EE replay rejected')
    this.name = 'E2eeReplayError'
  }
}

export class E2eeSessionHandshake {
  private readonly crypto: Pick<Crypto, 'subtle' | 'getRandomValues'>
  private readonly localSalt: string
  private remoteSalt?: string
  private codecPromise?: Promise<E2eeCodec>

  constructor(private readonly options: E2eeSessionHandshakeOptions) {
    this.crypto = resolveRandomCrypto(options.crypto)
    this.localSalt = options.localSalt ? normalizeE2eeSalt(options.localSalt) : generateE2eeSalt({ crypto: this.crypto })
  }

  getLocalInit(): E2eeInitMessage {
    return {
      type: E2EE_INIT_MESSAGE_TYPE,
      salt: this.localSalt,
    }
  }

  isReady(): boolean {
    return this.codecPromise !== undefined
  }

  async acceptRemoteInit(value: unknown): Promise<E2eeCodec> {
    const remote = parseE2eeInitMessage(value).salt
    if (this.remoteSalt !== undefined) {
      if (remote === this.remoteSalt && this.codecPromise) {
        return this.codecPromise
      }
      throw new E2eeProtocolError('E2EE session is already initialized')
    }

    this.remoteSalt = remote
    const salts = sessionSaltsForRole(this.options.role, this.localSalt, remote)
    this.codecPromise = createE2eeSessionCodec({
      crypto: this.crypto,
      pairId: this.options.pairId,
      e2eKey: this.options.e2eKey,
      sendDir: sendDirectionForRole(this.options.role),
      appSalt: salts.appSalt,
      relaySalt: salts.relaySalt,
    })
    return this.codecPromise
  }

  async encrypt(plaintext: E2eePlaintext): Promise<E2eeFrame> {
    return (await this.readyCodec()).encrypt(plaintext)
  }

  async decrypt(frame: unknown): Promise<E2eePlaintext> {
    return (await this.readyCodec()).decrypt(frame)
  }

  private readyCodec(): Promise<E2eeCodec> {
    if (!this.codecPromise) {
      throw new E2eeProtocolError('E2EE session is not initialized')
    }
    return this.codecPromise
  }
}

const NONCE_PREFIX_BY_DIR: Record<E2eeDirection, readonly number[]> = {
  a: [0x45, 0x56, 0x32, 0x41], // EV2A
  r: [0x45, 0x56, 0x32, 0x52], // EV2R
}
const MAX_SAFE_SEQUENCE = Number.MAX_SAFE_INTEGER
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export async function createE2eeCodec(options: E2eeCodecOptions): Promise<E2eeCodec> {
  const crypto = resolveCrypto(options.crypto)
  const key = await importAesGcmKey(crypto, decodeE2eKey(options.e2eKey))
  return new E2eeCodecImpl({
    crypto,
    key,
    pairId: normalizePairId(options.pairId),
    sendDir: normalizeDirection(options.sendDir),
    initialSendSeq: normalizeInitialSequence(options.initialSendSeq, 0),
    lastReceivedSeq: {
      a: normalizeInitialSequence(options.lastReceivedSeq?.a, -1),
      r: normalizeInitialSequence(options.lastReceivedSeq?.r, -1),
    },
  })
}

export async function encryptE2eeFrame(options: E2eeEncryptOptions): Promise<E2eeFrame> {
  const crypto = resolveCrypto(options.crypto)
  const key = await importAesGcmKey(crypto, decodeE2eKey(options.e2eKey))
  return encryptWithKey({
    crypto,
    key,
    pairId: normalizePairId(options.pairId),
    dir: normalizeDirection(options.dir),
    seq: normalizeSequence(options.seq),
    plaintext: options.plaintext,
  })
}

export async function decryptE2eeFrame(options: E2eeDecryptOptions): Promise<E2eePlaintext> {
  const crypto = resolveCrypto(options.crypto)
  const key = await importAesGcmKey(crypto, decodeE2eKey(options.e2eKey))
  return decryptWithKey({
    crypto,
    key,
    pairId: normalizePairId(options.pairId),
    frame: parseE2eeFrame(options.frame),
  })
}

export async function createE2eeSessionCodec(options: E2eeSessionCodecOptions): Promise<E2eeCodec> {
  const crypto = resolveCrypto(options.crypto)
  const key = await importAesGcmKey(crypto, decodeE2eKey(await deriveSessionE2eKey(options)))
  return new E2eeCodecImpl({
    crypto,
    key,
    pairId: normalizePairId(options.pairId),
    sendDir: normalizeDirection(options.sendDir),
    initialSendSeq: 0,
    lastReceivedSeq: { a: -1, r: -1 },
  })
}

export async function deriveE2eeSessionKey(options: E2eeSessionKeyOptions): Promise<string> {
  return deriveSessionE2eKey(options)
}

export function createE2eeInitMessage(options: E2eeSaltOptions = {}): E2eeInitMessage {
  return {
    type: E2EE_INIT_MESSAGE_TYPE,
    salt: generateE2eeSalt(options),
  }
}

export function isE2eeInitMessage(value: unknown): value is E2eeInitMessage {
  try {
    parseE2eeInitMessage(value)
    return true
  } catch {
    return false
  }
}

export function parseE2eeFrame(value: unknown): E2eeFrame {
  const payload = asRecord(value, 'E2EE frame is invalid')
  if (payload.v !== E2EE_FRAME_VERSION) {
    throw new E2eeProtocolError('E2EE frame version is unsupported')
  }

  const frame: E2eeFrame = {
    v: E2EE_FRAME_VERSION,
    dir: normalizeDirection(payload.dir),
    seq: normalizeSequence(payload.seq),
    ct: normalizeCiphertext(payload.ct),
  }

  return frame
}

export function deriveE2eeNonce(dir: E2eeDirection, seq: number): Uint8Array {
  const nonce = new Uint8Array(12)
  nonce.set(NONCE_PREFIX_BY_DIR[normalizeDirection(dir)], 0)
  new DataView(nonce.buffer).setBigUint64(4, BigInt(normalizeSequence(seq)), false)
  return nonce
}

export function generateE2eeSalt(options: E2eeSaltOptions = {}): string {
  const crypto = resolveRandomCrypto(options.crypto)
  const salt = new Uint8Array(E2EE_SALT_BYTES)
  crypto.getRandomValues(salt)
  return bytesToBase64Url(salt)
}

export function parseE2eeInitMessage(value: unknown): E2eeInitMessage {
  const payload = asRecord(value, 'E2EE init is invalid')
  if (payload.type !== E2EE_INIT_MESSAGE_TYPE) {
    throw new E2eeProtocolError('E2EE init type is invalid')
  }
  return {
    type: E2EE_INIT_MESSAGE_TYPE,
    salt: normalizeE2eeSalt(payload.salt),
  }
}

export async function deriveSessionE2eKey(options: E2eeSessionKeyOptions): Promise<string> {
  const crypto = resolveCrypto(options.crypto)
  const ikm = decodeE2eKey(options.e2eKey)
  const appSalt = decodeE2eeSalt(options.appSalt)
  const relaySalt = decodeE2eeSalt(options.relaySalt)
  const key = await crypto.subtle.importKey('raw', asBufferSource(ikm), 'HKDF', false, ['deriveBits'])
  const sessionKey = await crypto.subtle.deriveBits({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: asBufferSource(concatBytes(appSalt, relaySalt)),
    info: asBufferSource(textEncoder.encode(E2EE_SESSION_INFO)),
  }, key, 256)
  return bytesToBase64Url(new Uint8Array(sessionKey))
}

export function normalizeE2eKey(value: string): string {
  return bytesToBase64Url(decodeE2eKey(value))
}

export function decodeE2eKey(value: string): Uint8Array {
  if (typeof value !== 'string') {
    throw new E2eeProtocolError('E2EE key is invalid')
  }
  const bytes = base64UrlDecodeToBytes(value.trim(), 'E2EE key is invalid')
  if (bytes.byteLength !== 32) {
    throw new E2eeProtocolError('E2EE key is invalid')
  }
  return bytes
}

class E2eeCodecImpl implements E2eeCodec {
  readonly sendDir: E2eeDirection

  private sendSeq: number
  private readonly lastReceivedSeq: Record<E2eeDirection, number>

  constructor(private readonly options: {
    crypto: Pick<Crypto, 'subtle'>
    key: CryptoKey
    pairId: string
    sendDir: E2eeDirection
    initialSendSeq: number
    lastReceivedSeq: Record<E2eeDirection, number>
  }) {
    this.sendDir = options.sendDir
    this.sendSeq = options.initialSendSeq
    this.lastReceivedSeq = { ...options.lastReceivedSeq }
  }

  async encrypt(plaintext: E2eePlaintext): Promise<E2eeFrame> {
    const seq = nextSequence(this.sendSeq)
    const frame = await encryptWithKey({
      crypto: this.options.crypto,
      key: this.options.key,
      pairId: this.options.pairId,
      dir: this.sendDir,
      seq,
      plaintext,
    })
    this.sendSeq = seq
    return frame
  }

  async decrypt(frameInput: unknown): Promise<E2eePlaintext> {
    const frame = parseE2eeFrame(frameInput)
    if (frame.seq <= this.lastReceivedSeq[frame.dir]) {
      throw new E2eeReplayError()
    }

    const plaintext = await decryptWithKey({
      crypto: this.options.crypto,
      key: this.options.key,
      pairId: this.options.pairId,
      frame,
    })
    this.lastReceivedSeq[frame.dir] = frame.seq
    return plaintext
  }

  getSendSeq(): number {
    return this.sendSeq
  }

  getLastReceivedSeq(dir: E2eeDirection): number {
    return this.lastReceivedSeq[normalizeDirection(dir)]
  }
}

async function encryptWithKey(options: {
  crypto: Pick<Crypto, 'subtle'>
  key: CryptoKey
  pairId: string
  dir: E2eeDirection
  seq: number
  plaintext: E2eePlaintext
}): Promise<E2eeFrame> {
  const plaintext = encodePlaintext(options.plaintext)
  const ciphertext = await options.crypto.subtle.encrypt(
    aesGcmParams(options.pairId, options.dir, options.seq),
    options.key,
    asBufferSource(plaintext),
  )

  return {
    v: E2EE_FRAME_VERSION,
    dir: options.dir,
    seq: options.seq,
    ct: bytesToBase64(new Uint8Array(ciphertext)),
  }
}

async function decryptWithKey(options: {
  crypto: Pick<Crypto, 'subtle'>
  key: CryptoKey
  pairId: string
  frame: E2eeFrame
}): Promise<E2eePlaintext> {
  try {
    const plaintext = await options.crypto.subtle.decrypt(
      aesGcmParams(options.pairId, options.frame.dir, options.frame.seq),
      options.key,
      asBufferSource(base64DecodeToBytes(options.frame.ct, 'E2EE frame ciphertext is invalid')),
    )
    return decodePlaintext(new Uint8Array(plaintext))
  } catch (error) {
    if (error instanceof E2eeProtocolError) {
      throw error
    }
    throw new E2eeDecryptError()
  }
}

function aesGcmParams(pairId: string, dir: E2eeDirection, seq: number): AesGcmParams {
  return {
    name: 'AES-GCM',
    iv: asBufferSource(deriveE2eeNonce(dir, seq)),
    additionalData: asBufferSource(textEncoder.encode(`${pairId}|${dir}`)),
    tagLength: 128,
  }
}

async function importAesGcmKey(crypto: Pick<Crypto, 'subtle'>, rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', asBufferSource(rawKey), 'AES-GCM', false, ['encrypt', 'decrypt'])
}

function resolveCrypto(crypto?: Pick<Crypto, 'subtle'>): Pick<Crypto, 'subtle'> {
  const candidate = crypto ?? globalThis.crypto
  if (!candidate?.subtle) {
    throw new E2eeProtocolError('WebCrypto subtle is unavailable')
  }
  return candidate
}

function resolveRandomCrypto(
  crypto?: Pick<Crypto, 'subtle'> & Partial<Pick<Crypto, 'getRandomValues'>>,
): Pick<Crypto, 'subtle' | 'getRandomValues'> {
  const candidate = crypto ?? globalThis.crypto
  const randomSource = crypto?.getRandomValues ? crypto : globalThis.crypto
  if (!candidate?.subtle || !randomSource?.getRandomValues) {
    throw new E2eeProtocolError('WebCrypto subtle is unavailable')
  }
  const getRandomValues = randomSource.getRandomValues.bind(randomSource) as Crypto['getRandomValues']
  return {
    subtle: candidate.subtle,
    getRandomValues,
  }
}

function sessionSaltsForRole(
  role: E2eeEndpointRole,
  localSalt: string,
  remoteSalt: string,
): { appSalt: string; relaySalt: string } {
  switch (role) {
    case 'app':
      return { appSalt: localSalt, relaySalt: remoteSalt }
    case 'relay':
      return { appSalt: remoteSalt, relaySalt: localSalt }
  }
}

function sendDirectionForRole(role: E2eeEndpointRole): E2eeDirection {
  switch (role) {
    case 'app':
      return 'a'
    case 'relay':
      return 'r'
  }
}

function encodePlaintext(plaintext: E2eePlaintext): Uint8Array {
  validatePlaintext(plaintext)
  return textEncoder.encode(JSON.stringify(plaintext))
}

function decodePlaintext(bytes: Uint8Array): E2eePlaintext {
  try {
    const parsed = JSON.parse(textDecoder.decode(bytes))
    validatePlaintext(parsed)
    return parsed
  } catch (error) {
    if (error instanceof E2eeProtocolError) {
      throw error
    }
    throw new E2eeDecryptError()
  }
}

function validatePlaintext(value: unknown): asserts value is E2eePlaintext {
  const payload = asRecord(value, 'E2EE plaintext is invalid')
  if (typeof payload.type !== 'string' || !payload.type.trim()) {
    throw new E2eeProtocolError('E2EE plaintext type is invalid')
  }
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new E2eeProtocolError(message)
  }
  return value as Record<string, unknown>
}

function normalizePairId(value: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new E2eeProtocolError('E2EE pairId is invalid')
  }
  return value.trim()
}

function normalizeDirection(value: unknown): E2eeDirection {
  if (value !== 'a' && value !== 'r') {
    throw new E2eeProtocolError('E2EE direction is invalid')
  }
  return value
}

function normalizeSequence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_SEQUENCE) {
    throw new E2eeProtocolError('E2EE sequence is invalid')
  }
  return value
}

function asBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource
}

function normalizeInitialSequence(value: unknown, fallback: number): number {
  if (value === undefined) {
    return fallback
  }
  return normalizeSequence(value)
}

function nextSequence(current: number): number {
  if (current >= MAX_SAFE_SEQUENCE) {
    throw new E2eeProtocolError('E2EE sequence exhausted')
  }
  return current + 1
}

function normalizeCiphertext(value: unknown): string {
  if (typeof value !== 'string') {
    throw new E2eeProtocolError('E2EE frame ciphertext is invalid')
  }
  base64DecodeToBytes(value, 'E2EE frame ciphertext is invalid')
  return value
}

export function normalizeE2eeSalt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new E2eeProtocolError('E2EE salt is invalid')
  }
  return bytesToBase64Url(decodeE2eeSalt(value))
}

export function decodeE2eeSalt(value: string): Uint8Array {
  if (typeof value !== 'string') {
    throw new E2eeProtocolError('E2EE salt is invalid')
  }
  const bytes = base64UrlDecodeToBytes(value.trim(), 'E2EE salt is invalid')
  if (bytes.byteLength !== E2EE_SALT_BYTES) {
    throw new E2eeProtocolError('E2EE salt is invalid')
  }
  return bytes
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const output = new Uint8Array(first.byteLength + second.byteLength)
  output.set(first, 0)
  output.set(second, first.byteLength)
  return output
}

function base64UrlDecodeToBytes(value: string, errorMessage: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
    throw new E2eeProtocolError(errorMessage)
  }
  return base64DecodeToBytes(
    value.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/'),
    errorMessage,
  )
}

function base64DecodeToBytes(value: string, errorMessage: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1) {
    throw new E2eeProtocolError(errorMessage)
  }

  const padded = value.padEnd(value.length + ((4 - (value.length % 4)) % 4), '=')
  try {
    const binary = atob(padded)
    return Uint8Array.from(binary, (char) => char.charCodeAt(0))
  } catch {
    throw new E2eeProtocolError(errorMessage)
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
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
