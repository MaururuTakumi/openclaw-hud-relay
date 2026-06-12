import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { createDirectApiTransport, type AppApiTransport } from './api-client'
import {
  DEFAULT_PUBLIC_HUB_URL,
  DEFAULT_PUBLIC_REPO_URL,
  loadAppConnection,
  type AppConfig,
  type AppConnection,
  type PublicOnboardingConfig,
} from './app-config'
import { createHubApiTransport } from './hub-transport.js'
import {
  createLiveTranscription,
  type LiveTranscriptionHandle,
} from './live-transcription'
import { createDemoApiTransport } from './demo-transport.js'
import {
  renderDemoSettings,
  renderDirectStatus,
  renderHubSettings,
  renderOnboarding,
} from './onboarding-ui.js'
import {
  clearHubPairing,
  parseHubPairingString,
  saveHubPairing,
  verifyHubPairingMock,
} from './pairing.js'
import { MultiSegmentRecordingSession } from './recording-session'
import {
  buildScreen,
  buildFooter,
  buildLogContent,
  buildTitle,
  initialTerminalLogState,
  reduceTerminalLog,
  shouldSendScreen,
  splitHudPages,
  type ChatTurn,
  type TerminalLogState,
} from './terminal-layout'
import {
  TtsPlaybackController,
} from './tts-client'
import {
  clearDraft,
  createEmptyDraft,
  hasDraftText,
  markDraftSegmentPending,
  markTurnAskFailed,
  markTurnReply,
  promoteDraftToTurn,
  rejectDraftSegment,
  replaceDraftText,
  resolveDraftSegment,
  shouldStartDraftTranscription,
  type DraftState,
} from './turn-state.js'

type EventEnvelope = {
  eventType?: OsEventTypeList
}

declare const __APP_VERSION__: string

const MAIN_CONTAINER_ID = 1
const DISPLAY_WIDTH = 576
const DISPLAY_HEIGHT = 288
const CLICK_COOLDOWN_MS = 300
const APP_VERSION = __APP_VERSION__
const FOOTER_HINT = '[Tap=録音 / 2タップ=送信]'
const DRAFT_HINT = '[送信前] Tap=続けて録音 / 2タップ=送信'
const STATUS_SPINNER = ['|', '/', '-', '\\']
const MAX_SEGMENT_MS = 30_000
const DEMO_AUDIO_MARKER = new Uint8Array([1, 0])

let appConfig: AppConfig | null = null
let appConnection: AppConnection | null = null
let appTransport: AppApiTransport | null = null
let isSending = false
let maxRecordingTimer: number | undefined
let statusTimer: number | undefined
let statusStartedAt = 0
let statusFrame = 0
let statusToken = 0
let activeRequestAbort: AbortController | null = null
let draftTranscribeAbort: AbortController | null = null
let liveTranscription: LiveTranscriptionHandle | null = null
let liveFallbackActive = false
let logState: TerminalLogState = initialTerminalLogState([''])
let lastSentScreen: string | undefined
let chatTurns: ChatTurn[] = []
let draft: DraftState = createEmptyDraft()
let draftTranscribeRequestId = 0
let pendingInput = ''
let footerStatus = '/ Starting'
let footerHint = FOOTER_HINT
let unsubscribe: (() => void) | null = null
let lastClickAt = 0

const ttsPlayback = new TtsPlaybackController()
const recordingSession = new MultiSegmentRecordingSession()
const bridge = await waitForEvenAppBridge()
const appRoot = document.querySelector<HTMLElement>('#app')
const initialScreen = currentScreen()
lastSentScreen = initialScreen

const startUpResult = await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [
      new TextContainerProperty({
        xPosition: 0,
        yPosition: 0,
        width: DISPLAY_WIDTH,
        height: DISPLAY_HEIGHT,
        borderWidth: 1,
        borderColor: 13,
        paddingLength: 4,
        containerID: MAIN_CONTAINER_ID,
        containerName: 'main',
        content: initialScreen,
        isEventCapture: 1,
      }),
    ],
  }),
)

if (startUpResult !== 0) {
  throw new Error(`createStartUpPageContainer failed: ${startUpResult}`)
}

unsubscribe = bridge.onEvenHubEvent((event) => {
  void handleEvenHubEvent(event)
})

window.addEventListener('beforeunload', () => {
  void teardownRuntime()
})

