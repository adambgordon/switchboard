/**
 * Worker-thread entry for session parsing, so the main thread — which also routes every input event
 * to the window — never blocks on a large file. Runs the same parsers the index uses in-process;
 * moving work here changes where the CPU is spent and nothing else. Every request gets exactly one
 * reply. A metadata parser failure replies null, like the index's own safe wrappers; a transcript
 * read failure replies an error, so the caller can recover the path.
 */

import { basename } from 'node:path'
import { parentPort } from 'node:worker_threads'
import { extractMeta } from './parser'
import { extractCodexMeta } from './codexParser'
import { TranscriptTailStore } from './transcriptTail'
import type { SessionJob, SessionWorkerReply, SessionWorkerRequest } from './sessionWorkerProtocol'

const transcripts = new TranscriptTailStore()
/** Metadata parse times, for comparing with transcript reads; off unless asked for. */
const LOG_STATS = process.env.SWITCHBOARD_TRANSCRIPT_STATS === '1'

/** One job's reply. Never rejects: a rejection here would end the worker and every job after it. */
export async function runJob(job: SessionJob): Promise<SessionWorkerReply['result']> {
  if (job.kind === 'transcript') {
    try {
      return await transcripts.read(job.agent, job.path, job.sessionId, job.have)
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }
  const started = performance.now()
  try {
    return job.agent === 'claude' ? await extractMeta(job.path) : await extractCodexMeta(job.path)
  } catch {
    return null
  } finally {
    if (LOG_STATS) console.log(`[meta] parse=${(performance.now() - started).toFixed(1)}ms ${basename(job.path)}`)
  }
}

parentPort?.on('message', (request: SessionWorkerRequest) => {
  void runJob(request.job).then((result) => {
    const reply: SessionWorkerReply = { id: request.id, result }
    parentPort?.postMessage(reply)
  })
})
