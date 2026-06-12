export interface ChatTurn {
  transcript: string
  replyText?: string
  errorText?: string
}

export interface BuildLogContentOptions {
  turns: readonly ChatTurn[]
  pendingInput?: string
  emptyText?: string
  maxTurns?: number
  maxChars?: number
  lineCharLimit?: number
}

export interface PagePosition {
  pageIndex: number
  totalPages: number
}

export interface TerminalLogState {
  pages: string[]
  pageIndex: number
  followTail: boolean
  hasNewContent: boolean
}

export type TerminalLogAction =
  | { type: 'SCROLL_TOP' }
  | { type: 'SCROLL_BOTTOM' }
  | { type: 'CONTENT_UPDATE', pages: readonly string[] }

const DEFAULT_MAX_TURNS = 24
const DEFAULT_MAX_CHARS = 6_000
const DEFAULT_PAGE_LINE_LIMIT = 7
const DEFAULT_LINE_CHAR_LIMIT = 42
const DEFAULT_RULE_LENGTH = 48
const USE_ASCII_RULE = false

export const RULE_CHAR = USE_ASCII_RULE ? '-' : '─'

export function initialTerminalLogState(pages: readonly string[] = ['']): TerminalLogState {
  const normalizedPages = normalizePages(pages)
  return {
    pages: normalizedPages,
    pageIndex: Math.max(0, normalizedPages.length - 1),
    followTail: true,
    hasNewContent: false,
  }
}

export function reduceTerminalLog(
  state: TerminalLogState,
  action: TerminalLogAction,
): TerminalLogState {
  switch (action.type) {
    case 'SCROLL_TOP': {
      if (state.pageIndex <= 0) return state
      return {
        ...state,
        pageIndex: state.pageIndex - 1,
        followTail: false,
      }
    }
    case 'SCROLL_BOTTOM': {
      const lastPageIndex = Math.max(0, state.pages.length - 1)
      const nextPageIndex = Math.min(state.pageIndex + 1, lastPageIndex)
      if (nextPageIndex === state.pageIndex) return state
      const atTail = nextPageIndex === lastPageIndex
      return {
        ...state,
        pageIndex: nextPageIndex,
        followTail: atTail,
        hasNewContent: atTail ? false : state.hasNewContent,
      }
    }
    case 'CONTENT_UPDATE': {
      const pages = normalizePages(action.pages)
      const lastPageIndex = Math.max(0, pages.length - 1)

      if (state.followTail) {
        return {
          pages,
          pageIndex: lastPageIndex,
          followTail: true,
          hasNewContent: false,
        }
      }

      return {
        pages: preserveViewedPage(pages, state),
        pageIndex: Math.min(state.pageIndex, lastPageIndex),
        followTail: false,
        hasNewContent: true,
      }
    }
  }
}

export function buildTitle(version: string, page?: PagePosition): string {
  const title = `OpenClaw v${sanitizeHudText(version).replace(/^v/i, '') || 'dev'}`
  if (!page || page.totalPages <= 1) return title
  return `${title} (${page.pageIndex + 1}/${page.totalPages})`
}

export function buildFooter(
  status: string,
  hint: string,
  hasNewContent: boolean,
  ruleLength = DEFAULT_RULE_LENGTH,
  badge?: string,
): string {
  const cleanStatus = sanitizeHudText(status) || '/ Waiting input'
  const cleanHint = sanitizeHudText(hint)
  const cleanBadge = sanitizeHudText(badge ?? '')
  const badgeSuffix = cleanBadge ? `  ${cleanBadge}` : ''
  const newSuffix = hasNewContent ? '  v NEW' : ''
  const line = cleanHint
    ? `${cleanStatus}${badgeSuffix}${newSuffix}  ${cleanHint}`
    : `${cleanStatus}${badgeSuffix}${newSuffix}`

  return `${RULE_CHAR.repeat(Math.max(1, ruleLength))}\n${line}`
}

export function buildScreen(title: string, logPage: string, footer: string): string {
  return [
    sanitizeHudText(title),
    sanitizeHudText(logPage),
    sanitizeHudText(footer),
  ]
    .join('\n')
}

export function buildLogContent(options: BuildLogContentOptions): string {
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const emptyText = sanitizeHudText(options.emptyText ?? '')
  const pendingInput = sanitizeHudText(options.pendingInput ?? '')
  let visibleTurns = options.turns.slice(-maxTurns)
  let content = combineTurnLines(visibleTurns, pendingInput, emptyText, options.lineCharLimit)

  while (Array.from(content).length > maxChars && visibleTurns.length > 1) {
    visibleTurns = visibleTurns.slice(1)
    content = combineTurnLines(visibleTurns, pendingInput, emptyText, options.lineCharLimit)
  }

  const chars = Array.from(content)
  if (chars.length <= maxChars) return content

  return trimDisplayText(chars.slice(chars.length - maxChars).join(''))
}