try {
  appConnection = await loadAppConnection(bridge)
  if (appConnection.mode === 'onboarding' && new URLSearchParams(window.location.search).has('demo')) {
    await startDemoMode()
  } else {
    await applyAppConnection(appConnection)
  }
} catch (error) {
  await showError(publicErrorMessage(error))
}

async function handleEvenHubEvent(event: EvenHubEvent): Promise<void> {
  if (event.audioEvent?.audioPcm) {
    await handleAudioPcm(event.audioEvent.audioPcm)
  }

  const eventTypes = [
    typeFromEnvelope(event.sysEvent),
    typeFromEnvelope(event.textEvent),
    typeFromEnvelope(event.listEvent),
  ].filter((value): value is OsEventTypeList => value !== undefined)

  if (
    eventTypes.includes(OsEventTypeList.SYSTEM_EXIT_EVENT)
    || eventTypes.includes(OsEventTypeList.ABNORMAL_EXIT_EVENT)
  ) {
    await teardownRuntime()
    return
  }

  if (eventTypes.includes(OsEventTypeList.DOUBLE_CLICK_EVENT)) {
    await handleDoubleTap()
    return
  }

  if (eventTypes.includes(OsEventTypeList.SCROLL_TOP_EVENT)) {
    await movePage(-1)
    return
  }

  if (eventTypes.includes(OsEventTypeList.SCROLL_BOTTOM_EVENT)) {
    await movePage(1)
    return
  }

  if (eventTypes.includes(OsEventTypeList.CLICK_EVENT)) {
    await handleSingleTap()
  }
}

