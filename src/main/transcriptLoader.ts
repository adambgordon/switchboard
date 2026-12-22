import type { AgentKind, TranscriptHave, TranscriptReply } from '../shared/types'

export interface TranscriptSource {
  agent: AgentKind
  path: string
}

/** Cache stable session paths and share only in-flight reads for the same file revision and holder. */
export class TranscriptLoader {
  private readonly sources = new Map<string, TranscriptSource>()
  private readonly loads = new Map<string, Promise<TranscriptReply | null>>()

  constructor(
    private readonly resolveSource: (sessionId: string) => Promise<TranscriptSource | null>,
    private readonly parseSource: (
      source: TranscriptSource,
      sessionId: string,
      have: TranscriptHave | null
    ) => Promise<TranscriptReply | null>
  ) {}

  /** The path last resolved for a session, if any — never resolves one. */
  knownSource(sessionId: string): TranscriptSource | undefined {
    return this.sources.get(sessionId)
  }

  /** `have` is part of the key: a reply is a delta against what one caller holds, which another
   *  caller holding a different count cannot use. */
  load(sessionId: string, revision: string, have: TranscriptHave | null = null): Promise<TranscriptReply | null> {
    const key = `${sessionId}\0${revision}\0${have ? `${have.epoch}:${have.count}` : ''}`
    const found = this.loads.get(key)
    if (found) return found
    const current = (async () => {
      let source = this.sources.get(sessionId)
      // A failed read resolves the path once more, whether it was cached or just resolved: an agent can
      // move a session file (Codex compresses and decompresses rollouts) between a resolve and a read.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (!source) {
          source = await this.resolveSource(sessionId) ?? undefined
          if (!source) return null
          this.sources.set(sessionId, source)
        }
        try {
          return await this.parseSource(source, sessionId, have)
        } catch {
          // A concurrent revision may already have resolved the new path; never evict its result.
          if (this.sources.get(sessionId) === source) this.sources.delete(sessionId)
          source = undefined
        }
      }
      return null
    })().finally(() => {
      if (this.loads.get(key) === current) this.loads.delete(key)
    })
    this.loads.set(key, current)
    return current
  }
}
