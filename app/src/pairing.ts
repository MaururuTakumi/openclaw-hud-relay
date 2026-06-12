import { normalizeE2eKey as normalizeE2eKeyMaterial } from '../../shared/e2ee.js'

export const HUB_PAIRING_STORAGE_KEY = 'openclaw-hud:pairing:v2'

export interface HubPairing {
  v: 2
  hubUrl: string
  pairId: string
  e2eKey: string
  label?: string
}

export interface PairingStorage {
  getLocalStorage(key: string): Promise<string>
  setLocalStorage(key: string, value: string): Promise<boolean>
}

export interface MockPairingVerification {
  ok: true
  mode: 'mock'
}

export function parseHubPairingString(input: string): HubPairing {
  const trimmed = input.trim()
  if (!trimmed) {
    throw new Error('Pairing string is required')
  }

  const payload = parseJsonRecord(base64UrlDecodeToString(trimmed))
  return validateHubPairingPayload(payload)
}

export function serializeHubPairing(pairing: HubPairing): string {
  return JSON.stringify({
    v: 2,
    hubUrl: pairing.hubUrl,
    pairId: pairing.pairId,
    e2eKey: pairing.e2eKey,
    ...(pairing.label ? { label: pairing.label } : {}),
  })
}

export function parseStoredHubPairing(input: string): HubPairing | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  try {
    return validateHubPairingPayload(parseJsonRecord(trimmed))
  } catch {
    return null
  }
}

export async function loadStoredHubPairing(storage: PairingStorage): Promise<HubPairing | null> {
  try {
    return parseStoredHubPairing(await storage.getLocalStorage(HUB_PAIRING_STORAGE_KEY))
  } catch {
    return null
  }
}

export async function saveHubPairing(storage: PairingStorage, pairing: HubPairing): Promise<void> {
  const saved = await storage.setLocalStorage(HUB_PAIRING_STORAGE_KEY, serializeHubPairing(pairing))
  if (!saved) {
    throw new Error('Pairing could not be saved')
  }
}

export async function clearHubPairing(storage: PairingStorage): Promise<void> {
  const saved = await storage.setLocalStorage(HUB_PAIRING_STORAGE_KEY, '')
  if (!saved) {
    throw new Error('Pairing could not be cleared')
  }
}

export async function verifyHubPairingMock(_pairing: HubPairing): Promise<MockPairingVerification> {
  return { ok: true, mode: 'mock' }
}

export function hubPairingDisplayLabel(pairing: HubPairing): string {
  const url = new URL(pairing.hubUrl)
  const label = pairing.label?.trim()
  return label ? `${label} (${url.host})` : url.host
}

function validateHubPairingPayload(payload: Record<string, unknown>): HubPairing {
  if (payload.v !== 2) {
    throw new Error('Pairing version is not supported')
  }

  const hubUrl = normalizeHubUrl(payload.hubUrl)
  const pairId = normalizePairId(payload.pairId)
  const e2eKey = normalizeE2eKey(payload.e2eKey)
  const label = normalizeLabel(payload.label)

  return {
    v: 2,
    hubUrl,
    pairId,
    e2eKey,
    ...(label ? { label } : {}),
  }
}

function normalizeHubUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Pairing hubUrl is missing')
  }

  let parsed: URL
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new Error('Pairing hubUrl is invalid')
  }

  if (!['https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error('Pairing hubUrl must use https, ws, or wss')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Pairing hubUrl cannot contain credentials')
  }

  parsed.hash = ''
  return parsed.toString().replace(/\/$/, '')
}

function normalizePairId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Pairing pairId is missing')
  }

  const pairId = value.trim()
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(pairId)) {
    throw new Error('Pairing pairId is invalid')
  }
  return pairId
}

function normalizeE2eKey(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Pairing e2eKey is missing')
  }

  try {
    return normalizeE2eKeyMaterial(value)
  } catch {
    throw new Error('Pairing e2eKey is invalid')
  }
}

function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const label = value.trim()
  return label ? Array.from(label).slice(0, 80).join('') : undefined
}

function parseJsonRecord(json: string): Record<string, unknown> {
  let payload: unknown
  try {
    payload = JSON.parse(json)
  } catch {
    throw new Error('Pairing string is not valid JSON')
  }

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Pairing payload is invalid')
  }
  return payload as Record<string, unknown>
}

function base64UrlDecodeToString(input: string): string {
  return new TextDecoder().decode(base64UrlDecodeToBytes(input))
}

function base64UrlDecodeToBytes(input: string): Uint8Array {
  const normalized = input.trim()
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(normalized)) {
    throw new Error('Pairing string is not valid base64url')
  }

  const base64 = normalized
    .replace(/=+$/, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=')

  try {
    const binary = atob(padded)
    return Uint8Array.from(binary, (char) => char.charCodeAt(0))
  } catch {
    throw new Error('Pairing string is not valid base64url')
  }
}
