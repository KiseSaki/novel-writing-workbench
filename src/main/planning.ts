import type Database from 'better-sqlite3'
import type {
  ChapterOwner, ChapterStatus, Idea, IdeaTargets, SceneCard, SceneFields, SceneWrite, TitledItem, WorkPlan,
} from '../shared/library'
import type { EvidenceSnapshot, IdeaSnapshot, PlanningSnapshot } from '../shared/webdav'
import { crossWorkIdea } from '../shared/webdav-plan.ts'
import { bodyDigest, chapterSources, evidenceSnapshot, receivedAnchor, relocateAnchor, selectedAnchor } from './text-anchor.ts'
import { SyncError } from '../shared/work-snapshot.ts'
import type { TextAnchor, TextChapter } from './text-anchor.ts'

const emptyPlan: WorkPlan = { pitch: '', genre: '', theme: '', synopsis: '', sellingPoints: '' }
const sourceFields = 'p.scene_id AS id, p.revision, p.selection_start AS start, p.selection_end AS end, ' +
  'p.quote, p.context_before AS before, p.context_after AS after'

type SceneRow = Omit<SceneFields, 'characterIds'> & { id: string }
type SourceRow = TextAnchor & { id: string }

export class Planning {
  private readonly db: Database.Database

  constructor(db: Database.Database) {
    this.db = db
  }

  private requireWork(workId: string) {
    if (!this.db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) throw new Error('作品不存在。')
  }

  private chapter({ workId, chapterId }: ChapterOwner) {
    const chapter = this.db.prepare<[string, string], { body: string; revision: number }>(`
      SELECT c.body, c.revision FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE c.id = ? AND v.work_id = ?
    `).get(chapterId, workId)
    if (!chapter) throw new Error('章节不属于当前作品。')
    return chapter
  }

  private requirePerson(workId: string, characterId: string) {
    if (!this.db.prepare('SELECT 1 FROM characters WHERE id = ? AND work_id = ?').get(characterId, workId)) {
      throw new Error('人物不属于当前作品。')
    }
  }

  ideas(workId: string | null): Idea[] {
    return this.db.prepare<[string | null], Idea>(`
      SELECT id, body, work_id AS workId, chapter_id AS chapterId, character_id AS characterId
      FROM ideas WHERE work_id IS ? ORDER BY created_at DESC, id
    `).all(workId)
  }

  ideaChapters(workId: string): IdeaTargets['chapters'] {
    this.requireWork(workId)
    return this.db.prepare<[string], TitledItem & { volumeTitle: string }>(`
      SELECT c.id, c.title, v.title AS volumeTitle FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? ORDER BY v.sort_order, c.sort_order
    `).all(workId)
  }

  saveIdea(idea: Idea) {
    this.db.transaction(() => {
      const { workId, chapterId, characterId } = idea
      if (workId) {
        this.requireWork(workId)
        if (chapterId) this.chapter({ workId, chapterId })
        if (characterId) this.requirePerson(workId, characterId)
      } else if (chapterId || characterId) {
        throw new Error('请先选择作品。')
      }
      const previous = this.db.prepare<[string], { workId: string | null }>('SELECT work_id AS workId FROM ideas WHERE id = ?').get(idea.id)
      if (previous?.workId && previous.workId !== workId) {
        this.db.prepare('INSERT OR IGNORE INTO idea_departures VALUES (?, ?)').run(previous.workId, idea.id)
      }
      if (workId) this.db.prepare('DELETE FROM idea_departures WHERE work_id = ? AND idea_id = ?').run(workId, idea.id)
      this.db.prepare(`
        INSERT INTO ideas (id, body, work_id, chapter_id, character_id, created_at)
        VALUES (@id, @body, @workId, @chapterId, @characterId, @createdAt)
        ON CONFLICT (id) DO UPDATE SET
          body = excluded.body, work_id = excluded.work_id, chapter_id = excluded.chapter_id,
          character_id = excluded.character_id
      `).run({ ...idea, createdAt: Date.now() })
    }).immediate()
  }

  readPlan(workId: string): WorkPlan {
    this.requireWork(workId)
    return this.savedPlan(workId) ?? { ...emptyPlan }
  }

  private savedPlan(workId: string) {
    return this.db.prepare<[string], WorkPlan>(`
      SELECT pitch, genre, theme, synopsis, selling_points AS sellingPoints FROM work_plans WHERE work_id = ?
    `).get(workId)
  }

  savePlan(workId: string, plan: WorkPlan) {
    this.db.prepare(`
      INSERT INTO work_plans (work_id, pitch, genre, theme, synopsis, selling_points)
      VALUES (@workId, @pitch, @genre, @theme, @synopsis, @sellingPoints)
      ON CONFLICT (work_id) DO UPDATE SET pitch = excluded.pitch, genre = excluded.genre,
        theme = excluded.theme, synopsis = excluded.synopsis, selling_points = excluded.selling_points
    `).run({ ...plan, workId })
  }

