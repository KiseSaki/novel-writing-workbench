import type Database from 'better-sqlite3'
import { readContinuityDraft, validateFact } from '../shared/continuity.ts'
import type { ContinuityFact, ContinuityWrite, ReferenceCatalog } from '../shared/continuity'
import type { ChapterSource } from '../shared/library'
import type { Plot } from './plot'
import { ChapterSummaries } from './chapter-summaries.ts'
import { bodyDigest, evidenceSnapshot, receivedAnchor, selectedAnchor } from './text-anchor.ts'

export function referenceCatalog(db: Database.Database, workId: string): ReferenceCatalog {
  return {
    people: db.prepare<[string], ReferenceCatalog['people'][number]>(
      'SELECT id, name AS title FROM characters WHERE work_id = ? ORDER BY name, id').all(workId),
    entries: db.prepare<[string], ReferenceCatalog['entries'][number]>(
      'SELECT id, name AS title, kind FROM world_entries WHERE work_id = ? ORDER BY name, id').all(workId),
    scenes: db.prepare<[string], ReferenceCatalog['scenes'][number]>(`
      SELECT s.id, s.title, s.chapter_id AS chapterId FROM scenes s JOIN chapters c ON c.id = s.chapter_id
      JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ? ORDER BY v.sort_order, c.sort_order, s.sort_order
    `).all(workId),
  }
}

export class Continuity {
  private readonly db: Database.Database
  private readonly plot: Plot

  constructor(db: Database.Database, plot: Plot) {
    this.db = db
    this.plot = plot
  }

  catalog(workId: string) { return referenceCatalog(this.db, workId) }

  records(workId: string): ContinuityFact[] {
    return this.db.prepare<[string], { record: string }>('SELECT record FROM continuity_facts WHERE work_id = ? ORDER BY id')
      .all(workId).map(({ record }) => JSON.parse(record))
  }

  private chapter(workId: string, chapterId: string) {
    return this.db.prepare<[string, string], { title: string; body: string; revision: number }>(`
      SELECT c.title, c.body, c.revision FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? AND c.id = ?
    `).get(workId, chapterId)
  }

  state(workId: string, chapterId: string) {
    const chapter = this.chapter(workId, chapterId)
    if (!chapter) throw new Error('章节不属于当前作品。')
    const chapters = this.plot.chapters(workId)
    const facts = this.records(workId)
    const sources: ChapterSource[] = []
    const loaded = new Map([[chapterId, { chapter, digest: bodyDigest(chapter.body) }]])
    for (const fact of facts) {
      const source = fact.evidence
      if (!source) continue
      const { chapterId, quote, before, after } = source
      let stored = loaded.get(chapterId)
      if (!stored) {
        const saved = this.chapter(workId, chapterId)
        if (saved) loaded.set(chapterId, stored = { chapter: saved, digest: bodyDigest(saved.body) })
      }
      const at = stored && receivedAnchor(stored.chapter, source, stored.digest, () => undefined)
      sources.push({ id: fact.id, chapterId, chapterTitle: stored?.chapter.title ?? '章节不可用', quote, before, after,
        location: at ? { chapterId, revision: at.revision, start: at.start, end: at.end } : null })
    }
    return { ...referenceCatalog(this.db, workId), chapters, facts, sources,
      summaries: new ChapterSummaries(this.db).list(chapterId, chapter.title, chapter) }
  }

  save(workId: string, write: ContinuityWrite) {
    this.db.transaction(() => {
      const fact = readContinuityDraft(write.fact)
      const previous = this.records(workId).find(({ id }) => id === fact.id)
      let evidence = previous?.evidence ?? null
      if (write.selection) {
        const chapter = this.chapter(workId, write.selection.chapterId)
        if (!chapter || fact.revealChapterId !== write.selection.chapterId) throw new Error('请选择揭示章的原句。')
        evidence = evidenceSnapshot(fact.revealChapterId, selectedAnchor(chapter, write.selection), chapter.body)
      }
      this.apply(workId, [{ ...fact, evidence }])
    }).immediate()
  }

  replaceSynced(workId: string, facts: ContinuityFact[]) {
    this.apply(workId, facts)
    this.db.prepare('DELETE FROM continuity_facts WHERE work_id = ? AND id NOT IN (SELECT value FROM json_each(?))')
      .run(workId, JSON.stringify(facts.map(({ id }) => id)))
  }

  apply(workId: string, facts: ContinuityFact[]) {
    const catalog = referenceCatalog(this.db, workId)
    const chapters = new Set(this.plot.chapters(workId).map(({ id }) => id))
    const plot = new Map(this.plot.records(workId).map((item) => [item.id, item]))
    const put = this.db.prepare(`
      INSERT INTO continuity_facts VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET record = excluded.record WHERE continuity_facts.work_id = excluded.work_id
    `)
    for (const fact of facts) {
      validateFact(fact, catalog, chapters, plot)
      if (!put.run(fact.id, workId, JSON.stringify(fact)).changes) throw new Error('章节历史 ID 已用于其他作品。')
    }
  }
}