function typeFromEnvelope(envelope: EventEnvelope | undefined): OsEventTypeList | undefined {
  if (!envelope) return undefined
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

async function handleSingleTap(): Promise<void> {
  const now = performance.now()
  if (now - lastClickAt < CLICK_COOLDOWN_MS) return
  lastClickAt = now

  if (isSending) return

  if (recordingSession.isRecording) {
    await pauseRecording()
    return
  }

  if (recordingSession.isPaused) {
    await resumeRecording()
    return
  }

  if (!appTransport) {
    await showError(missingRuntimeMessage())
    return
  }

  await startRecording()
}

async function handleDoubleTap(): Promise<void> {
  if (isSending) return
  await sendBufferedRecording()
}

async function startRecording(): Promise<void> {
  if (recordingSession.state !== 'idle' || isSending) return

  try {
    ttsPlayback.stop()
    cancelBackgroundDraftTranscribe()
    recordingSession.startFresh()
    draft = clearDraft()
    syncPendingInputFromDraft()
    liveFallbackActive = false
    const liveReady = await startLiveTranscription()
    const opened = isDemoMode() ? true : await bridge.audioControl(true)
    if (!opened) {
      throw new Error('Microphone failed to start')
    }
    appendDemoAudioMarker()

    maxRecordingTimer = window.setTimeout(() => {
      void pauseRecording()
    }, MAX_SEGMENT_MS)
    startStatusIndicator(liveReady ? 'REC' : 'REC 通常', '[Tap=停止 / 2タップ=送信]')
  } catch (error) {
    recordingSession.clear()
    closeLiveTranscription()
    await stopAudioCapture()
    await showError(publicErrorMessage(error))
  }
}

async function resumeRecording(): Promise<void> {
  if (!recordingSession.isPaused || isSending) return

  try {
    cancelBackgroundDraftTranscribe()
    const opened = isDemoMode() ? true : await bridge.audioControl(true)
    if (!opened) {
      throw new Error('Microphone failed to start')
    }

    recordingSession.resume()
    appendDemoAudioMarker()
    maxRecordingTimer = window.setTimeout(() => {
      void pauseRecording()
    }, MAX_SEGMENT_MS)
    startStatusIndicator('REC', '[Tap=停止 / 2タップ=送信]')
  } catch (error) {
    await stopAudioCapture()
    await showError(publicErrorMessage(error))
  }
}

async function handleAudioPcm(pcm: Uint8Array): Promise<void> {
  if (isSending) return

  recordingSession.append(pcm)
  if (liveTranscription && !liveTranscription.sendAudio(pcm)) {
    markLiveFallback()
  }
}

async function pauseRecording(options: { render?: boolean; backgroundTranscribe?: boolean } = {}): Promise<void> {
  if (!recordingSession.isRecording) return

  recordingSession.pause()
  clearMaxRecordingTimer()
  stopStatusIndicator()

  await stopAudioCapture()

  if (options.render === false) return
  await showDraftBeforeSend()
  if (options.backgroundTranscribe !== false && shouldStartDraftTranscription({
    draft,
    hasBufferedAudio: recordingSession.hasBufferedAudio,
    liveTranscriptionActive: liveTranscription !== null,
    liveFallbackActive,
  })) {
    startBackgroundDraftTranscribe()
  }
}

async function sendBufferedRecording(): Promise<void> {
  if (isSending) return
  isSending = true
  let turnIndex: number | null = null

  try {
    if (recordingSession.isRecording) {
      await pauseRecording({ render: false, backgroundTranscribe: false })
    }

    if (!appTransport) {
      await showError(missingRuntimeMessage())
      return
    }

    cancelBackgroundDraftTranscribe()
    const draftTranscript = draft.text.trim()
    const liveFinal = draftTranscript ? '' : await stopLiveTranscription()
    if (draftTranscript) {
      closeLiveTranscription()
    }

    const pcm = recordingSession.consume()
    if (pcm.byteLength === 0 && !liveFinal && !draftTranscript) {
      draft = clearDraft()
      syncPendingInputFromDraft()
      await updateLogFromTurns()
      await showNotice('入力がありません')
      return
    }

    const controller = new AbortController()
    activeRequestAbort = controller
    let transcript = draftTranscript || liveFinal
    if (!transcript) {
      startStatusIndicator('聞き取り中', FOOTER_HINT)
      transcript = await requireTransport().transcribePcm(pcm, controller.signal)
    }

    draft = replaceDraftText(draft, transcript)
    const promoted = promoteDraftToTurn(chatTurns, draft)
    chatTurns = promoted.turns
    turnIndex = promoted.turnIndex
    draft = promoted.draft
    if (turnIndex === null) {
      throw new Error('入力がありません')
    }
    syncPendingInputFromDraft()
    await updateLogFromTurns()

    startStatusIndicator('考え中', FOOTER_HINT)

    const askPayload = await requireTransport().askOpenClaw(transcript, controller.signal)
    const replyText = relayReplyText(askPayload)

    chatTurns = markTurnReply(chatTurns, turnIndex, replyText)
    stopStatusIndicator()
    footerStatus = '/ Waiting input'
    footerHint = FOOTER_HINT
    await updateLogFromTurns()
    void ttsPlayback.play(askPayload, { enabled: appConfig?.ttsEnabled ?? false })
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) {
      const message = publicErrorMessage(error)
      stopStatusIndicator()
      if (turnIndex !== null) {
        chatTurns = markTurnAskFailed(chatTurns, turnIndex, message)
        footerStatus = `/ Error: ${message}`
        footerHint = FOOTER_HINT
        await updateLogFromTurns()
      } else if (message.includes('音声を認識')) {
        draft = clearDraft()
        syncPendingInputFromDraft()
        await updateLogFromTurns()
        await showNotice(message)
      } else {
        draft = clearDraft()
        syncPendingInputFromDraft()
        await updateLogFromTurns()
        await showError(message)
      }
    }
  } finally {
    stopStatusIndicator()
    activeRequestAbort = null
    isSending = false
  }
}

async function startLiveTranscription(): Promise<boolean> {
  if (liveTranscription) return false

  const callbacks = {
    onPartial: (text: string) => {
      void applyLivePartial(text)
    },
    onFinal: (text: string) => {
      void applyLivePartial(text)
    },
    onError: () => {
      markLiveFallback()
    },
  }
  let client: LiveTranscriptionHandle | null = null

  if (appConnection?.mode === 'direct') {
    const config = appConnection.config
    if (!config.realtimeEnabled) return false
    client = createLiveTranscription({
      relayUrl: config.relayUrl,
      secret: config.sharedSecret,
      sessionKey: config.sessionKey,
      realtimeEnabled: config.realtimeEnabled,
      ...callbacks,
    })
  } else if (appConnection?.mode === 'hub') {
    client = appTransport?.createLiveTranscription?.(callbacks) ?? null
  }

  if (!client) return false
  liveTranscription = client

  const ready = await client.start()
  if (!ready) {
    markLiveFallback()
    return false
  }

  return true
}

