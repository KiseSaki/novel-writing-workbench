import type Database from 'better-sqlite3'
import { readSecretDraft, secretSlot, validateSecrets } from '../shared/secret-knowledge.ts'
import type { SecretRecord, SecretState, SecretWrite } from '../shared/secret-knowledge'
import type { ChapterSource } from '../shared/library'
import type { EvidenceSnapshot } from '../shared/webdav'
import { readTestimonyDraft, validateTestimonies } from '../shared/testimony.ts'
import type { TestimonyRecord, TestimonyState, TestimonyWrite } from '../shared/testimony'
import type { Plot } from './plot'
import { bodyDigest, evidenceSnapshot, receivedAnchor, selectedAnchor } from './text-anchor.ts'

type SourceChapter = { title: string; body: string; revision: number }

export class Secrets {
  private readonly db: Database.Database
  private readonly plot: Plot

  constructor(db: Database.Database, plot: Plot) {
    this.db = db
    this.plot = plot
  }

  catalog(workId: string) {
    return { chapters: this.plot.chapters(workId), people: this.db.prepare<[string], SecretState['people'][number]>(
      'SELECT id, name AS title FROM characters WHERE work_id = ? ORDER BY name, id').all(workId) }
  }

  records(workId: string): SecretRecord[] {
    return this.db.prepare<[string], { record: string }>('SELECT record FROM secret_records WHERE work_id = ? ORDER BY id')
      .all(workId).map(({ record }) => JSON.parse(record))
  }

  private chapter(workId: string, chapterId: string) {
    return this.db.prepare<[string, string], SourceChapter>(`
      SELECT c.title, c.body, c.revision FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? AND c.id = ?
    `).get(workId, chapterId)
  }

  state(workId: string): SecretState {
    const catalog = this.catalog(workId)
    const records = this.records(workId)
    return { ...catalog, records, sources: this.sources(workId, records) }
  }

  private sources(workId: string, records: readonly { id: string; evidence: EvidenceSnapshot | null }[]) {
    const loaded = new Map<string, { chapter: SourceChapter; digest: string }>()
    const sources: ChapterSource[] = []
    for (const record of records) {
      const source = record.evidence
      if (!source) continue
      const { chapterId, quote, before, after } = source
      let stored = loaded.get(chapterId)
      if (!stored) {
        const chapter = this.chapter(workId, chapterId)
        if (chapter) loaded.set(chapterId, stored = { chapter, digest: bodyDigest(chapter.body) })
      }
      const at = stored && receivedAnchor(stored.chapter, source, stored.digest, () => undefined)
      sources.push({ id: record.id, chapterId, chapterTitle: stored?.chapter.title ?? '章节不可用', quote, before, after,
        location: at ? { chapterId, revision: at.revision, start: at.start, end: at.end } : null })
    }
    return sources
  }

  save(workId: string, write: SecretWrite) {
    this.db.transaction(() => {
      const record = readSecretDraft(write.record)
      const records = this.records(workId)
      const previous = records.find(({ id }) => id === record.id)
      if (previous && (previous.kind !== record.kind || secretSlot(previous) !== secretSlot(record))) {
        throw new Error('已有记录的秘密、人物和登记章固定。')
      }
      let evidence = write.clearEvidence ? null : previous?.evidence ?? null
      if (write.selection) {
        const chapter = this.chapter(workId, write.selection.chapterId)
        if (!chapter || record.chapterId !== write.selection.chapterId || write.clearEvidence) {
          throw new Error('请选取登记章的正文原句。')
        }
        evidence = evidenceSnapshot(record.chapterId, selectedAnchor(chapter, write.selection), chapter.body)
      }
      const updated = { ...record, evidence }
      this.validate(workId, [...records.filter(({ id }) => id !== record.id), updated])
      this.put(workId, updated)
    }).immediate()
  }

  private validate(workId: string, records: SecretRecord[]) {
    const { chapters, people } = this.catalog(workId)
    validateSecrets(records, new Set(chapters.map(({ id }) => id)), new Set(people.map(({ id }) => id)))
  }

