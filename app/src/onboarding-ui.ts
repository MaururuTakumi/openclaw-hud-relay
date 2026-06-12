import { hubPairingDisplayLabel, type HubPairing } from './pairing.js'
import { buildSetupPrompt } from './setup-prompt.js'

export type OnboardingLanguage = 'en' | 'ja'

export interface SetupPromptConfig {
  repoUrl: string
  hubUrl: string
}

export interface OnboardingUiOptions {
  setupPrompt: SetupPromptConfig
  onPair(pairingString: string): Promise<void>
  onClear(): Promise<void>
  onDemo?(): Promise<void>
}

export interface DemoSettingsOptions {
  onExitDemo(): Promise<void>
}

export interface DirectStatusOptions {
  relayUrl: string
  source: string
}

export function renderDirectStatus(root: HTMLElement, options: DirectStatusOptions): void {
  root.replaceChildren()
  const section = createElement('section', 'panel')
  section.append(
    createElement('p', 'eyebrow', 'Development direct config'),
    createElement('h1', undefined, 'OpenClaw HUD'),
    createElement('p', 'muted', `Relay: ${redactUrl(options.relayUrl)}`),
    createElement('p', 'muted', `Source: ${options.source}`),
    createElement('p', 'muted', 'Bundled config is active. Pairing onboarding is bypassed.'),
  )
  root.append(section)
}

export function renderOnboarding(root: HTMLElement, options: OnboardingUiOptions): void {
  renderPairingForm(root, options, { mode: 'onboarding', language: 'ja' })
}

export function renderHubSettings(root: HTMLElement, pairing: HubPairing, options: OnboardingUiOptions): void {
  root.replaceChildren()
  const section = createElement('section', 'panel')
  section.append(
    createElement('p', 'eyebrow', 'Connected'),
    createElement('h1', undefined, 'OpenClaw HUD'),
    createElement('p', 'muted', hubPairingDisplayLabel(pairing)),
    createElement('p', 'muted', `Pair: ${redactPairId(pairing.pairId)}`),
  )

  const actions = createElement('div', 'actions')
  const repairButton = button('Re-pair')
  repairButton.addEventListener('click', () => {
    renderPairingForm(root, options, { mode: 'settings', language: 'ja', pairing })
  })
  const clearButton = button('Clear pairing', 'secondary')
  clearButton.addEventListener('click', () => {
    void runButtonTask(clearButton, async () => {
      await options.onClear()
    })
  })
  actions.append(repairButton, clearButton)
  section.append(actions)
  root.append(section)
}

export function renderDemoSettings(root: HTMLElement, options: DemoSettingsOptions): void {
  root.replaceChildren()
  const section = createElement('section', 'panel')
  section.append(
    createElement('p', 'eyebrow', 'Demo'),
    createElement('h1', undefined, 'OpenClaw HUD'),
    createElement('p', 'muted', 'Demo mode is active. Pairing is not saved.'),
  )

  const actions = createElement('div', 'actions')
  const exitButton = button('Exit demo', 'secondary')
  exitButton.addEventListener('click', () => {
    void runButtonTask(exitButton, async () => {
      await options.onExitDemo()
    })
  })
  actions.append(exitButton)
  section.append(actions)
  root.append(section)
}

function renderPairingForm(
  root: HTMLElement,
  options: OnboardingUiOptions,
  state: { mode: 'onboarding' | 'settings'; language: OnboardingLanguage; pairing?: HubPairing },
): void {
  root.replaceChildren()
  const section = createElement('section', 'panel')
  const title = state.mode === 'settings' ? 'Pair another agent' : 'OpenClaw HUD'
  const prompt = buildSetupPrompt(state.language, {
    repoUrl: options.setupPrompt.repoUrl,
    hubUrl: options.setupPrompt.hubUrl,
  })

  const languageRow = createElement('div', 'segmented')
  for (const language of ['ja', 'en'] as const) {
    const item = button(language.toUpperCase(), state.language === language ? 'selected' : 'secondary')
    item.addEventListener('click', () => {
      renderPairingForm(root, options, { ...state, language })
    })
    languageRow.append(item)
  }

  const promptArea = document.createElement('textarea')
  promptArea.readOnly = true
  promptArea.value = prompt
  promptArea.rows = 7

  const copyButton = button('Copy prompt')
  copyButton.addEventListener('click', () => {
    void runButtonTask(copyButton, async () => {
      await copyText(prompt)
    }, 'Copied')
  })

  const pairingInput = document.createElement('textarea')
  pairingInput.placeholder = 'Paste v2 pairing string'
  pairingInput.rows = 4
  pairingInput.autocomplete = 'off'
  pairingInput.spellcheck = false

  const status = createElement('p', 'status')
  const connectButton = button(state.mode === 'settings' ? 'Save new pairing' : 'Connect')
  connectButton.addEventListener('click', () => {
    void runButtonTask(connectButton, async () => {
      status.textContent = ''
      await options.onPair(pairingInput.value)
    }).catch((error: unknown) => {
      status.textContent = publicUiError(error)
    })
  })

  section.append(
    createElement('p', 'eyebrow', state.mode === 'settings' ? 'Settings' : 'Setup'),
    createElement('h1', undefined, title),
    languageRow,
    createElement('label', undefined, 'Setup prompt'),
    promptArea,
    copyButton,
    createElement('label', undefined, 'Pairing string'),
    pairingInput,
  )

  const actions = createElement('div', 'actions')
  actions.append(connectButton)
  if (state.mode === 'onboarding' && options.onDemo) {
    const demoButton = button('Try demo / デモを試す', 'secondary')
    demoButton.addEventListener('click', () => {
      void runButtonTask(demoButton, async () => {
        await options.onDemo?.()
      })
    })
    actions.append(demoButton)
  }
  if (state.pairing) {
    const cancelButton = button('Cancel', 'secondary')
    cancelButton.addEventListener('click', () => {
      renderHubSettings(root, state.pairing as HubPairing, options)
    })
    actions.append(cancelButton)
  }
  section.append(actions, status)
  root.append(section)
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text)
    return
  }

  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.append(textarea)
  textarea.select()
  try {
    document.execCommand('copy')
  } finally {
    textarea.remove()
  }
}

async function runButtonTask(
  buttonElement: HTMLButtonElement,
  task: () => Promise<void>,
  doneText = 'Done',
): Promise<void> {
  const originalText = buttonElement.textContent ?? ''
  buttonElement.disabled = true
  try {
    await task()
    buttonElement.textContent = doneText
    window.setTimeout(() => {
      buttonElement.textContent = originalText
    }, 900)
  } finally {
    buttonElement.disabled = false
  }
}

function button(label: string, variant: 'primary' | 'secondary' | 'selected' = 'primary'): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.className = variant
  element.textContent = label
  return element
}

function createElement(tag: 'section' | 'div' | 'p' | 'h1' | 'label', className?: string, text?: string): HTMLElement {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined) element.textContent = text
  return element
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return 'configured'
  }
}

function redactPairId(pairId: string): string {
  if (pairId.length <= 8) return 'configured'
  return `${pairId.slice(0, 4)}...${pairId.slice(-4)}`
}

function publicUiError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 120)
  }
  return 'Pairing failed'
}
