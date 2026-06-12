import type { AppApiTransport } from './api-client.js'

const DEMO_TURNS = [
  {
    transcript: 'What can these glasses do?',
    replyText: 'OpenClaw HUD turns short voice notes into agent requests and shows the answer on the glasses. In demo mode this reply is built in, so reviewers can try the flow without pairing a relay.',
  },
  {
    transcript: 'Summarize my next step.',
    replyText: 'Tap once to record, tap again to pause, then double-tap to send. The real app sends your transcript to your own relay, while this demo keeps every response local.',
  },
  {
    transcript: 'How do I connect my agent?',
    replyText: 'Exit demo from the phone screen, copy the setup prompt, and paste it into your agent. The agent will prepare a relay and give you a pairing string to save in this app.',
  },
] as const

export interface DemoTurn {
  transcript: string
  replyText: string
}

export function createDemoApiTransport(turns: readonly DemoTurn[] = DEMO_TURNS): AppApiTransport {
  const rotation = turns.length > 0 ? turns : DEMO_TURNS
  let nextTurnIndex = 0
  let activeTurnIndex: number | null = null

  return {
    transcribePcm: async (_pcm, signal) => {
      throwIfAborted(signal)
      if (activeTurnIndex === null) {
        activeTurnIndex = nextTurnIndex
      }
      const turn = rotation[activeTurnIndex]
      return turn.transcript
    },
    askOpenClaw: async (transcript, signal) => {
      throwIfAborted(signal)
      const normalizedTranscript = transcript.trim()
      const matchedIndex = rotation.findIndex((candidate) => candidate.transcript === normalizedTranscript)
      const turnIndex = matchedIndex >= 0 ? matchedIndex : activeTurnIndex ?? 0
      const turn = rotation[turnIndex]
      advanceRotation(turnIndex)
      return {
        replyText: turn.replyText,
        demo: true,
      }
    },
  }

  function advanceRotation(completedTurnIndex: number): void {
    if (activeTurnIndex === null || activeTurnIndex === completedTurnIndex) {
      nextTurnIndex = (completedTurnIndex + 1) % rotation.length
      activeTurnIndex = null
    }
  }
}

export function demoTurnInputs(turns: readonly DemoTurn[] = DEMO_TURNS): string[] {
  return turns.map((turn) => turn.transcript)
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException('Demo request aborted', 'AbortError')
  }
}