  private put(workId: string, record: SecretRecord) {
    const result = this.db.prepare(`
      INSERT INTO secret_records VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET record = excluded.record WHERE secret_records.work_id = excluded.work_id
    `).run(record.id, workId, JSON.stringify(record))
    if (!result.changes) throw new Error('秘密记录 ID 已用于其他作品。')
  }

  replaceSynced(workId: string, records: SecretRecord[]) {
    this.validate(workId, records)
    for (const record of records) this.put(workId, record)
    this.db.prepare('DELETE FROM secret_records WHERE work_id = ? AND id NOT IN (SELECT value FROM json_each(?))')
      .run(workId, JSON.stringify(records.map(({ id }) => id)))
  }

  testimonyRecords(workId: string): TestimonyRecord[] {
    return this.db.prepare<[string], { record: string }>('SELECT record FROM testimony_records WHERE work_id = ? ORDER BY id')
      .all(workId).map(({ record }) => JSON.parse(record))
  }

  testimonyState(workId: string): TestimonyState {
    const catalog = this.catalog(workId)
    const records = this.testimonyRecords(workId)
    const active = new Set(this.db.prepare<[string], { id: string }>(`SELECT c.id FROM active_chapters c
      JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ?`).all(workId).map(({ id }) => id))
    return { ...catalog, records, activeChapterIds: catalog.chapters.filter(({ id }) => active.has(id)).map(({ id }) => id),
      sources: this.sources(workId, records.filter((record) => record.kind !== 'event')) }
  }

  saveTestimony(workId: string, write: TestimonyWrite) {
    this.db.transaction(() => {
      const draft = readTestimonyDraft(write.record)
      const records = this.testimonyRecords(workId)
      const previous = records.find(({ id }) => id === draft.id)
      if (previous && (previous.kind !== draft.kind || (previous.kind !== 'event' && draft.kind !== 'event' &&
          previous.eventId !== draft.eventId))) throw new Error('已有记录的事件和类别固定。')
      let record: TestimonyRecord
      if (draft.kind !== 'event') {
        let evidence = previous?.kind !== 'event' ? previous?.evidence : undefined
        if (write.selection) {
          const { chapterId } = write.selection
          const chapter = this.db.prepare<[string, string], SourceChapter>(`SELECT c.title, c.body, c.revision FROM active_chapters c
            JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ? AND c.id = ?`).get(workId, chapterId)
          if (!chapter) throw new Error('出处章节不属于当前作品。')
          evidence = evidenceSnapshot(chapterId, selectedAnchor(chapter, write.selection), chapter.body)
        }
        if (!evidence) throw new Error('请先在正文中选中记录的原句。')
        record = { ...draft, evidence }
      } else {
        if (write.selection) throw new Error('请在具体记录中登记原句。')
        record = draft
      }
      this.validateTestimonyRecords(workId, [...records.filter(({ id }) => id !== record.id), record])
      this.putTestimony(workId, record)
    }).immediate()
  }

  private validateTestimonyRecords(workId: string, records: TestimonyRecord[]) {
    const { chapters, people } = this.catalog(workId)
    validateTestimonies(records, new Set(chapters.map(({ id }) => id)), new Set(people.map(({ id }) => id)))
  }

  private putTestimony(workId: string, record: TestimonyRecord) {
    const result = this.db.prepare(`INSERT INTO testimony_records VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET record = excluded.record WHERE testimony_records.work_id = excluded.work_id`)
      .run(record.id, workId, JSON.stringify(record))
    if (!result.changes) throw new Error('证词记录 ID 已用于其他作品。')
  }

  replaceTestimonies(workId: string, records: TestimonyRecord[]) {
    this.validateTestimonyRecords(workId, records)
    for (const record of records) this.putTestimony(workId, record)
    this.db.prepare('DELETE FROM testimony_records WHERE work_id = ? AND id NOT IN (SELECT value FROM json_each(?))')
      .run(workId, JSON.stringify(records.map(({ id }) => id)))
  }
}