export function buildHudLog(options: BuildLogContentOptions): string {
  return buildLogContent(options)
}

export function formatTurnLines(turn: ChatTurn, lineCharLimit = DEFAULT_LINE_CHAR_LIMIT): string[] {
  const transcript = sanitizeHudText(turn.transcript) || '(empty transcript)'
  const lines = prefixedLines(transcript, '> ', lineCharLimit)

  if (turn.replyText !== undefined) {
    const replyText = sanitizeHudText(turn.replyText) || '(no reply)'
    lines.push(...prefixedLines(replyText, '/ ', lineCharLimit))
  }

  if (turn.errorText !== undefined) {
    const errorText = sanitizeHudText(turn.errorText) || 'Request failed'
    lines.push(...prefixedLines(errorText, '? ', lineCharLimit))
  }

  return lines
}

export function splitLogLinesIntoPages(
  lines: readonly string[],
  maxLines = DEFAULT_PAGE_LINE_LIMIT,
): string[] {
  const linesPerPage = Math.max(1, maxLines)
  const sanitizedText = sanitizeHudText(lines.join('\n'))
  if (!sanitizedText) return ['']
  const sanitizedLines = sanitizedText.split('\n')

  const pages: string[] = []
  for (let start = 0; start < sanitizedLines.length; start += linesPerPage) {
    pages.push(trimTrailingDisplayText(sanitizedLines.slice(start, start + linesPerPage).join('\n')))
  }

  return pages.length > 0 ? pages : ['']
}

export function splitHudPages(
  text: string,
  maxLines = DEFAULT_PAGE_LINE_LIMIT,
  lineCharLimit = DEFAULT_LINE_CHAR_LIMIT,
): string[] {
  const trimmed = sanitizeHudText(text)
  if (!trimmed) return ['']

  const wrappedLines = trimmed
    .split('\n')
    .flatMap((line) => chunkDisplayText(line, Math.max(1, lineCharLimit)))
  return splitLogLinesIntoPages(wrappedLines, maxLines)
}

export function pageWithIndicator(
  page: string,
  _currentPageIndex: number,
  _totalPages: number,
): string {
  return sanitizeHudText(page)
}

export interface ScreenUpdateOptions {
  followTail?: boolean
  updateKind?: 'content' | 'status' | 'page'
}

export function shouldSendScreen(
  lastSentScreen: string | undefined,
  nextScreen: string,
  options: ScreenUpdateOptions = {},
): boolean {
  return nextScreen !== lastSentScreen
    && !(options.updateKind === 'status' && options.followTail === false)
}

export function sanitizeHudText(text: string): string {
  return trimDisplayText(text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0E\uFE0F\u200D]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''))
}

function combineTurnLines(
  turns: readonly ChatTurn[],
  pendingInput: string,
  emptyText: string,
  lineCharLimit: number | undefined,
): string {
  const log = turns
    .map((turn) => formatTurnLines(turn, lineCharLimit).join('\n'))
    .filter(Boolean)
    .join('\n')
  const pending = pendingInput
    ? prefixedLines(pendingInput, '> ', lineCharLimit ?? DEFAULT_LINE_CHAR_LIMIT).join('\n')
    : ''
  const content = [log, pending].filter(Boolean).join('\n')

  return content || emptyText
}

function prefixedLines(text: string, firstPrefix: string, lineCharLimit: number): string[] {
  const contentWidth = Math.max(1, lineCharLimit - firstPrefix.length)
  const lines: string[] = []
  let isFirstChunk = true

  for (const rawLine of text.split('\n')) {
    const chunks = chunkDisplayText(rawLine, contentWidth)
    for (const chunk of chunks) {
      lines.push(`${isFirstChunk ? firstPrefix : '  '}${chunk}`)
      isFirstChunk = false
    }
  }

  return lines
}

function chunkDisplayText(text: string, contentWidth: number): string[] {
  const chars = Array.from(text)
  if (chars.length === 0) return ['']

  const chunks: string[] = []
  for (let start = 0; start < chars.length; start += contentWidth) {
    chunks.push(chars.slice(start, start + contentWidth).join(''))
  }

  return chunks
}

function normalizePages(pages: readonly string[]): string[] {
  return pages.length > 0 ? pages.map((page) => sanitizeHudText(page)) : ['']
}

function preserveViewedPage(
  pages: readonly string[],
  state: TerminalLogState,
): string[] {
  const nextPages = [...pages]
  const clampedPageIndex = Math.min(state.pageIndex, Math.max(0, nextPages.length - 1))
  if (clampedPageIndex === state.pageIndex && state.pages[state.pageIndex] !== undefined) {
    nextPages[clampedPageIndex] = state.pages[state.pageIndex]
  }
  return nextPages
}

function trimDisplayText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

function trimTrailingDisplayText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]+$/g, '')
    .replace(/\n+$/g, '')
}
