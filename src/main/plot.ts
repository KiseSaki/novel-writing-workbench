import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { eventRevealChapter, newPlotRecord, plotEvidence, readPlotDraft, validatePlotLinks } from '../shared/plot.ts'
import type { PlotChapter, PlotRecord, PlotSource, PlotWrite } from '../shared/plot'
import type { TextSelection } from '../shared/library'
import type { EvidenceSnapshot } from '../shared/webdav'
import { referenceCatalog } from './continuity.ts'
import { validateEventLinks } from '../shared/continuity.ts'
import { bodyDigest, evidenceSnapshot, receivedAnchor, selectedAnchor } from './text-anchor.ts'
import type { TextChapter } from './text-anchor'

export class Plot {
  private readonly db: Database.Database

  constructor(db: Database.Database) { this.db = db }

  chapters(workId: string) {
    return this.db.prepare<[string], PlotChapter>(`
      SELECT c.id, c.title, v.title AS volume FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? ORDER BY v.sort_order, c.sort_order
    `).all(workId)
  }

  records(workId: string) {
    return this.db.prepare<[string], { record: string }>('SELECT record FROM plot_records WHERE work_id = ? ORDER BY id')
      .all(workId).map(({ record }) => JSON.parse(record) as PlotRecord)
  }

  private find(workId: string, id: string): PlotRecord | undefined {
    const row = this.db.prepare<[string, string], { record: string }>('SELECT record FROM plot_records WHERE work_id = ? AND id = ?').get(workId, id)
    return row && JSON.parse(row.record)
  }

  private chapter(workId: string, id: string) {
    return this.db.prepare<[string, string], { title: string; revision: number; body: string }>(`
      SELECT c.title, c.revision, c.body FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ? AND c.id = ?
    `).get(workId, id)
  }

  private locateClue(workId: string, chapter: TextChapter, source: EvidenceSnapshot, digest: string) {
    return receivedAnchor(chapter, source, digest, (chapterId, originalDigest) => {
      const appends = this.db.prepare<[string, string], { offset: number; leftText: string; added: string }>(`
        SELECT json_extract(record, '$.start') AS offset, json_extract(record, '$.left') AS leftText,
               json_extract(record, '$.after') AS added FROM chapter_flow
        WHERE work_id = ? AND json_extract(record, '$.chapterId') = ? AND json_extract(record, '$.kind') = 'save'
          AND json_extract(record, '$.before') = '' AND json_extract(record, '$.right') = '' ORDER BY offset
      `)
      // 尾部追加记录提供原稿长度。以完整前缀的摘要核对原稿，再使用原有选区规则。
      for (const { offset, leftText, added } of appends.iterate(workId, chapterId)) {
        if (!added || offset < leftText.length || !chapter.body.startsWith(leftText, offset - leftText.length) ||
            !chapter.body.startsWith(added, offset)) continue
        const previous = chapter.body.slice(0, offset)
        if (bodyDigest(previous) === originalDigest) return previous
      }
    })
  }

  eventPositions(workId: string, records: readonly PlotRecord[]) {
    const positions: Record<string, number> = {}
    const chapters = new Map<string, { body: string; revision: number; digest: string }>()
    for (const record of records) {
      if (record.kind !== 'event' || !record.evidence || record.evidence.chapterId !== eventRevealChapter(record)) continue
      const source = record.evidence
      let chapter = chapters.get(source.chapterId)
      if (!chapter) {
        const saved = this.chapter(workId, source.chapterId)
        if (!saved) continue
        chapter = { ...saved, digest: bodyDigest(saved.body) }
        chapters.set(source.chapterId, chapter)
      }
      const at = receivedAnchor(chapter, source, chapter.digest, () => undefined)
      if (at) positions[record.id] = at.start
    }
    return positions
  }

