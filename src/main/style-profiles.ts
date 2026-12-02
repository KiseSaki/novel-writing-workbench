import type Database from 'better-sqlite3'
import { bodyDigest } from './text-anchor.ts'
import { AnalysisUserError } from './analysis-error.ts'
import { styleInputLimit, stylePeopleLimit, styleSampleLimit, styleUnavailable } from '../shared/style-profile.ts'
import type { StyleChapter, StyleInput, StyleProfile, StyleSource, StyleState } from '../shared/style-profile'
import type { TitledItem } from '../shared/library'

export function styleSources({ samples }: StyleInput): StyleSource[] {
  return samples.map(({ id, title, revision, body }) => ({ chapterId: id, title, revision, bodyHash: bodyDigest(body) }))
}

export class StyleProfiles {
  private readonly db: Database.Database

  constructor(db: Database.Database) { this.db = db }

  read(workId: string): StyleProfile | null {
    const row = this.db.prepare<[string], { record: string }>('SELECT record FROM style_profiles WHERE work_id = ?').get(workId)
    return row ? JSON.parse(row.record) : null
  }

  put(workId: string, profile: StyleProfile) {
    this.db.prepare(`
      INSERT INTO style_profiles (work_id, record) VALUES (?, ?)
      ON CONFLICT (work_id) DO UPDATE SET record = excluded.record
    `).run(workId, JSON.stringify(profile))
  }

  state(workId: string, profile = this.read(workId)): StyleState {
    const chapters = this.db.prepare<[string], StyleChapter>(`
      SELECT c.id, c.title, v.title AS volume, c.revision FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? AND c.body <> '' ORDER BY v.sort_order, c.sort_order
    `).all(workId)
    const changedSamples = (profile?.samples ?? []).filter(({ chapterId, bodyHash }) => {
      const row = this.sample(workId, chapterId)
      return !row || bodyDigest(row.body) !== bodyHash
    }).map(({ chapterId }) => chapterId)
    return { profile, changedSamples, chapters }
  }

  private sample(workId: string, chapterId: string) {
    return this.db.prepare<[string, string], StyleInput['samples'][number]>(`
      SELECT c.id, c.title, v.title AS volume, c.revision, c.body FROM chapters c JOIN volumes v ON v.id = c.volume_id
      WHERE v.work_id = ? AND c.id = ?
    `).get(workId, chapterId)
  }

  input(workId: string, chapters: string[], people: string[], available: TitledItem[]): StyleInput {
    if (!chapters.length || chapters.length > styleSampleLimit || new Set(chapters).size !== chapters.length ||
      people.length > stylePeopleLimit || new Set(people).size !== people.length) throw new AnalysisUserError(styleUnavailable)
    const input = {
      samples: chapters.map((id) => {
        const sample = this.sample(workId, id)
        if (!sample) throw new AnalysisUserError(styleUnavailable)
        if (!sample.body.trim()) throw new AnalysisUserError('样章没有已保存的正文，请换一章。')
        return sample
      }),
      people: people.map((id) => {
        const person = available.find((item) => item.id === id)
        if (!person) throw new AnalysisUserError(styleUnavailable)
        return { id, title: person.title }
      }),
    }
    if (JSON.stringify(input).length > styleInputLimit) throw new AnalysisUserError('样章超过单次发送上限，请减少所选章节。')
    return input
  }
}
