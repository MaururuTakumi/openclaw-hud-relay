import type { ChatTurn } from './terminal-layout.js'

export interface DraftState {
  text: string
  pendingSegments: number
}

export interface DraftTranscriptionDecision {
  draft: DraftState
  hasBufferedAudio: boolean
  liveTranscriptionActive: boolean
  liveFallbackActive: boolean
}

export function createEmptyDraft(): DraftState {
  return {
    text: '',
    pendingSegments: 0,
  }
}

export function hasDraftText(draft: DraftState): boolean {
  return draft.text.trim().length > 0
}

export function addSegmentTranscript(draft: DraftState, transcript: string): DraftState {
  const cleanTranscript = transcript.trim()
  if (!cleanTranscript) return draft

  return {
    ...draft,
    text: joinDraftText(draft.text, cleanTranscript),
  }
}

export function replaceDraftText(draft: DraftState, transcript: string): DraftState {
  return {
    ...draft,
    text: transcript.trim(),
  }
}

export function markDraftSegmentPending(draft: DraftState): DraftState {
  return {
    ...draft,
    pendingSegments: draft.pendingSegments + 1,
  }
}

export function resolveDraftSegment(
  draft: DraftState,
  transcript: string,
  mode: 'append' | 'replace' = 'append',
): DraftState {
  const resolvedDraft = mode === 'replace'
    ? replaceDraftText(draft, transcript)
    : addSegmentTranscript(draft, transcript)

  return {
    ...resolvedDraft,
    pendingSegments: Math.max(0, draft.pendingSegments - 1),
  }
}

export function rejectDraftSegment(draft: DraftState): DraftState {
  return {
    ...draft,
    pendingSegments: Math.max(0, draft.pendingSegments - 1),
  }
}

export function clearDraft(): DraftState {
  return createEmptyDraft()
}

export function shouldStartDraftTranscription(input: DraftTranscriptionDecision): boolean {
  if (!input.hasBufferedAudio) return false
  if (input.liveTranscriptionActive && !input.liveFallbackActive && hasDraftText(input.draft)) {
    return false
  }
  return true
}

export function promoteDraftToTurn(
  turns: readonly ChatTurn[],
  draft: DraftState,
): { turns: ChatTurn[]; turnIndex: number | null; draft: DraftState } {
  const transcript = draft.text.trim()
  if (!transcript) {
    return {
      turns: [...turns],
      turnIndex: null,
      draft: clearDraft(),
    }
  }

  return {
    turns: [...turns, { transcript }],
    turnIndex: turns.length,
    draft: clearDraft(),
  }
}

export function markTurnReply(
  turns: readonly ChatTurn[],
  turnIndex: number,
  replyText: string,
): ChatTurn[] {
  return turns.map((turn, index) => (
    index === turnIndex ? { ...turn, replyText, errorText: undefined } : turn
  ))
}

export function markTurnAskFailed(
  turns: readonly ChatTurn[],
  turnIndex: number,
  message: string,
): ChatTurn[] {
  const cleanMessage = message.trim() || 'Request failed'
  return turns.map((turn, index) => (
    index === turnIndex ? { ...turn, errorText: `エラー: ${cleanMessage}` } : turn
  ))
}

function joinDraftText(currentText: string, segmentText: string): string {
  const current = currentText.trim()
  if (!current) return segmentText
  return `${current} ${segmentText}`
}
