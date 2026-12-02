import type Database from 'better-sqlite3'
import type { TitledItem } from '../shared/library'
import { attachVersion, newerSeries, pinReference, prepareSeriesChange, staleSeries } from '../shared/series.ts'
import type { SeriesChange, SeriesInfo, SeriesSnapshot, SeriesState, SharedPin, SharedVersion } from '../shared/series'

export const seriesSchema = [
  'CREATE TABLE series_catalog (id TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL)',
  'CREATE TABLE shared_world_versions (id TEXT PRIMARY KEY NOT NULL, series_id TEXT NOT NULL REFERENCES series_catalog(id), record TEXT NOT NULL)',
  'CREATE TABLE work_series (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE, series_id TEXT REFERENCES series_catalog(id), pins TEXT NOT NULL)',
]

export class Series {
  private readonly db: Database.Database

  constructor(db: Database.Database) { this.db = db }

  private records<T>(sql: string, ...args: string[]): T[] {
    return this.db.prepare<string[], string>(sql).pluck().all(...args).map((record) => JSON.parse(record))
  }

  snapshot(workId: string): SeriesSnapshot | undefined {
    const row = this.db.prepare<[string], { info: string | null; pins: string }>(`
      SELECT c.record AS info, w.pins FROM work_series w LEFT JOIN series_catalog c ON c.id = w.series_id WHERE w.work_id = ?
    `).get(workId)
    if (!row) return
    const info: SeriesInfo | null = row.info && JSON.parse(row.info)
    const pins: SharedPin[] = JSON.parse(row.pins)
    return { info, pins: pins.map((pin) => attachVersion(pin, info!.id,
      this.records<SharedVersion>('SELECT record FROM shared_world_versions WHERE id = ?', pin.versionId)[0])) }
  }

  state(workId: string): SeriesState {
    const work = this.db.prepare<[string], TitledItem>('SELECT id, title FROM works WHERE id = ?').get(workId)
    if (!work) throw new Error('这部作品已找不到，请返回书架。')
    const snapshot = this.snapshot(workId)
    const id = snapshot?.info?.id
    const members = id ? this.db.prepare<[string], TitledItem & { pins: string }>(`
      SELECT w.id, w.title, s.pins FROM works w JOIN work_series s ON s.work_id = w.id WHERE s.series_id = ? ORDER BY w.title, w.id
    `).all(id).map(({ pins, ...member }) => ({ ...member, pins: JSON.parse(pins) })) : []
    return { work, snapshot, members, catalog: this.records('SELECT record FROM series_catalog ORDER BY id'),
      versions: id ? this.records('SELECT record FROM shared_world_versions WHERE series_id = ? ORDER BY id', id) : [] }
  }

  save(workId: string, change: SeriesChange) {
    this.db.transaction(() => {
      const { next, published } = prepareSeriesChange(this.state(workId), change)
      this.apply(workId, next, published)
    }).immediate()
  }

  private putVersion(version: SharedVersion) {
    const existing = this.records<SharedVersion>('SELECT record FROM shared_world_versions WHERE id = ?', version.id)[0]
    if (existing && JSON.stringify(existing) !== JSON.stringify(version)) {
      throw new Error('同一共享固定版存在不同内容，请核对副本。')
    }
    if (!existing) this.db.prepare('INSERT INTO shared_world_versions VALUES (?, ?, ?)')
      .run(version.id, version.seriesId, JSON.stringify(version))
  }

  recover(workId: string, version: SharedVersion) {
    this.db.transaction(() => {
      const snapshot = this.snapshot(workId)
      const pin = snapshot?.pins.find(({ versionId }) => versionId === version.id)
      if (!pin || !snapshot?.info) throw new Error(staleSeries)
      attachVersion(pin, snapshot.info.id, version)
      this.putVersion(version)
    }).immediate()
  }

  apply(workId: string, snapshot: SeriesSnapshot, published?: SharedVersion) {
    const { info, pins } = snapshot
    if (info) {
      const existing = this.records<SeriesInfo>('SELECT record FROM series_catalog WHERE id = ?', info.id)[0]
      if (!existing || newerSeries(existing, info) === info) {
        this.db.prepare('INSERT INTO series_catalog VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record')
          .run(info.id, JSON.stringify(info))
      }
      if (published) this.putVersion(published)
      for (const { fixed } of pins) if (fixed) this.putVersion(fixed)
    }
    this.db.prepare(`INSERT INTO work_series VALUES (?, ?, ?) ON CONFLICT (work_id) DO UPDATE SET
      series_id = excluded.series_id, pins = excluded.pins`).run(workId, info?.id ?? null, JSON.stringify(pins.map(pinReference)))
  }
}
