import { resolveRealtimeEnabled } from './live-transcription.js'
import { loadStoredHubPairing, type HubPairing, type PairingStorage } from './pairing.js'

export const DEFAULT_TTS_ENABLED = true

export interface AppConfig {
  relayUrl: string
  sharedSecret: string
  sessionKey: string
  ttsEnabled: boolean
  realtimeEnabled: boolean
}

export interface PublicOnboardingConfig {
  publicRepoUrl: string
  publicHubUrl: string
}

interface RuntimeConfig {
  relayUrl?: string
  sharedSecret?: string
  sessionKey?: string
  ttsEnabled?: boolean
  realtimeEnabled?: boolean
  publicRepoUrl?: string
  publicHubUrl?: string
}

export type AppConnection =
  | { mode: 'direct'; config: AppConfig; source: 'runtime-config' | 'env' }
  | { mode: 'hub'; pairing: HubPairing; publicConfig: PublicOnboardingConfig; source: 'bridge-storage' }
  | { mode: 'demo'; publicConfig: PublicOnboardingConfig; source: 'demo' }
  | { mode: 'onboarding'; publicConfig: PublicOnboardingConfig; source: 'missing-config' }

export interface AppConfigLoadOptions {
  env?: Record<string, string | undefined>
  fetchConfig?: typeof fetch
}

const DEFAULT_RELAY_URL = 'http://127.0.0.1:8788'
const DEFAULT_SESSION_KEY = 'evenapp:glasses:main'
export const DEFAULT_PUBLIC_REPO_URL = 'https://github.com/MaururuTakumi/openclaw-hud-relay'
export const DEFAULT_PUBLIC_HUB_URL = 'wss://hub.example.com/hub'

export async function loadAppConfig(options: AppConfigLoadOptions = {}): Promise<AppConfig> {
  const runtimeConfig = await loadRuntimeConfig(options.fetchConfig)
  const directConfig = resolveDirectAppConfig(runtimeConfig, resolveViteEnv(options.env))

  if (!directConfig) {
    throw new Error('Set sharedSecret in evenapp.config.json or VITE_EVEN_SHARED_SECRET')
  }

  return directConfig.config
}

export async function loadAppConnection(
  storage: PairingStorage,
  options: AppConfigLoadOptions = {},
): Promise<AppConnection> {
  const viteEnv = resolveViteEnv(options.env)
  const runtimeConfig = await loadRuntimeConfig(options.fetchConfig)
  const directConfig = resolveDirectAppConfig(runtimeConfig, viteEnv)
  const publicConfig = resolvePublicOnboardingConfig(runtimeConfig, viteEnv)

  if (directConfig) {
    return directConfig
  }

  const pairing = await loadStoredHubPairing(storage)
  if (pairing) {
    return {
      mode: 'hub',
      pairing,
      publicConfig,
      source: 'bridge-storage',
    }
  }

  return {
    mode: 'onboarding',
    publicConfig,
    source: 'missing-config',
  }
}

export async function loadRuntimeConfig(fetchConfig: typeof fetch = fetch): Promise<RuntimeConfig> {
  try {
    const response = await fetchConfig('/evenapp.config.json', { cache: 'no-store' })
    if (!response.ok) return {}
    const payload: unknown = await response.json()
    if (!isRecord(payload)) return {}
    return {
      relayUrl: stringValue(payload.relayUrl),
      sharedSecret: stringValue(payload.sharedSecret),
      sessionKey: stringValue(payload.sessionKey),
      ttsEnabled: parseConfigBoolean(payload.ttsEnabled),
      realtimeEnabled: parseConfigBoolean(payload.realtimeEnabled),
      publicRepoUrl: stringValue(payload.publicRepoUrl),
      publicHubUrl: stringValue(payload.publicHubUrl),
    }
  } catch {
    return {}
  }
}

export function resolveTtsEnabled(runtimeValue: unknown, envValue: unknown): boolean {
  return parseConfigBoolean(runtimeValue) ?? parseConfigBoolean(envValue) ?? DEFAULT_TTS_ENABLED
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

export function normalizeRelayUrl(relayUrl: string): string {
  try {
    const parsed = new URL(relayUrl)
    return parsed.toString().replace(/\/$/, '')
  } catch {
    throw new Error('Relay URL is invalid')
  }
}

export function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function resolveDirectAppConfig(
  runtimeConfig: RuntimeConfig,
  viteEnv: Record<string, string | undefined>,
): Extract<AppConnection, { mode: 'direct' }> | null {
  const hasRuntimeSecret = firstNonEmpty(runtimeConfig.sharedSecret) !== ''
  const sharedSecret = firstNonEmpty(runtimeConfig.sharedSecret, viteEnv.VITE_EVEN_SHARED_SECRET)
  if (!sharedSecret) return null

  return {
    mode: 'direct',
    source: hasRuntimeSecret ? 'runtime-config' : 'env',
    config: {
      relayUrl: normalizeRelayUrl(
        firstNonEmpty(runtimeConfig.relayUrl, viteEnv.VITE_EVEN_RELAY_URL, DEFAULT_RELAY_URL),
      ),
      sharedSecret,
      sessionKey: firstNonEmpty(runtimeConfig.sessionKey, viteEnv.VITE_EVEN_SESSION_KEY, DEFAULT_SESSION_KEY),
      ttsEnabled: resolveTtsEnabled(runtimeConfig.ttsEnabled, viteEnv.VITE_EVEN_TTS_ENABLED),
      realtimeEnabled: resolveRealtimeEnabled(runtimeConfig.realtimeEnabled ?? viteEnv.VITE_EVEN_REALTIME_ENABLED),
    },
  }
}

function resolvePublicOnboardingConfig(
  runtimeConfig: RuntimeConfig,
  viteEnv: Record<string, string | undefined>,
): PublicOnboardingConfig {
  return {
    publicRepoUrl: firstNonEmpty(
      runtimeConfig.publicRepoUrl,
      viteEnv.VITE_EVEN_PUBLIC_REPO_URL,
      DEFAULT_PUBLIC_REPO_URL,
    ),
    publicHubUrl: firstNonEmpty(
      runtimeConfig.publicHubUrl,
      viteEnv.VITE_EVEN_PUBLIC_HUB_URL,
      DEFAULT_PUBLIC_HUB_URL,
    ),
  }
}

function resolveViteEnv(env: Record<string, string | undefined> | undefined): Record<string, string | undefined> {
  return env ?? ((import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {})
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