  scenes(owner: ChapterOwner): SceneCard[] {
    const { chapterId } = owner
    const { revision } = this.chapter(owner)
    const cast = new Map<string, string[]>()
    for (const { sceneId, characterId } of this.db.prepare<[string], { sceneId: string; characterId: string }>(`
      SELECT sc.scene_id AS sceneId, sc.character_id AS characterId FROM scene_characters sc
      JOIN scenes s ON s.id = sc.scene_id WHERE s.chapter_id = ? ORDER BY sc.character_id
    `).all(chapterId)) {
      const people = cast.get(sceneId) ?? []
      people.push(characterId)
      cast.set(sceneId, people)
    }
    const sources = new Map(this.chapterSources(chapterId).map((anchor) => [anchor.id, anchor]))
    return this.db.prepare<[string], SceneRow>(`
      SELECT id, title, place, viewpoint, goal, conflict, outcome FROM scenes WHERE chapter_id = ? ORDER BY sort_order
    `).all(chapterId).map((scene) => {
      const anchor = sources.get(scene.id)
      const snapshot = !anchor && this.syncEvidence(scene.id)
      const source = anchor ? {
        quote: anchor.quote,
        location: anchor.revision === revision ? { chapterId, revision, start: anchor.start, end: anchor.end } : null,
      } : snapshot ? { quote: snapshot.quote, location: null } : null
      return { ...scene, characterIds: cast.get(scene.id) ?? [], source }
    })
  }

  saveScene(write: SceneWrite): SceneCard[] {
    return this.db.transaction(() => {
      const { chapterId, id, selection } = write
      const chapter = this.chapter(write)
      if (selection && selection.chapterId !== chapterId) throw new Error('请在场景所属章节选择正文。')
      const anchor = selection && selectedAnchor(chapter, selection)
      this.putScene(write)
      if (anchor) {
        this.saveSource(id, anchor)
        this.saveEvidence(id, evidenceSnapshot(chapterId, anchor, chapter.body))
      }
      return this.scenes(write)
    }).immediate()
  }

  private putScene({ chapterId, workId, id, characterIds, ...details }: ChapterOwner & SceneFields & { id: string }) {
    const cast = new Set(characterIds)
    for (const characterId of cast) this.requirePerson(workId, characterId)
    const saved = this.db.prepare(`
        INSERT INTO scenes (id, chapter_id, title, place, viewpoint, goal, conflict, outcome, sort_order)
        VALUES (@id, @chapterId, @title, @place, @viewpoint, @goal, @conflict, @outcome,
          (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM scenes WHERE chapter_id = @chapterId))
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, place = excluded.place, viewpoint = excluded.viewpoint,
          goal = excluded.goal, conflict = excluded.conflict, outcome = excluded.outcome
        WHERE scenes.chapter_id = excluded.chapter_id
    `).run({ ...details, chapterId, id })
    if (saved.changes !== 1) throw new Error('场景不属于当前章节。')
    this.db.prepare('DELETE FROM scene_characters WHERE scene_id = ?').run(id)
    const add = this.db.prepare('INSERT INTO scene_characters (scene_id, character_id) VALUES (?, ?)')
    for (const characterId of cast) add.run(id, characterId)
  }

  private chapterSources(chapterId: string): SourceRow[] {
    return this.db.prepare<[string], SourceRow>(`
      SELECT ${sourceFields} FROM scene_sources p JOIN scenes s ON s.id = p.scene_id WHERE s.chapter_id = ?
    `).all(chapterId)
  }

  private saveSource(id: string, anchor: TextAnchor) {
    this.db.prepare(`
      INSERT INTO scene_sources (scene_id, revision, selection_start, selection_end, quote, context_before, context_after)
      VALUES (@id, @revision, @start, @end, @quote, @before, @after)
      ON CONFLICT (scene_id) DO UPDATE SET revision = excluded.revision, selection_start = excluded.selection_start,
        selection_end = excluded.selection_end, quote = excluded.quote, context_before = excluded.context_before,
        context_after = excluded.context_after
    `).run({ ...anchor, id })
  }

  chapterRevised(chapterId: string, previous: TextChapter, body: string, restoredRevision?: number) {
    for (const anchor of this.chapterSources(chapterId)) {
      const updated = relocateAnchor(previous, body, anchor, restoredRevision)
      if (updated) this.saveSource(anchor.id, updated)
    }
  }

  private syncEvidence(id: string): EvidenceSnapshot | undefined {
    const raw = this.db.prepare<[string], string>('SELECT evidence FROM scene_sync_evidence WHERE scene_id = ?').pluck().get(id)
    return raw && JSON.parse(raw)
  }

  private saveEvidence(id: string, evidence: EvidenceSnapshot) {
    this.db.prepare('INSERT OR REPLACE INTO scene_sync_evidence VALUES (?, ?)').run(id, JSON.stringify(evidence))
  }