async function applyLivePartial(text: string): Promise<void> {
  const transcript = text.trim()
  if (!transcript || transcript === draft.text.trim()) return
  draft = replaceDraftText(draft, transcript)
  syncPendingInputFromDraft()
  await updateLogFromTurns()
}

async function stopLiveTranscription(): Promise<string> {
  const client = liveTranscription
  liveTranscription = null
  if (!client || liveFallbackActive) return ''

  const transcript = (await client.stop())?.trim() ?? ''
  client.close()
  return transcript
}

function closeLiveTranscription(): void {
  const client = liveTranscription
  liveTranscription = null
  client?.close()
}

function markLiveFallback(): void {
  liveFallbackActive = true
  closeLiveTranscription()
}

function relayReplyText(payload: Record<string, unknown>): string {
  const replyText = typeof payload.replyText === 'string' ? payload.replyText : ''
  if (!replyText.trim()) {
    throw new Error('Relay response did not include replyText')
  }
  return replyText
}

async function teardownRuntime(): Promise<void> {
  activeRequestAbort?.abort()
  appTransport?.close?.()
  appTransport = null
  cancelBackgroundDraftTranscribe()
  ttsPlayback.stop()
  closeLiveTranscription()
  clearMaxRecordingTimer()
  stopStatusIndicator()
  draft = clearDraft()
  syncPendingInputFromDraft()
  recordingSession.clear()
  await stopAudioCapture()
  unsubscribe?.()
  unsubscribe = null
}

async function stopAudioCapture(): Promise<void> {
  if (isDemoMode()) return
  try {
    await bridge.audioControl(false)
  } catch (error) {
    console.warn('audioControl(false) failed', error)
  }
}

function clearMaxRecordingTimer(): void {
  if (maxRecordingTimer === undefined) return
  window.clearTimeout(maxRecordingTimer)
  maxRecordingTimer = undefined
}

async function showIdle(): Promise<void> {
  footerStatus = '/ Waiting input'
  footerHint = FOOTER_HINT
  await renderScreen()
}

async function showSetupRequired(): Promise<void> {
  footerStatus = '/ Complete setup on phone'
  footerHint = '[Open phone app]'
  await renderScreen()
}

async function showHubPairingReady(): Promise<void> {
  footerStatus = '/ Hub pairing saved'
  footerHint = FOOTER_HINT
  await renderScreen()
}

async function showError(message: string): Promise<void> {
  footerStatus = `/ Error: ${message}`
  footerHint = FOOTER_HINT
  await renderScreen()
}

async function showNotice(message: string): Promise<void> {
  footerStatus = `/ ${message}`
  footerHint = FOOTER_HINT
  await renderScreen()
}

async function showDraftBeforeSend(): Promise<void> {
  syncPendingInputFromDraft()

  if (hasDraftText(draft)) {
    footerStatus = '/ [送信前]'
    footerHint = DRAFT_HINT
    await updateLogFromTurns()
    return
  }

  if (recordingSession.hasBufferedAudio) {
    footerStatus = '/ 聞き取り中...'
    footerHint = DRAFT_HINT
    await updateLogFromTurns()
    return
  }

  footerStatus = '/ 入力がありません'
  footerHint = FOOTER_HINT
  await updateLogFromTurns()
}

function startBackgroundDraftTranscribe(): void {
  const transport = appTransport
  if (!transport || !recordingSession.hasBufferedAudio) return

  const pcm = recordingSession.snapshot()
  if (pcm.byteLength === 0) return

  cancelBackgroundDraftTranscribe()
  const requestId = draftTranscribeRequestId + 1
  draftTranscribeRequestId = requestId
  const controller = new AbortController()
  draftTranscribeAbort = controller
  draft = markDraftSegmentPending(draft)

  void (async () => {
    try {
      const transcript = await transport.transcribePcm(pcm, controller.signal)
      if (!isCurrentDraftTranscribe(requestId, controller)) return

      draft = resolveDraftSegment(draft, transcript, 'replace')
      syncPendingInputFromDraft()
      footerStatus = '/ [送信前]'
      footerHint = DRAFT_HINT
      await updateLogFromTurns()
    } catch (error) {
      if (controller.signal.aborted || !isCurrentDraftTranscribe(requestId, controller)) return

      draft = rejectDraftSegment(draft)
      syncPendingInputFromDraft()
      if (hasDraftText(draft)) {
        footerStatus = '/ [送信前]'
        footerHint = DRAFT_HINT
      } else {
        footerStatus = '/ 音声を認識できませんでした。Tapで録り直し'
        footerHint = DRAFT_HINT
      }
      await updateLogFromTurns()
    } finally {
      if (isCurrentDraftTranscribe(requestId, controller)) {
        draftTranscribeAbort = null
      }
    }
  })()
}

