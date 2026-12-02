import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { AnalysisDecision } from '../shared/chapter-analysis'
import { AnalysisUserError } from './analysis-error.ts'
import { bodyDigest, chapterSources, evidenceSnapshot, projectEditedCharacter, receivedAnchor, storedWork, workChapterAnchor } from './text-anchor.ts'
import type { TextAnchor, TextChapter } from './text-anchor.ts'
import type {
  CharacterCard, CharacterDetails, CharacterOccurrence, CharacterProfile, CharacterWrite, OccurrenceChange,
} from '../shared/library'
import type { CharacterSnapshot, EvidenceSnapshot, OccurrenceSnapshot, RecordedOccurrence } from '../shared/webdav'
import { orderedDetails, SyncError } from '../shared/work-snapshot.ts'

type EvidenceRow = TextAnchor & { id: string }
type ProfileRow = Omit<CharacterProfile, 'aliases' | 'details'> & { aliases: string; details: string | null }
type OccurrenceRow = Omit<CharacterOccurrence, 'location' | 'originalOrder'> & TextAnchor & {
  currentRevision: number; located: number; sourceHash: string | null; sourceStart: number | null
}
type SyncRow = EvidenceRow & Omit<RecordedOccurrence, 'evidence'> & { evidence: string | null }

const evidenceFields = 'o.revision, o.selection_start AS start, o.selection_end AS end, o.quote, ' +
  'o.context_before AS before, o.context_after AS after'

function profile({ aliases, details, ...row }: ProfileRow): CharacterProfile {
  return { ...row, aliases: JSON.parse(aliases) as string[], ...(details ? { details: JSON.parse(details) as CharacterDetails } : {}) }
}