  sources(workId: string, id: string): PlotSource[] {
    const record = this.find(workId, id)
    if (!record) throw new Error('找不到当前作品的剧情条目。')
    return plotEvidence(record).map(({ role, source }, index) => {
      const { chapterId, quote, before, after } = source
      const chapter = this.chapter(workId, chapterId)
      const digest = chapter && bodyDigest(chapter.body)
      const at = chapter && digest && (record.kind === 'clue'
        ? this.locateClue(workId, chapter, source, digest) : receivedAnchor(chapter, source, digest, () => undefined))
      return { id: `${id}:${index}`, role, chapterId, chapterTitle: chapter?.title ?? '章节不可用', quote, before, after,
        location: at ? { chapterId, revision: at.revision, start: at.start, end: at.end } : null }
    })
  }

  private capture(workId: string, chapterId: string | null, selection: TextSelection) {
    const chapter = this.chapter(workId, selection.chapterId)
    if (!chapter || chapterId !== selection.chapterId) throw new Error('请从所选出处章节登记原句。')
    const at = selectedAnchor(chapter, selection)
    return evidenceSnapshot(selection.chapterId, at, chapter.body)
  }

  save(workId: string, { record: input, selection, payoffSelection }: PlotWrite) {
    return this.db.transaction(() => {
      const draft = readPlotDraft(input)
      const previous = this.find(workId, draft.id)
      let record: PlotRecord
      if (payoffSelection && draft.kind !== 'clue') throw new Error('请在伏笔中登记回收原句。')
      if (draft.kind === 'event' || draft.kind === 'clue') {
        const chapterId = draft.kind === 'event' ? draft.chapterId : draft.setupChapterId
        const evidence = selection ? this.capture(workId, chapterId, selection) : previous && 'evidence' in previous ? previous.evidence : null
        if (draft.kind === 'event') record = { ...draft, evidence }
        else {
          const clue = previous?.kind === 'clue' ? previous : undefined
          const payoffEvidence = payoffSelection ? this.capture(workId, draft.payoffChapterId, payoffSelection)
            : clue?.payoffChapterId === draft.payoffChapterId ? clue?.payoffEvidence : undefined
          record = { ...draft, evidence, relatedEvidence: clue?.relatedEvidence ?? [], ...(payoffEvidence ? { payoffEvidence } : {}) }
        }
      } else {
        if (selection) throw new Error('请在事件或伏笔中登记原句。')
        record = draft
      }
      this.apply(workId, [record])
    }).immediate()
  }

  accept(workId: string, kind: 'event' | 'clue', name: string, evidence: EvidenceSnapshot, targetId?: string) {
    const previous = targetId ? this.find(workId, targetId) : undefined
    if (targetId && (kind !== 'clue' || previous?.kind !== 'clue')) throw new Error('请选择当前作品的伏笔。')
    if (previous?.kind === 'clue') {
      if (!plotEvidence(previous).some(({ source }) => JSON.stringify(source) === JSON.stringify(evidence))) {
        this.apply(workId, [{ ...previous, relatedEvidence: [...previous.relatedEvidence, evidence] }])
      }
      return previous
    }
    const draft = newPlotRecord(kind, name, randomUUID(), evidence.chapterId)
    if (draft.kind === 'event') this.apply(workId, [{ ...draft, evidence }])
    if (draft.kind === 'clue') this.apply(workId, [{ ...draft, evidence, relatedEvidence: [] }])
    return draft
  }

  apply(workId: string, records: PlotRecord[]) {
    const chapters = new Set(this.chapters(workId).map(({ id }) => id))
    const kinds = new Map(this.records(workId).map(({ id, kind }) => [id, kind] as const))
    const owner = this.db.prepare<[string], { workId: string; kind: string }>(`
      SELECT work_id AS workId, json_extract(record, '$.kind') AS kind FROM plot_records WHERE id = ?
    `)
    for (const { id, kind } of records) {
      const previous = owner.get(id)
      if (previous && (previous.workId !== workId || previous.kind !== kind)) throw new Error('剧情条目 ID 已用于其他作品或类别。')
      kinds.set(id, kind)
    }
    const put = this.db.prepare(`
      INSERT INTO plot_records (id, work_id, record) VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET record = excluded.record
    `)
    for (const record of records) {
      validatePlotLinks(record, chapters, kinds)
      if (record.kind === 'event' && record.links) validateEventLinks(record.links, referenceCatalog(this.db, workId), chapters)
      put.run(record.id, workId, JSON.stringify(record))
    }
  }
}