function cancelBackgroundDraftTranscribe(): void {
  draftTranscribeRequestId += 1
  draftTranscribeAbort?.abort()
  draftTranscribeAbort = null
  if (draft.pendingSegments > 0) {
    draft = {
      ...draft,
      pendingSegments: 0,
    }
  }
}

function isCurrentDraftTranscribe(requestId: number, controller: AbortController): boolean {
  return requestId === draftTranscribeRequestId
    && draftTranscribeAbort === controller
    && !controller.signal.aborted
}

function syncPendingInputFromDraft(): void {
  pendingInput = draft.text
}

function startStatusIndicator(label: string, hint: string): void {
  stopStatusIndicator()
  footerHint = hint
  statusStartedAt = performance.now()
  statusFrame = 0
  const token = statusToken

  const render = (): void => {
    const elapsedSeconds = Math.max(0, Math.floor((performance.now() - statusStartedAt) / 1000))
    const spinner = STATUS_SPINNER[statusFrame % STATUS_SPINNER.length]
    statusFrame += 1
    footerStatus = `/ [${label} ${elapsedSeconds}s] ${spinner}`
    void renderScreen(token, 'status')
  }

  render()
  statusTimer = window.setInterval(render, 1_000)
}

function stopStatusIndicator(): void {
  statusToken += 1
  if (statusTimer === undefined) return
  window.clearInterval(statusTimer)
  statusTimer = undefined
}

async function movePage(delta: number): Promise<void> {
  const previousPageIndex = logState.pageIndex
  const nextState = reduceTerminalLog(logState, {
    type: delta < 0 ? 'SCROLL_TOP' : 'SCROLL_BOTTOM',
  })
  if (nextState.pageIndex === previousPageIndex) return

  logState = nextState
  await renderScreen()
}

async function updateLogFromTurns(): Promise<void> {
  const content = buildLogContent({
    turns: chatTurns,
    pendingInput,
  })
  logState = reduceTerminalLog(logState, {
    type: 'CONTENT_UPDATE',
    pages: splitHudPages(content),
  })
  await renderScreen()
}

async function renderScreen(token = statusToken, updateKind: 'content' | 'status' | 'page' = 'content'): Promise<void> {
  if (token !== statusToken) return
  const screen = currentScreen()
  if (!shouldSendScreen(lastSentScreen, screen, {
    followTail: logState.followTail,
    updateKind,
  })) return

  await upgradeTextContainer(MAIN_CONTAINER_ID, 'main', screen)
  lastSentScreen = screen
}

async function upgradeTextContainer(containerID: number, containerName: string, content: string): Promise<void> {
  await bridge.textContainerUpgrade(
    new TextContainerUpgrade({
      containerID,
      containerName,
      content,
      contentOffset: 0,
      contentLength: Array.from(content).length,
    }),
  )
}

function currentScreen(): string {
  return buildScreen(
    buildTitle(APP_VERSION, {
      pageIndex: logState.pageIndex,
      totalPages: logState.pages.length,
    }),
    currentLogPage(),
    buildFooter(footerStatus, footerHint, logState.hasNewContent, undefined, isDemoMode() ? 'DEMO' : undefined),
  )
}

function currentLogPage(): string {
  return logState.pages[logState.pageIndex] ?? ''
}

function publicErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 180)
  }
  return 'Request failed'
}

async function applyAppConnection(connection: AppConnection): Promise<void> {
  appConnection = connection
  appTransport?.close?.()
  appTransport = null

  if (connection.mode === 'direct') {
    appConfig = connection.config
    appTransport = createDirectApiTransport(connection.config)
    renderPhoneDirectStatus(connection)
    await showIdle()
    return
  }

  appConfig = null
  if (connection.mode === 'hub') {
    appTransport = createHubApiTransport({ pairing: connection.pairing })
    renderPhoneHubSettings(connection)
    await showHubPairingReady()
    return
  }

  if (connection.mode === 'demo') {
    appTransport = createDemoApiTransport()
    renderPhoneDemoSettings()
    await showDemoReady()
    return
  }

  renderPhoneOnboarding()
  await showSetupRequired()
}