  snapshot(workId: string): PlanningSnapshot | undefined {
    const plan = this.savedPlan(workId) ?? null
    const filed = this.db.prepare<[string], Exclude<IdeaSnapshot, { deleted: true }>>(`
      SELECT id, body, chapter_id AS chapterId, character_id AS characterId, created_at AS createdAt FROM ideas WHERE work_id = ?
    `).all(workId)
    const departures = this.db.prepare<[string], string>('SELECT idea_id FROM idea_departures WHERE work_id = ?').pluck().all(workId)
    const ideas = [...filed, ...departures.map((id) => ({ id, deleted: true as const }))].sort((a, b) => a.id < b.id ? -1 : 1)
    const progress = this.db.prepare<[string], { chapterId: string; status: ChapterStatus }>(`
      SELECT c.id AS chapterId, p.status FROM chapter_progress p JOIN chapters c ON c.id = p.chapter_id
      JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ? ORDER BY c.id
    `).all(workId)
    const chapters = this.db.prepare<[string], TextChapter & { id: string }>(`
      SELECT c.id, c.body, c.revision FROM chapters c JOIN volumes v ON c.volume_id = v.id
      WHERE v.work_id = ? AND EXISTS (SELECT 1 FROM scenes s WHERE s.chapter_id = c.id) ORDER BY v.sort_order, c.sort_order
    `).all(workId)
    const scenes = chapters.flatMap(({ id: chapterId, revision, body }) => {
      const anchors = new Map(this.chapterSources(chapterId).map((anchor) => [anchor.id, anchor]))
      return this.scenes({ workId, chapterId }).map(({ id, source, ...fields }) => {
        const anchor = anchors.get(id)
        return { id, chapterId, ...fields,
          evidence: this.syncEvidence(id) ?? (anchor ? evidenceSnapshot(chapterId, anchor, anchor.revision === revision ? body : undefined) : null) }
      })
    })
    if (plan || ideas.length || scenes.length || progress.length) return { plan, ideas, scenes, progress }
  }

  applySync(workId: string, planning: PlanningSnapshot, originals: ReturnType<typeof chapterSources>) {
    if (this.hasOtherOwner(workId, planning)) throw new SyncError(crossWorkIdea)
    if (planning.plan) this.savePlan(workId, planning.plan)
    for (const idea of planning.ideas) {
      if ('deleted' in idea) {
        this.db.prepare('DELETE FROM ideas WHERE id = ? AND work_id = ?').run(idea.id, workId)
        this.db.prepare('INSERT OR IGNORE INTO idea_departures VALUES (?, ?)').run(workId, idea.id)
        continue
      }
      this.saveIdea({ ...idea, workId })
      this.db.prepare('UPDATE ideas SET created_at = ? WHERE id = ?').run(idea.createdAt, idea.id)
    }
    // 先挪开当前序号，再按快照顺序落定；快照缺项时保留本机卡片。
    const byChapter = new Map<string, typeof planning.scenes>()
    for (const scene of planning.scenes) {
      const cards = byChapter.get(scene.chapterId) ?? []
      cards.push(scene)
      byChapter.set(scene.chapterId, cards)
    }
    for (const [chapterId, cards] of byChapter) {
      const chapter = this.chapter({ workId, chapterId })
      const hash = bodyDigest(chapter.body)
      const offset = this.db.prepare<[string], number>('SELECT COALESCE(MAX(sort_order), 0) FROM scenes WHERE chapter_id = ?').pluck().get(chapterId)!
      this.db.prepare('UPDATE scenes SET sort_order = sort_order + ? WHERE chapter_id = ?').run(offset + cards.length, chapterId)
      for (const [index, { evidence, ...scene }] of cards.entries()) {
        this.db.prepare(`UPDATE scenes SET chapter_id = ?, sort_order = (SELECT COALESCE(MAX(sort_order), 0) + 1
          FROM scenes WHERE chapter_id = ?) WHERE id = ? AND chapter_id <> ? AND chapter_id IN (
            SELECT c.id FROM chapters c JOIN volumes v ON v.id = c.volume_id WHERE v.work_id = ?
          )`).run(chapterId, chapterId, scene.id, chapterId, workId)
        this.putScene({ ...scene, workId })
        this.db.prepare('UPDATE scenes SET sort_order = ? WHERE id = ?').run(index + 1, scene.id)
        if (evidence) {
          const previous = this.syncEvidence(scene.id)
          const anchor = receivedAnchor(chapter, evidence, hash, originals)
          if (anchor) this.saveSource(scene.id, anchor)
          else if (JSON.stringify(previous) !== JSON.stringify(evidence)) this.db.prepare('DELETE FROM scene_sources WHERE scene_id = ?').run(scene.id)
          this.saveEvidence(scene.id, evidence)
        } else {
          this.db.prepare('DELETE FROM scene_sources WHERE scene_id = ?').run(scene.id)
          this.db.prepare('DELETE FROM scene_sync_evidence WHERE scene_id = ?').run(scene.id)
        }
      }
    }
    for (const { chapterId, status } of planning.progress) {
      this.chapter({ workId, chapterId })
      this.db.prepare('INSERT OR REPLACE INTO chapter_progress VALUES (?, ?)').run(chapterId, status)
    }
  }

  hasOtherOwner(workId: string, planning?: PlanningSnapshot) {
    if (!planning?.ideas.length) return false
    const other = this.db.prepare('SELECT 1 FROM ideas WHERE id = ? AND work_id <> ?')
    return planning.ideas.some((idea) => !('deleted' in idea) && other.get(idea.id, workId))
  }
}
