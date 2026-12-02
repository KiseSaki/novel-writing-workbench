import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  ChapterSource, WorldCard, WorldEndpoint, WorldEntry, WorldEntryWrite, WorldReferenceChange,
  WorldReferenceView, WorldSourceChange,
} from '../shared/library'
import type { EvidenceSnapshot, WorldReferenceSnapshot, WorldSnapshot, WorldSourceSnapshot } from '../shared/webdav'
import { bodyDigest, chapterSources, evidenceSnapshot, projectEditedCharacter, receivedAnchor, selectedAnchor } from './text-anchor.ts'
import type { TextAnchor, TextChapter } from './text-anchor.ts'
import { SyncError } from '../shared/work-snapshot.ts'
import { reviewEvidenceVersion } from '../shared/auto-review.ts'
import { AutoReviewStore } from './auto-review-store.ts'

type EntryRow = Omit<WorldEntry, 'aliases'> & { aliases: string }
type SourceRow = TextAnchor & { id: string; evidence: string | null; located: number | null }
type ChapterSourceRow = SourceRow & { chapterId: string; chapterTitle: string; currentRevision: number }
type ReferenceRow = {
  id: string; fromId: string; entryId: string | null; characterId: string | null; label: string
  fromName: string; fromAliases: string; targetName: string; targetAliases: string
}
const anchorColumns = 's.id, s.revision, s.selection_start AS start, s.selection_end AS end, ' +
  's.quote, s.context_before AS before, s.context_after AS after, p.evidence, p.located'
const entry = ({ id, kind, name, aliases, description }: EntryRow): WorldEntry =>
  ({ id, kind, name, aliases: JSON.parse(aliases) as string[], description })
const targetEndpoint = (entryId: string | null, characterId: string | null): WorldEndpoint => entryId
  ? { kind: 'entry', id: entryId } : { kind: 'character', id: characterId! }
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0

function authorEvidence(chapterId: string, row: SourceRow): EvidenceSnapshot {
  // 旧书库未存作者确认时的整章摘要，不能把旧投影认作选区确认。
  return row.evidence ? JSON.parse(row.evidence) as EvidenceSnapshot : evidenceSnapshot(chapterId, row)
}

