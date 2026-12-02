const tables = [
  `CREATE TABLE auto_review_queue (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    token TEXT NOT NULL, queued_at INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0,
    cursor INTEGER NOT NULL DEFAULT 0, checkpoint TEXT
  )`,
  `CREATE TABLE auto_review_changes (
    work_id TEXT NOT NULL REFERENCES auto_review_queue(work_id) ON DELETE CASCADE,
    kind TEXT NOT NULL, id TEXT NOT NULL, previous TEXT, reference TEXT,
    PRIMARY KEY (work_id, kind, id)
  )`,
  `CREATE TABLE auto_review_reports (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  )`,
]

type Source = {
  table: string; kind: string; columns: string[]; value: string; ref?: string
  work?: string; events?: string[]; qualifier?: string
}
const sources: Source[] = [
  { table: 'chapters', kind: 'chapter', columns: ['body'], value: 'r.body',
    work: '(SELECT work_id FROM volumes WHERE id = r.volume_id)', qualifier: "NEW.body <> ''",
    events: ['INSERT', 'UPDATE'] },
  { table: 'chapters', kind: 'order', columns: ['volume_id', 'sort_order'], value: "r.volume_id || ':' || (r.sort_order - 1)",
    work: '(SELECT work_id FROM volumes WHERE id = r.volume_id)', events: ['UPDATE'] },
  { table: 'volumes', kind: 'order', columns: ['sort_order'], value: "'volume:' || (r.sort_order - 1)", events: ['UPDATE'] },
  { table: 'characters', kind: 'person', columns: ['name', 'aliases'], value: 'r.aliases', ref: 'r.name' },
  { table: 'world_entries', kind: 'entry', columns: ['kind', 'name', 'aliases'], value: 'r.aliases', ref: 'r.kind || char(31) || r.name',
    qualifier: "NEW.kind IN ('item', 'place', 'rule')" },
  { table: 'world_sources', kind: 'source', columns: ['entry_id', 'chapter_id', 'quote', 'selection_start'], value: 'r.quote', ref: 'r.entry_id || char(31) || r.chapter_id || char(31) || r.selection_start',
    work: '(SELECT work_id FROM world_entries WHERE id = r.entry_id)' },
  { table: 'continuity_facts', kind: 'continuity', columns: ['record'], value: 'r.record' },
  { table: 'secret_records', kind: 'secret', columns: ['record'], value: 'r.record' },
  { table: 'plot_records', kind: 'event', columns: ['record'], value: 'r.record' },
]

function trigger({ table, kind, columns, value, ref = 'NULL', work = 'r.work_id', qualifier, events = ['INSERT', 'UPDATE', 'DELETE'] }: Source,
  event: string) {
  const row = (event === 'DELETE' ? 'OLD' : 'NEW')
  const owner = work.replaceAll('r.', row + '.')
  const changed = columns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')
  const when = event === 'UPDATE' ? ` AND (${changed})` : event === 'INSERT' && qualifier ? ` AND (${qualifier})` : ''
  const time = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
  const previous = event === 'INSERT' ? 'NULL' : value.replaceAll('r.', 'OLD.')
  const reference = event === 'INSERT' ? 'NULL' : ref.replaceAll('r.', 'OLD.')
  return `CREATE TRIGGER auto_review_${kind}_${table}_${event.toLowerCase()}
    AFTER ${event}${event === 'UPDATE' ? ' OF ' + columns.join(', ') : ''} ON ${table}
    WHEN ${owner} IN (SELECT id FROM works)${when}
    BEGIN
      INSERT INTO auto_review_queue (work_id, token, queued_at) SELECT ${owner}, lower(hex(randomblob(16))), ${time} WHERE NOT EXISTS (SELECT 1 FROM auto_review_queue WHERE work_id = ${owner});
      UPDATE auto_review_queue SET token = lower(hex(randomblob(16))), cursor = 0, checkpoint = NULL, queued_at = ${time} WHERE work_id = ${owner};
      INSERT INTO auto_review_changes SELECT ${owner}, '${kind}', ${row}.id, ${previous}, ${reference} WHERE NOT EXISTS (SELECT 1 FROM auto_review_changes WHERE work_id = ${owner} AND kind = '${kind}' AND id = ${row}.id);
    END`
}

export const autoReviewSchema = [...tables, ...sources.flatMap((source) =>
  (source.events ?? ['INSERT', 'UPDATE', 'DELETE']).map((event) => trigger(source, event)))]
