import type Database from 'better-sqlite3'
import type { KnowledgeSummary } from '../shared/chapter-knowledge'
import type { SummarySnapshot } from '../shared/webdav'
import { SyncError } from '../shared/work-snapshot.ts'
import { bodyDigest, receivedAnchor } from './text-anchor.ts'
import type { TextChapter } from './text-anchor'

type SummaryRow = Omit<SummarySnapshot, 'evidence'> & { evidence: string }
const snapshot = ({ id, revision, text, evidence }: SummaryRow): SummarySnapshot =>
  ({ id, revision, text, evidence: JSON.parse(evidence) })

export class ChapterSummaries {
  private readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
  }

  snapshots(workId: string, qa?: { question: string; terms: string[] }) {
    const filter = qa ? `AND (${["instr(?, '《' || c.title || '》') > 0", ...qa.terms.map(() =>
      "c.title = ? OR instr(s.text, ?) > 0 OR instr(json_extract(s.evidence, '$.quote'), ?) > 0")].join(' OR ')})` : ''
    const summaries = this.db.prepare<string[], SummaryRow>(`
      SELECT s.id, s.revision, s.text, s.evidence FROM chapter_summaries s
      JOIN chapters c ON c.id = s.chapter_id JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? ${filter} ORDER BY ${qa ? 'v.sort_order, c.sort_order, ' : ''}s.id
    `).all(workId, ...(qa ? [qa.question, ...qa.terms.flatMap((term) => [term, term, term])] : [])).map(snapshot)
    return summaries.length ? summaries : undefined
  }

  list(chapterId: string, chapterTitle: string, chapter: TextChapter): KnowledgeSummary[] {
    const digest = bodyDigest(chapter.body)
    return this.db.prepare<[string], SummaryRow>(`
      SELECT id, revision, text, evidence FROM chapter_summaries WHERE chapter_id = ? ORDER BY rowid DESC
    `).all(chapterId).map((row) => {
      const { id, text, evidence } = snapshot(row)
      const anchor = receivedAnchor(chapter, evidence, digest, () => undefined)
      return { id, text, chapterId, chapterTitle, stale: evidence.bodyHash !== digest,
        quote: evidence.quote, before: evidence.before, after: evidence.after,
        location: anchor ? { chapterId, revision: anchor.revision, start: anchor.start, end: anchor.end } : null }
    })
  }

  put(record: SummarySnapshot, workId?: string) {
    const { id, revision, text, evidence } = record
    const saved = this.db.prepare(`
      INSERT INTO chapter_summaries VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET chapter_id = excluded.chapter_id, revision = excluded.revision, text = excluded.text, evidence = excluded.evidence
      WHERE chapter_summaries.chapter_id = excluded.chapter_id OR ? = (
        SELECT v.work_id FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE c.id = chapter_summaries.chapter_id
      )
    `).run(id, evidence.chapterId, revision, text, JSON.stringify(evidence), workId ?? null)
    if (!saved.changes) throw new SyncError('章节摘要 ID 与其他章节冲突。')
  }
}