export class World {
  private readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
  }

  list(workId: string): WorldEntry[] {
    return this.db.prepare<[string], EntryRow>(`
      SELECT id, kind, name, aliases, description FROM world_entries WHERE work_id = ? ORDER BY name, id
    `).all(workId).map(entry)
  }

  private requireEndpoint(workId: string, { kind, id }: WorldEndpoint) {
    const table = kind === 'entry' ? 'world_entries' : 'characters'
    if (!this.db.prepare(`SELECT 1 FROM ${table} WHERE work_id = ? AND id = ?`).get(workId, id)) {
      throw new Error(kind === 'entry' ? '设定不属于当前作品。' : '人物不属于当前作品。')
    }
  }

  read(workId: string, id: string): WorldCard {
    return this.db.transaction(() => {
      const row = this.db.prepare<[string, string], EntryRow>(`
        SELECT id, kind, name, aliases, description FROM world_entries WHERE work_id = ? AND id = ?
      `).get(workId, id)
      if (!row) throw new Error('设定不属于当前作品。')
      const sources = this.db.prepare<[string, string], ChapterSourceRow>(`
        SELECT ${anchorColumns}, c.id AS chapterId, c.title AS chapterTitle, c.revision AS currentRevision
        FROM world_sources s LEFT JOIN world_source_evidence p ON p.id = s.id
        JOIN chapters c ON c.id = s.chapter_id JOIN volumes v ON v.id = c.volume_id
        WHERE s.entry_id = ? AND v.work_id = ?
        ORDER BY v.sort_order, c.sort_order,
          CASE WHEN p.located = 1 AND s.revision = c.revision THEN s.selection_start
            ELSE COALESCE(json_extract(p.evidence, '$.start'), s.selection_start) END,
          CASE WHEN p.located = 1 AND s.revision = c.revision THEN s.selection_end
            ELSE COALESCE(json_extract(p.evidence, '$.end'), s.selection_end) END, s.id
      `).all(id, workId).map((row): ChapterSource => {
        const { id, chapterId, chapterTitle, revision, start, end, currentRevision } = row
        const { quote, before, after } = authorEvidence(chapterId, row)
        return { id, chapterId, chapterTitle, quote, before, after,
          location: row.located && revision === currentRevision ? { chapterId, revision, start, end } : null }
      })
      return { ...entry(row), sources }
    })()
  }

  save(write: WorldEntryWrite) {
    const aliases = JSON.stringify([...new Set(write.aliases.map((alias) => alias.trim()).filter((alias) => alias && alias !== write.name))])
    const saved = this.db.prepare(`
      INSERT INTO world_entries (id, work_id, kind, name, aliases, description)
      VALUES (@id, @workId, @kind, @name, @aliases, @description)
      ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name,
        aliases = excluded.aliases, description = excluded.description
      WHERE world_entries.work_id = excluded.work_id
    `).run({ ...write, aliases })
    if (saved.changes !== 1) throw new Error('设定不属于当前作品。')
  }

  references(workId: string, endpoint: WorldEndpoint): WorldReferenceView[] {
    this.requireEndpoint(workId, endpoint)
    const predicate = endpoint.kind === 'entry' ? '(r.from_id = @id OR r.entry_id = @id)' : 'r.character_id = @id'
    return this.db.prepare<[{ workId: string; id: string }], ReferenceRow>(`
      SELECT r.id, r.from_id AS fromId, r.entry_id AS entryId, r.character_id AS characterId, r.label,
        f.name AS fromName, f.aliases AS fromAliases,
        COALESCE(e.name, p.name) AS targetName, COALESCE(e.aliases, p.aliases) AS targetAliases
      FROM world_references r JOIN world_entries f ON f.id = r.from_id
      LEFT JOIN world_entries e ON e.id = r.entry_id LEFT JOIN characters p ON p.id = r.character_id
      WHERE r.work_id = @workId AND f.work_id = @workId AND COALESCE(e.work_id, p.work_id) = @workId
        AND ${predicate} ORDER BY r.label, r.id
    `).all({ workId, id: endpoint.id }).map((row) => {
      const incoming = endpoint.kind === 'character' || row.fromId !== endpoint.id
      return {
        id: row.id, fromId: row.fromId, label: row.label, incoming,
        to: targetEndpoint(row.entryId, row.characterId),
        otherName: incoming ? row.fromName : row.targetName,
        otherAliases: JSON.parse(incoming ? row.fromAliases : row.targetAliases) as string[],
      }
    })
  }

  changeReference(change: WorldReferenceChange) {
    this.db.transaction(() => {
      const { workId } = change
      if (change.action === 'remove') {
        const removed = this.db.prepare('DELETE FROM world_references WHERE work_id = ? AND id = ?').run(workId, change.id)
        if (removed.changes !== 1) throw new Error('引用不属于当前作品。')
        this.markRemoved(workId, change.id, 'reference')
        return
      }
      const { id, fromId, to, label } = change.reference
      this.clearRemoved(workId, id, 'reference')
      this.requireEndpoint(workId, { kind: 'entry', id: fromId })
      this.requireEndpoint(workId, to)
      if (to.kind === 'entry' && to.id === fromId) throw new Error('条目不能引用自身。')
      const saved = this.db.prepare(`
        INSERT INTO world_references (id, work_id, from_id, entry_id, character_id, label)
        VALUES (@id, @workId, @fromId, @entryId, @characterId, @label)
        ON CONFLICT (id) DO UPDATE SET from_id = excluded.from_id, entry_id = excluded.entry_id,
          character_id = excluded.character_id, label = excluded.label
        WHERE world_references.work_id = excluded.work_id
      `).run({
        id, workId, fromId, label, entryId: to.kind === 'entry' ? to.id : null,
        characterId: to.kind === 'character' ? to.id : null,
      })
      if (saved.changes !== 1) throw new Error('引用不属于当前作品。')
    }).immediate()
  }

  private updateProjection(id: string, anchor?: TextAnchor) {
    this.db.prepare('UPDATE world_source_evidence SET located = ? WHERE id = ?').run(anchor ? 1 : 0, id)
    if (!anchor) return
    this.db.prepare(`
      UPDATE world_sources SET revision = @revision, selection_start = @start, selection_end = @end WHERE id = @id
    `).run({ ...anchor, id })
  }

  private writeSource(id: string, entryId: string, source: EvidenceSnapshot, position?: TextAnchor) {
    this.db.prepare(`
      INSERT INTO world_sources (id, entry_id, chapter_id, revision, selection_start, selection_end, quote, context_before, context_after)
      VALUES (@id, @entryId, @chapterId, @revision, @start, @end, @quote, @before, @after)
      ON CONFLICT (id) DO UPDATE SET entry_id = excluded.entry_id, chapter_id = excluded.chapter_id, revision = excluded.revision,
        selection_start = excluded.selection_start, selection_end = excluded.selection_end, quote = excluded.quote,
        context_before = excluded.context_before, context_after = excluded.context_after
    `).run({ ...source, id, entryId, revision: position?.revision ?? 0, start: position?.start ?? source.start, end: position?.end ?? source.end })
    this.db.prepare(`INSERT INTO world_source_evidence VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET evidence = excluded.evidence, located = excluded.located`)
      .run(id, JSON.stringify(source), position ? 1 : 0)
  }

  changeSource(change: WorldSourceChange) {
    this.db.transaction(() => {
      const { workId, entryId } = change
      this.requireEndpoint(workId, { kind: 'entry', id: entryId })
      const id = change.action === 'register' ? randomUUID() : change.id
      const source = change.action === 'register' ? undefined : this.db.prepare<[string, string],
        SourceRow & { chapterId: string; kind: WorldEntry['kind'] }>(`
          SELECT ${anchorColumns}, s.chapter_id AS chapterId, e.kind
          FROM world_sources s JOIN world_entries e ON e.id = s.entry_id
          LEFT JOIN world_source_evidence p ON p.id = s.id
          WHERE s.id = ? AND s.entry_id = ?
        `).get(id, entryId)
      if (change.action !== 'register' && !source) throw new Error('出处不属于当前设定。')
      if (change.action === 'remove') {
        this.db.prepare('DELETE FROM world_sources WHERE id = ?').run(id)
        this.markRemoved(workId, id, 'source')
      } else {
        const { chapterId } = change.selection
        if (source && source.chapterId !== chapterId) throw new Error('请在原出处章节重选。')
        const chapter = this.chapter(workId, chapterId)
        const anchor = selectedAnchor(chapter, change.selection)
        if (!source && this.db.prepare(`SELECT 1 FROM world_sources s JOIN world_source_evidence p ON p.id = s.id
          WHERE entry_id = @entryId AND chapter_id = @chapterId AND revision = @revision AND p.located = 1
          AND selection_start = @start AND selection_end = @end`).get({ ...anchor, entryId, chapterId })) return
        const evidence = evidenceSnapshot(chapterId, anchor, chapter.body)
        if (source?.kind === 'rule') {
          const previous = authorEvidence(chapterId, source)
          if (reviewEvidenceVersion(entryId, previous) !== reviewEvidenceVersion(entryId, evidence)) {
            new AutoReviewStore(this.db).recordReselectedSource(workId, id, entryId, previous)
          }
        }
        this.writeSource(id, entryId, evidence, anchor)
      }
    }).immediate()
  }

  private chapter(workId: string, id: string) {
    const chapter = this.db.prepare<[string, string], TextChapter>(`SELECT c.body, c.revision FROM chapters c
      JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ? AND c.id = ?`).get(workId, id)
    if (!chapter) throw new Error('出处章节不属于当前作品。')
    return chapter
  }

  private assertTombstone(workId: string, id: string, kind: 'reference' | 'source') {
    const removed = this.db.prepare<[string], { workId: string; kind: string }>(
      'SELECT work_id AS workId, kind FROM world_tombstones WHERE id = ?').get(id)
    if (removed && (removed.workId !== workId || removed.kind !== kind)) throw new SyncError('设定记录 ID 与其他记录冲突。')
  }

  private markRemoved(workId: string, id: string, kind: 'reference' | 'source') {
    this.assertTombstone(workId, id, kind)
    this.db.prepare('INSERT OR IGNORE INTO world_tombstones VALUES (?, ?, ?)').run(id, workId, kind)
  }

  private clearRemoved(workId: string, id: string, kind: 'reference' | 'source') {
    this.assertTombstone(workId, id, kind)
    this.db.prepare('DELETE FROM world_tombstones WHERE id = ?').run(id)
  }

  chapterRevised(chapterId: string, previous: TextChapter, body: string) {
    const anchors = this.db.prepare<[string], SourceRow>(`
      SELECT ${anchorColumns} FROM world_sources s JOIN world_source_evidence p ON p.id = s.id WHERE s.chapter_id = ?
    `).all(chapterId)
    if (!anchors.length) return
    const digest = bodyDigest(body)
    for (const anchor of anchors) {
      const source = authorEvidence(chapterId, anchor)
      const relocated = source.bodyHash === digest ? receivedAnchor({ revision: previous.revision + 1, body }, source, digest, () => undefined)
        : anchor.located ? projectEditedCharacter(previous, body, anchor, false) : undefined
      this.updateProjection(anchor.id, relocated)
    }
  }

  syncSnapshot(workId: string): WorldSnapshot | undefined {
    const entries = this.list(workId).sort(byId)
    const references: WorldReferenceSnapshot[] = this.db.prepare<[string], Pick<ReferenceRow, 'id' | 'fromId' | 'entryId' | 'characterId' | 'label'>>(`
      SELECT id, from_id AS fromId, entry_id AS entryId, character_id AS characterId, label FROM world_references WHERE work_id = ?
    `).all(workId).map(({ id, fromId, label, entryId, characterId }) => ({ id, fromId, to: targetEndpoint(entryId, characterId), label }))
    const sources: WorldSourceSnapshot[] = this.db.prepare<[string], SourceRow & { chapterId: string; entryId: string }>(`
      SELECT ${anchorColumns}, s.chapter_id AS chapterId, s.entry_id AS entryId FROM world_sources s
      JOIN world_entries e ON e.id = s.entry_id LEFT JOIN world_source_evidence p ON p.id = s.id WHERE e.work_id = ?
    `).all(workId).map((row) => ({ id: row.id, entryId: row.entryId, evidence: authorEvidence(row.chapterId, row) }))
    for (const { id, kind } of this.db.prepare<[string], { id: string; kind: string }>(
      'SELECT id, kind FROM world_tombstones WHERE work_id = ?').all(workId)) {
      (kind === 'reference' ? references : sources).push({ id, deleted: true })
    }
    if (entries.length || references.length || sources.length) return { entries, references: references.sort(byId), sources: sources.sort(byId) }
  }

  applySync(workId: string, world: WorldSnapshot, originals: ReturnType<typeof chapterSources>) {
    for (const entry of world.entries) this.save({ ...entry, workId })
    for (const record of world.references) {
      if (!('deleted' in record)) this.changeReference({ action: 'save', workId, reference: record })
      else {
        const owner = this.db.prepare<[string], string>('SELECT work_id FROM world_references WHERE id = ?').pluck().get(record.id)
        if (owner && owner !== workId) throw new SyncError('引用 ID 与其他作品冲突。')
        this.db.prepare('DELETE FROM world_references WHERE id = ?').run(record.id)
        this.markRemoved(workId, record.id, 'reference')
      }
    }
    const chapters = new Map<string, TextChapter & { digest: string }>()
    for (const record of world.sources) {
      const previous = this.db.prepare<[string], { workId: string; entryId: string; evidence: string | null }>(`
        SELECT e.work_id AS workId, s.entry_id AS entryId, p.evidence FROM world_sources s
        JOIN world_entries e ON e.id = s.entry_id LEFT JOIN world_source_evidence p ON p.id = s.id WHERE s.id = ?
      `).get(record.id)
      if (previous && previous.workId !== workId) throw new SyncError('出处 ID 与其他作品冲突。')
      if ('deleted' in record) {
        this.db.prepare('DELETE FROM world_sources WHERE id = ?').run(record.id)
        this.markRemoved(workId, record.id, 'source')
        continue
      }
      this.clearRemoved(workId, record.id, 'source')
      this.requireEndpoint(workId, { kind: 'entry', id: record.entryId })
      if (previous?.entryId === record.entryId && previous.evidence === JSON.stringify(record.evidence)) continue
      const { chapterId } = record.evidence
      let chapter = chapters.get(chapterId)
      if (!chapter) {
        const saved = this.chapter(workId, chapterId)
        chapter = { ...saved, digest: bodyDigest(saved.body) }
        chapters.set(chapterId, chapter)
      }
      this.writeSource(record.id, record.entryId, record.evidence, receivedAnchor(chapter, record.evidence, chapter.digest, originals))
    }
  }
}