function renderPhoneDirectStatus(connection: Extract<AppConnection, { mode: 'direct' }>): void {
  if (!appRoot) return
  renderDirectStatus(appRoot, {
    relayUrl: connection.config.relayUrl,
    source: connection.source,
  })
}

function renderPhoneOnboarding(): void {
  if (!appRoot) return
  renderOnboarding(appRoot, {
    setupPrompt: setupPromptConfigFromPublic(currentPublicConfig()),
    onPair: pairFromInput,
    onClear: clearPairing,
    onDemo: startDemoMode,
  })
}

function renderPhoneHubSettings(connection: Extract<AppConnection, { mode: 'hub' }>): void {
  if (!appRoot) return
  renderHubSettings(appRoot, connection.pairing, {
    setupPrompt: setupPromptConfigFromPublic(connection.publicConfig),
    onPair: pairFromInput,
    onClear: clearPairing,
  })
}

function renderPhoneDemoSettings(): void {
  if (!appRoot) return
  renderDemoSettings(appRoot, {
    onExitDemo: exitDemoMode,
  })
}

async function pairFromInput(input: string): Promise<void> {
  const pairing = parseHubPairingString(input)
  await verifyHubPairingMock(pairing)
  await saveHubPairing(bridge, pairing)
  await applyAppConnection({
    mode: 'hub',
    pairing,
    publicConfig: currentPublicConfig(),
    source: 'bridge-storage',
  })
}

async function clearPairing(): Promise<void> {
  await clearHubPairing(bridge)
  await applyAppConnection({
    mode: 'onboarding',
    publicConfig: currentPublicConfig(),
    source: 'missing-config',
  })
}

async function startDemoMode(): Promise<void> {
  await resetConversationRuntime()
  await applyAppConnection({
    mode: 'demo',
    publicConfig: currentPublicConfig(),
    source: 'demo',
  })
}

async function exitDemoMode(): Promise<void> {
  const publicConfig = currentPublicConfig()
  await resetConversationRuntime()
  await applyAppConnection({
    mode: 'onboarding',
    publicConfig,
    source: 'missing-config',
  })
}

function currentPublicConfig(): PublicOnboardingConfig {
  if (appConnection?.mode === 'hub' || appConnection?.mode === 'onboarding' || appConnection?.mode === 'demo') {
    return appConnection.publicConfig
  }
  return {
    publicRepoUrl: DEFAULT_PUBLIC_REPO_URL,
    publicHubUrl: DEFAULT_PUBLIC_HUB_URL,
  }
}

function setupPromptConfigFromPublic(publicConfig: PublicOnboardingConfig): { repoUrl: string; hubUrl: string } {
  return {
    repoUrl: publicConfig.publicRepoUrl,
    hubUrl: publicConfig.publicHubUrl,
  }
}

function missingRuntimeMessage(): string {
  if (appConnection?.mode === 'hub') {
    return 'Hub transport is not ready'
  }
  return 'Complete setup on phone'
}

function requireTransport(): AppApiTransport {
  if (!appTransport) {
    throw new Error(missingRuntimeMessage())
  }
  return appTransport
}

async function showDemoReady(): Promise<void> {
  footerStatus = '/ Demo ready'
  footerHint = FOOTER_HINT
  await renderScreen()
}

async function resetConversationRuntime(): Promise<void> {
  activeRequestAbort?.abort()
  activeRequestAbort = null
  cancelBackgroundDraftTranscribe()
  ttsPlayback.stop()
  closeLiveTranscription()
  clearMaxRecordingTimer()
  stopStatusIndicator()
  draft = clearDraft()
  syncPendingInputFromDraft()
  recordingSession.clear()
  chatTurns = []
  logState = initialTerminalLogState([''])
  lastSentScreen = undefined
  await stopAudioCapture()
}

function appendDemoAudioMarker(): void {
  if (!isDemoMode()) return
  recordingSession.append(DEMO_AUDIO_MARKER)
}

function isDemoMode(): boolean {
  return appConnection?.mode === 'demo'
}