export class Characters {
  private readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
  }

  list(workId: string): CharacterProfile[] {
    return this.db.prepare<[string], ProfileRow>(`
      SELECT p.id, p.name, p.aliases, p.notes, d.details FROM characters p
      LEFT JOIN character_details d ON d.character_id = p.id WHERE p.work_id = ? ORDER BY p.name, p.id
    `).all(workId).map(profile)
  }

  private person(workId: string, id: string): CharacterProfile {
    const row = this.db.prepare<[string, string], ProfileRow>(`
      SELECT p.id, p.name, p.aliases, p.notes, d.details FROM characters p
      LEFT JOIN character_details d ON d.character_id = p.id WHERE p.work_id = ? AND p.id = ?
    `).get(workId, id)
    if (!row) throw new Error('人物不属于当前作品。')
    return profile(row)
  }

  read(workId: string, id: string): CharacterCard {
    return this.db.transaction(() => {
      const person = this.person(workId, id)
      const occurrences = this.db.prepare<[string, string], OccurrenceRow>(`
        SELECT o.id, o.kind, c.id AS chapterId, c.title AS chapterTitle, c.revision AS currentRevision,
          COALESCE(s.located, 1) AS located, ${evidenceFields},
          CASE WHEN json_extract(s.evidence, '$.chapterId') = c.id THEN json_extract(s.evidence, '$.bodyHash') END AS sourceHash,
          json_extract(s.evidence, '$.start') AS sourceStart
        FROM character_occurrences o JOIN chapters c ON c.id = o.chapter_id JOIN volumes v ON v.id = c.volume_id
        LEFT JOIN character_webdav_occurrences s ON s.id = o.id
        WHERE o.character_id = ? AND v.work_id = ?
        ORDER BY v.sort_order, c.sort_order, o.selection_start, o.selection_end, o.id
      `).all(id, workId).map(({ currentRevision, located, revision, start, end, sourceHash, sourceStart, ...item }): CharacterOccurrence => ({
        ...item, location: located && currentRevision === revision ? { chapterId: item.chapterId, revision, start, end } : null,
        ...(item.kind === 'appearance' && sourceHash && /^[0-9a-f]{64}$/u.test(sourceHash) && typeof sourceStart === 'number' &&
          Number.isSafeInteger(sourceStart) && sourceStart >= 0 ? { originalOrder: { bodyHash: sourceHash, start: sourceStart } } : {}),
      }))
      return { ...person, details: person.details ?? {}, occurrences }
    })()
  }

  save(write: CharacterWrite): string {
    return this.db.transaction(() => {
      const { id, workId, name, notes, details } = write
      const aliases = JSON.stringify([...new Set(write.aliases.map((alias) => alias.trim()).filter((alias) => alias && alias !== name))])
      const identity = id ?? randomUUID()
      if (id) {
        const updated = this.db.prepare('UPDATE characters SET name = ?, aliases = ?, notes = ? WHERE id = ? AND work_id = ?')
          .run(name, aliases, notes, id, workId)
        if (updated.changes !== 1) throw new Error('人物不属于当前作品。')
      } else {
        this.db.prepare('INSERT INTO characters (id, work_id, name, aliases, notes) VALUES (?, ?, ?, ?, ?)')
          .run(identity, workId, name, aliases, notes)
      }
      if (details) this.db.prepare(`
        INSERT INTO character_details (character_id, details) VALUES (?, ?)
        ON CONFLICT (character_id) DO UPDATE SET details = excluded.details
      `).run(identity, JSON.stringify(details))
      return identity
    }).immediate()
  }

  private updateEvidence(id: string, anchor: TextAnchor) {
    this.db.prepare(`UPDATE character_occurrences SET revision = @revision, selection_start = @start,
      selection_end = @end, quote = @quote, context_before = @before, context_after = @after WHERE id = @id`)
      .run({ ...anchor, id })
  }

  private savedEvidence(id: string, workId: string, evidence: EvidenceSnapshot | null, located: boolean) {
    this.db.prepare(`INSERT INTO character_webdav_occurrences VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET evidence = excluded.evidence, located = excluded.located
      WHERE work_id = excluded.work_id`).run(id, workId, evidence && JSON.stringify(evidence), Number(located))
  }

  private chapterContent(chapterId: string) {
    return this.db.prepare<[string], TextChapter>('SELECT body, revision FROM chapters WHERE id = ?').get(chapterId)!
  }

  private capture(chapterId: string, anchor: TextAnchor) {
    return evidenceSnapshot(chapterId, anchor, this.chapterContent(chapterId).body)
  }

  private register(workId: string, characterId: string, chapterId: string, kind: CharacterOccurrence['kind'], anchor: TextAnchor,
    source: 'manual' | 'analysis') {
    const fields = { ...anchor, chapterId, characterId, kind }
    const existing = this.db.prepare<typeof fields, { id: string }>(`SELECT o.id FROM character_occurrences o
      LEFT JOIN character_webdav_occurrences s ON s.id = o.id
      WHERE character_id = @characterId AND chapter_id = @chapterId AND kind = @kind AND revision = @revision
      AND selection_start = @start AND selection_end = @end AND quote = @quote AND COALESCE(s.located, 1) = 1 ORDER BY o.id LIMIT 1`).get(fields)
    if (existing) return existing.id
    const id = randomUUID()
    this.db.prepare(`INSERT INTO character_occurrences
      (id, character_id, chapter_id, kind, revision, selection_start, selection_end, quote, context_before, context_after, source)
      VALUES (@id, @characterId, @chapterId, @kind, @revision, @start, @end, @quote, @before, @after, @source)`)
      .run({ ...fields, id, source })
    this.savedEvidence(id, workId, this.capture(chapterId, anchor), true)
    return id
  }

  acceptAnalysis({ workId, chapterId, kind, target, alias }: Extract<AnalysisDecision, { action: 'accept' }>, anchor: TextAnchor) {
    const characterId = 'id' in target ? target.id : this.save({ workId, name: target.name, aliases: [], notes: '' })
    let person: CharacterProfile
    try {
      person = this.person(workId, characterId)
    } catch {
      throw new AnalysisUserError('所选人物不属于当前作品，请重新选择。')
    }
    if (target.name !== person.name) throw new AnalysisUserError('所选人物已更名，请重新打开候选核对归属。')
    if (alias && alias !== person.name && !person.aliases.includes(alias)) {
      this.db.prepare('UPDATE characters SET aliases = ? WHERE id = ?')
        .run(JSON.stringify([...person.aliases, alias]), characterId)
    }
    return this.register(workId, characterId, chapterId, kind, anchor, 'analysis')
  }

  change(change: OccurrenceChange) {
    this.db.transaction(() => {
      const { workId } = change
      if (change.action === 'register') {
        this.person(workId, change.characterId)
        const anchor = workChapterAnchor(this.db, workId, change.selection)
        this.register(workId, change.characterId, change.selection.chapterId, change.kind, anchor, 'manual')
        return
      }
      const { id } = change
      const record = this.db.prepare<[string, string], { chapterId: string }>(`
        SELECT o.chapter_id AS chapterId FROM character_occurrences o
        JOIN characters p ON p.id = o.character_id WHERE o.id = ? AND p.work_id = ?
      `).get(id, workId)
      if (!record) throw new Error('人物记录不属于当前作品。')
      if (change.action === 'correct') {
        this.person(workId, change.characterId)
        this.db.prepare('UPDATE character_occurrences SET character_id = ?, kind = ? WHERE id = ?')
          .run(change.characterId, change.kind, id)
      } else if (change.action === 'reselect') {
        if (change.selection.chapterId !== record.chapterId) throw new Error('请在原出处章节重选。')
        const anchor = workChapterAnchor(this.db, workId, change.selection)
        this.updateEvidence(id, anchor)
        this.savedEvidence(id, workId, this.capture(record.chapterId, anchor), true)
      } else {
        this.db.prepare('DELETE FROM character_occurrences WHERE id = ?').run(id)
        this.savedEvidence(id, workId, null, false)
      }
    }).immediate()
  }

  chapterRevised(chapterId: string, previous: TextChapter, body: string, synced = false, restored = false) {
    const anchors = this.db.prepare<[string], EvidenceRow & { evidence: string | null; located: number; workId: string | null }>(`
      SELECT o.id, s.evidence, s.work_id AS workId, COALESCE(s.located, 1) AS located, ${evidenceFields}
      FROM character_occurrences o
      LEFT JOIN character_webdav_occurrences s ON s.id = o.id
      WHERE o.chapter_id = ?
    `).all(chapterId)
    const digest = anchors.length ? bodyDigest(body) : undefined
    for (const anchor of anchors) {
      const source = anchor.evidence ? JSON.parse(anchor.evidence) as EvidenceSnapshot : undefined
      // 待定位记录只在回退历史或同步完整原版时恢复；普通桌面编辑不重新确认旧出处。
      if (source && digest && source.bodyHash === digest && (restored || synced || (anchor.located && anchor.revision === previous.revision))) {
        const restored = receivedAnchor({ body, revision: previous.revision + 1 }, source, digest, () => undefined)
        if (restored) {
          this.updateEvidence(anchor.id, restored)
          if (!anchor.located && anchor.workId) this.savedEvidence(anchor.id, anchor.workId, source, true)
          continue
        }
      }
      const relocated = anchor.located ? projectEditedCharacter(previous, body, anchor, !synced) : undefined
      if (relocated) this.updateEvidence(anchor.id, relocated)
    }
  }

  syncSnapshot(workId: string): CharacterSnapshot | undefined {
    const people = this.list(workId).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .map(({ id, name, aliases, notes, details }) => ({ id, name, aliases, notes, ...(details ? { details: orderedDetails(details) } : {}) }))
    const occurrences = this.syncOccurrences(workId)
    if (people.length || occurrences.length) return { people, occurrences }
  }

  initializeSyncEvidence() {
    const works = this.db.prepare<[], { workId: string }>(`
      SELECT DISTINCT p.work_id AS workId FROM character_occurrences o JOIN characters p ON p.id = o.character_id
    `).all()
    // 在迁移事务中固定旧证据，保留既有位置和原书库修订。
    for (const { workId } of works) for (const item of this.syncOccurrences(workId)) {
      if ('evidence' in item) this.savedEvidence(item.id, workId, item.evidence, true)
    }
  }

  private syncOccurrences(workId: string): OccurrenceSnapshot[] {
    const records = this.db.prepare<[string], SyncRow & { chapterId: string }>(`
      SELECT o.id, o.character_id AS characterId, o.kind, o.source, o.chapter_id AS chapterId, s.evidence, ${evidenceFields}
      FROM character_occurrences o JOIN characters p ON p.id = o.character_id
      LEFT JOIN character_webdav_occurrences s ON s.id = o.id WHERE p.work_id = ?
    `).all(workId)
    const chapters = new Map<string, TextChapter>()
    const sources = new Map<string, { body: string; digest: string } | null>()
    const historic = this.db.prepare<[string, number], { body: string }>(`
      SELECT body FROM chapter_versions WHERE chapter_id = ? AND revision = ? ORDER BY created_at DESC LIMIT 1
    `)
    const occurrences: OccurrenceSnapshot[] = records.map(({ id, characterId, kind, source, evidence, chapterId, ...anchor }) => {
      if (evidence) return { id, characterId, kind, source, evidence: JSON.parse(evidence) as EvidenceSnapshot }
      let chapter = chapters.get(chapterId)
      if (!chapter) chapters.set(chapterId, chapter = this.chapterContent(chapterId))
      const key = `${chapterId}:${anchor.revision}`
      let original = sources.get(key)
      if (original === undefined) {
        const body = anchor.revision === chapter.revision ? chapter.body : historic.get(chapterId, anchor.revision)?.body
        sources.set(key, original = body === undefined ? null : { body, digest: bodyDigest(body) })
      }
      return { id, characterId, kind, source, evidence: evidenceSnapshot(chapterId, anchor, original?.body, original?.digest) }
    })
    for (const { id } of this.db.prepare<[string], { id: string }>(
      'SELECT id FROM character_webdav_occurrences WHERE work_id = ? AND evidence IS NULL',
    ).all(workId)) occurrences.push({ id, deleted: true })
    occurrences.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    return occurrences
  }

  revalidatePreviousLocations() {
    const records = this.db.prepare<[], { id: string; workId: string; evidence: string; revision: number; start: number; end: number }>(`
      SELECT s.id, s.work_id AS workId, s.evidence, o.revision, o.selection_start AS start, o.selection_end AS end
      FROM character_webdav_occurrences s JOIN character_occurrences o ON o.id = s.id
      JOIN chapters c ON c.id = o.chapter_id WHERE s.located = 1 AND c.revision = o.revision
    `).all()
    const bindings = this.db.prepare<[string], { base: string }>('SELECT base FROM webdav_works WHERE work_id = ? AND base IS NOT NULL')
    const archives = new Map<string, ReturnType<typeof chapterSources>>()
    const chapters = new Map<string, TextChapter & { digest: string }>()
    for (const record of records) {
      const source = JSON.parse(record.evidence) as EvidenceSnapshot
      let originals = archives.get(record.workId)
      if (!originals) {
        originals = chapterSources(undefined, ...bindings.all(record.workId).map(({ base }) => storedWork(base, record.workId)))
        archives.set(record.workId, originals)
      }
      const chapter = this.syncChapter(chapters, source.chapterId)
      const verified = receivedAnchor(chapter, source, chapter.digest, originals)
      if (verified?.start === record.start && verified.end === record.end) continue
      // 旧候选曾把定位写到异处同文。撤销跳转并恢复作者确认的摘录，等待重选。
      this.updateEvidence(record.id, { ...source, revision: record.revision })
      this.savedEvidence(record.id, record.workId, source, false)
    }
  }

  private syncChapter(chapters: Map<string, TextChapter & { digest: string }>, chapterId: string) {
    let chapter = chapters.get(chapterId)
    if (!chapter) {
      const text = this.chapterContent(chapterId)
      chapters.set(chapterId, chapter = { ...text, digest: bodyDigest(text.body) })
    }
    return chapter
  }

  applySync(workId: string, incoming: CharacterSnapshot, current: CharacterSnapshot | undefined,
    originals: ReturnType<typeof chapterSources>) {
    const scopeError = '远端人物或记录 ID 与其他作品冲突。已暂停同步，本机稿保持原样。'
    const oldPeople = new Map(current?.people.map((person) => [person.id, person]))
    const oldRecords = new Map(current?.occurrences.map((item) => [item.id, item]))
    const personScope = this.db.prepare<[string], { workId: string }>('SELECT work_id AS workId FROM characters WHERE id = ?')
    const writePerson = this.db.prepare(`INSERT INTO characters VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, aliases = excluded.aliases, notes = excluded.notes`)
    const writeDetails = this.db.prepare(`INSERT INTO character_details VALUES (?, ?)
      ON CONFLICT (character_id) DO UPDATE SET details = excluded.details`)
    for (const person of incoming.people) {
      const { id, name, aliases, notes, details } = person
      if (JSON.stringify(oldPeople.get(id)) === JSON.stringify(person)) continue
      const scope = personScope.get(id)
      if (scope && scope.workId !== workId) throw new SyncError(scopeError)
      writePerson.run(id, workId, name, JSON.stringify(aliases), notes)
      if (details) writeDetails.run(id, JSON.stringify(details))
    }
    const recordScope = this.db.prepare<[string, string], { workId: string }>(`
      SELECT p.work_id AS workId FROM character_occurrences o JOIN characters p ON p.id = o.character_id WHERE o.id = ?
      UNION ALL SELECT work_id FROM character_webdav_occurrences WHERE id = ?
    `)
    const deleteRecord = this.db.prepare('DELETE FROM character_occurrences WHERE id = ?')
    const updateRecord = this.db.prepare('UPDATE character_occurrences SET character_id = ?, kind = ?, source = ? WHERE id = ?')
    const writeRecord = this.db.prepare(`INSERT INTO character_occurrences
      (id, character_id, chapter_id, kind, revision, selection_start, selection_end, quote, context_before, context_after, source)
      VALUES (@id, @characterId, @chapterId, @kind, @revision, @start, @end, @quote, @before, @after, @source)
      ON CONFLICT (id) DO UPDATE SET character_id = excluded.character_id, chapter_id = excluded.chapter_id,
      kind = excluded.kind, revision = excluded.revision, selection_start = excluded.selection_start, selection_end = excluded.selection_end,
      quote = excluded.quote, context_before = excluded.context_before, context_after = excluded.context_after, source = excluded.source`)
    const chapters = new Map<string, TextChapter & { digest: string }>()
    for (const item of incoming.occurrences) {
      const previous = oldRecords.get(item.id)
      if (JSON.stringify(previous) === JSON.stringify(item)) continue
      if (recordScope.all(item.id, item.id).some((scope) => scope.workId !== workId)) throw new SyncError(scopeError)
      if ('deleted' in item) {
        deleteRecord.run(item.id)
        this.savedEvidence(item.id, workId, null, false)
        continue
      }
      const { id, characterId, kind, source, evidence } = item
      if (previous && 'evidence' in previous && JSON.stringify(previous.evidence) === JSON.stringify(evidence)) {
        updateRecord.run(characterId, kind, source, id)
        continue
      }
      const chapter = this.syncChapter(chapters, evidence.chapterId)
      const anchor = receivedAnchor(chapter, evidence, chapter.digest, originals)
      // 未定位记录保留原摘录。located 单独标记，避免把别端选区当作本机位置。
      writeRecord.run({ ...evidence, ...anchor, revision: chapter.revision, id, characterId, kind, source })
      this.savedEvidence(id, workId, evidence, Boolean(anchor))
    }
  }
}
