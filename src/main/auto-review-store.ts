import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import { mergeAutoReports, readAutoReports } from '../shared/auto-review.ts'
import type { AutoReviewReport, LocalReviewStatus, ReviewAdvance, ReviewChange } from '../shared/auto-review'
import { readEvidence } from '../shared/work-snapshot.ts'
import type { EvidenceSnapshot, WorkSnapshot } from '../shared/webdav'

export class AutoReviewStore {
  private readonly db: Database.Database

  constructor(db: Database.Database) { this.db = db }

  status(workId?: string): LocalReviewStatus | null {
    const filter = workId ? 'WHERE work_id = ?' : 'WHERE paused = 0 ORDER BY queued_at, work_id LIMIT 1'
    const row = this.db.prepare<string[], { workId: string; token: string; paused: number; checkpoint: string | null }>(
      'SELECT work_id AS workId, token, paused, checkpoint FROM auto_review_queue ' + filter).get(...(workId ? [workId] : []))
    return row ? { ...row, paused: Boolean(row.paused), checkpoint: row.checkpoint && JSON.parse(row.checkpoint) } : null
  }

  capture(workId: string, token: string, snapshot: () => WorkSnapshot) {
    const row = this.db.prepare<[string, string], { at: number }>(
      'SELECT queued_at AS at FROM auto_review_queue WHERE work_id = ? AND token = ? AND paused = 0').get(workId, token)
    if (!row) return null
    const changes = this.db.prepare<[string], ReviewChange>(
      'SELECT kind, id, previous, reference FROM auto_review_changes WHERE work_id = ? ORDER BY kind, id').all(workId)
    return { ...row, changes, work: snapshot() }
  }

  recordReselectedSource(workId: string, id: string, entryId: string, evidence: EvidenceSnapshot) {
    this.db.prepare(`INSERT INTO auto_review_queue (work_id, token, queued_at) VALUES (?, ?, ?)
      ON CONFLICT (work_id) DO UPDATE SET token = excluded.token, queued_at = excluded.queued_at,
        cursor = 0, checkpoint = NULL`).run(workId, randomBytes(16).toString('hex'), Date.now())
    // 正文先保存时可能已登记出处的投影变化，此时补上同一旧锚的正式证据。
    const projected = `${entryId}\u001f${evidence.chapterId}\u001f`
    this.db.prepare(`INSERT INTO auto_review_changes VALUES (?, 'source', ?, ?, ?)
      ON CONFLICT (work_id, kind, id) DO UPDATE SET previous = excluded.previous, reference = excluded.reference
      WHERE substr(auto_review_changes.reference, 1, length(?)) = ? AND auto_review_changes.previous = ?`)
      .run(workId, id, JSON.stringify(evidence), entryId, projected, projected, evidence.quote)
  }

  pause(workId: string, paused: boolean) {
    this.db.prepare('UPDATE auto_review_queue SET paused = ? WHERE work_id = ?').run(Number(paused), workId)
  }

  advance({ workId, token, cursor, checkpoint, report }: ReviewAdvance, chapterIds: () => Set<string>) {
    return this.db.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM auto_review_queue WHERE work_id = ? AND token = ? AND paused = 0 AND cursor = ?')
        .get(workId, token, cursor)) return false
      if (report || !checkpoint.impacts.length) {
        if (report) {
          const ids = chapterIds()
          const next = readAutoReports([report], ids, (source) => readEvidence(source, ids))
          const previous = this.reports(workId)
          next[0].at = Math.max(next[0].at, (previous[0]?.at ?? 0) + 1)
          this.put(workId, mergeAutoReports(previous, next))
        }
        this.clear(workId)
      } else {
        this.db.prepare('UPDATE auto_review_queue SET cursor = ?, checkpoint = ? WHERE work_id = ?')
          .run(checkpoint.done.length, JSON.stringify(checkpoint), workId)
      }
      return true
    }).immediate()
  }

  clear(workId: string) {
    this.db.prepare('DELETE FROM auto_review_queue WHERE work_id = ?').run(workId)
  }

  reports(workId: string): AutoReviewReport[] {
    const row = this.db.prepare<[string], { record: string }>('SELECT record FROM auto_review_reports WHERE work_id = ?').get(workId)
    return row ? JSON.parse(row.record) : []
  }

  put(workId: string, reports: AutoReviewReport[]) {
    this.db.prepare(`INSERT INTO auto_review_reports VALUES (?, ?)
      ON CONFLICT(work_id) DO UPDATE SET record = excluded.record`).run(workId, JSON.stringify(reports))
  }
}
