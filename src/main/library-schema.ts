import Database from 'better-sqlite3'
import { Characters } from './characters.ts'
import { autoReviewSchema } from './auto-review-schema.ts'
import { seriesSchema } from './series.ts'

const applicationId = 0x4e575742
const schemaVersion = 40
const readerRecordsSchema = [
  `CREATE TABLE reader_feedback (
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, key TEXT NOT NULL, record TEXT NOT NULL,
    PRIMARY KEY (work_id, key)
  )`,
  `CREATE TABLE income_rows (key TEXT PRIMARY KEY NOT NULL, scope TEXT NOT NULL, record TEXT NOT NULL)`,
  `CREATE TABLE income_consent (destination TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (destination, scope))`,
]
const revisionImpactSchema = `CREATE TABLE revision_explanations (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (work_id, id)
)`
const storyRouteSchema = `CREATE TABLE story_routes (
  work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  record TEXT NOT NULL
)`
const blindReadingSchema = `CREATE TABLE blind_reading_rounds (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (work_id, id)
)`
const testimonySql = [
  `CREATE TABLE testimony_records (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  )`,
  'CREATE INDEX testimony_records_by_work ON testimony_records (work_id, id)',
]
const deskSchema = `CREATE TABLE writing_desk (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (work_id, id)
)`
const draftSchema = deskSchema.replace('writing_desk', 'draft_notebook')
const publicationSchema = deskSchema.replace('writing_desk', 'publication_records')
const chapterFlowSchema = `CREATE TABLE chapter_flow (
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  record TEXT NOT NULL,
  absorbed_id TEXT UNIQUE REFERENCES chapters(id) ON DELETE CASCADE,
  PRIMARY KEY (work_id, id)
)`
const activeChapterSchema = `CREATE VIEW active_chapters AS SELECT c.* FROM chapters c WHERE NOT EXISTS (
  SELECT 1 FROM chapter_flow f WHERE f.absorbed_id = c.id
)`
const handoffSchema = [
  `CREATE TABLE handoff_notes (
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (work_id, id)
  )`,
  `CREATE TABLE webdav_work_preferences (
    destination TEXT NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0, 1)),
    conflict INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)),
    PRIMARY KEY (destination, work_id)
  )`,
]

const previousTableSql = `
  CREATE TABLE works (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL
  );
  CREATE TABLE volumes (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    sort_order INTEGER NOT NULL CHECK (sort_order > 0),
    UNIQUE (work_id, sort_order)
  );
  CREATE TABLE chapters (
    id TEXT PRIMARY KEY NOT NULL,
    volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    sort_order INTEGER NOT NULL CHECK (sort_order > 0),
    body TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    updated_at INTEGER NOT NULL,
    UNIQUE (volume_id, sort_order)
  );
  CREATE TABLE chapter_positions (
    chapter_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    selection_start INTEGER NOT NULL CHECK (selection_start >= 0),
    selection_end INTEGER NOT NULL CHECK (selection_end >= selection_start),
    scroll_top REAL NOT NULL CHECK (scroll_top >= 0)
  );
  CREATE TABLE work_recents (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE
  );
  CREATE TABLE library_recent (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    work_id TEXT NOT NULL REFERENCES work_recents(work_id) ON DELETE CASCADE
  );
`

const versionColumns = `
    id TEXT PRIMARY KEY NOT NULL,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('import', 'manual', 'before-rollback', 'rollback'))`

const versionTableSql = `
  CREATE TABLE chapter_versions (${versionColumns},
    UNIQUE (chapter_id, revision)
  );
`

const outlineTableSql = `
  CREATE TABLE work_outlines (
    owner_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0)
  );
  CREATE TABLE volume_outlines (
    owner_id TEXT PRIMARY KEY NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0)
  );
  CREATE TABLE chapter_outlines (
    owner_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0)
  );
  CREATE TABLE writing_layouts (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    directory INTEGER NOT NULL CHECK (directory IN (0, 1)),
    resources INTEGER NOT NULL CHECK (resources IN (0, 1)),
    focused INTEGER NOT NULL CHECK (focused IN (0, 1))
  );
`
const versionedTableSql = previousTableSql + versionTableSql
const outlinedTableSql = versionedTableSql + outlineTableSql
const characterProfileSql = `
  CREATE TABLE characters (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    aliases TEXT NOT NULL,
    notes TEXT NOT NULL
  );
  CREATE INDEX characters_work ON characters (work_id);
`
const manualOccurrenceSql = `
  CREATE TABLE character_occurrences (
    id TEXT PRIMARY KEY NOT NULL,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('mention', 'appearance')),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    selection_start INTEGER NOT NULL CHECK (selection_start >= 0),
    selection_end INTEGER NOT NULL CHECK (selection_end > selection_start),
    quote TEXT NOT NULL CHECK (quote <> ''),
    context_before TEXT NOT NULL,
    context_after TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source = 'manual')
  );
`
const occurrenceIndexesSql = `
  CREATE INDEX character_occurrences_character ON character_occurrences (character_id);
  CREATE INDEX character_occurrences_chapter ON character_occurrences (chapter_id);
`
const characterTableSql = characterProfileSql + manualOccurrenceSql + occurrenceIndexesSql
const characterSchemaSql = outlinedTableSql + characterTableSql
const planningTableSql = `
  CREATE TABLE work_plans (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    pitch TEXT NOT NULL,
    genre TEXT NOT NULL,
    theme TEXT NOT NULL,
    synopsis TEXT NOT NULL,
    selling_points TEXT NOT NULL
  );
  CREATE TABLE ideas (
    id TEXT PRIMARY KEY NOT NULL,
    body TEXT NOT NULL CHECK (body <> ''),
    work_id TEXT REFERENCES works(id) ON DELETE CASCADE,
    chapter_id TEXT REFERENCES chapters(id) ON DELETE SET NULL,
    character_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    CHECK (work_id IS NOT NULL OR (chapter_id IS NULL AND character_id IS NULL))
  );
  CREATE INDEX ideas_work ON ideas (work_id, created_at);
  CREATE TABLE scenes (
    id TEXT PRIMARY KEY NOT NULL,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    place TEXT NOT NULL,
    viewpoint TEXT NOT NULL,
    goal TEXT NOT NULL,
    conflict TEXT NOT NULL,
    outcome TEXT NOT NULL,
    sort_order INTEGER NOT NULL CHECK (sort_order > 0),
    UNIQUE (chapter_id, sort_order)
  );
  CREATE TABLE scene_characters (
    scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    PRIMARY KEY (scene_id, character_id)
  );
  CREATE TABLE scene_sources (
    scene_id TEXT PRIMARY KEY NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    selection_start INTEGER NOT NULL CHECK (selection_start >= 0),
    selection_end INTEGER NOT NULL CHECK (selection_end > selection_start),
    quote TEXT NOT NULL CHECK (quote <> ''),
    context_before TEXT NOT NULL,
    context_after TEXT NOT NULL
  );
  CREATE TABLE chapter_progress (
    chapter_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('draft', 'revising', 'done'))
  );
`
const planningSchemaSql = characterSchemaSql + planningTableSql
const worldTableSql = `
  CREATE TABLE character_details (
    character_id TEXT PRIMARY KEY NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    details TEXT NOT NULL
  );
  CREATE UNIQUE INDEX characters_work_identity ON characters (work_id, id);
  CREATE TABLE world_entries (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('place', 'faction', 'item', 'technique', 'rank', 'culture', 'history', 'rule')),
    name TEXT NOT NULL,
    aliases TEXT NOT NULL,
    description TEXT NOT NULL,
    UNIQUE (work_id, id)
  );
  CREATE TABLE world_references (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    entry_id TEXT,
    character_id TEXT,
    label TEXT NOT NULL CHECK (label <> ''),
    CHECK ((entry_id IS NULL) <> (character_id IS NULL)),
    CHECK (entry_id IS NULL OR from_id <> entry_id),
    FOREIGN KEY (work_id, from_id) REFERENCES world_entries(work_id, id) ON DELETE CASCADE,
    FOREIGN KEY (work_id, entry_id) REFERENCES world_entries(work_id, id) ON DELETE CASCADE,
    FOREIGN KEY (work_id, character_id) REFERENCES characters(work_id, id) ON DELETE CASCADE
  );
  CREATE INDEX world_references_from ON world_references (work_id, from_id);
  CREATE INDEX world_references_entry ON world_references (work_id, entry_id);
  CREATE INDEX world_references_character ON world_references (work_id, character_id);
  CREATE TABLE world_sources (
    id TEXT PRIMARY KEY NOT NULL,
    entry_id TEXT NOT NULL REFERENCES world_entries(id) ON DELETE CASCADE,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    selection_start INTEGER NOT NULL CHECK (selection_start >= 0),
    selection_end INTEGER NOT NULL CHECK (selection_end > selection_start),
    quote TEXT NOT NULL CHECK (quote <> ''),
    context_before TEXT NOT NULL,
    context_after TEXT NOT NULL
  );
  CREATE INDEX world_sources_entry ON world_sources (entry_id);
  CREATE INDEX world_sources_chapter ON world_sources (chapter_id);
`
const worldSchemaSql = planningSchemaSql + worldTableSql
const writingTableSql = `
  CREATE TABLE writing_goals (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    daily_words INTEGER CHECK (daily_words IS NULL OR (typeof(daily_words) = 'integer' AND daily_words BETWEEN 1 AND 9007199254740991)),
    finish_words INTEGER CHECK (finish_words IS NULL OR (typeof(finish_words) = 'integer' AND finish_words BETWEEN 1 AND 9007199254740991))
  );
  CREATE TABLE writing_records (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    writing_date TEXT NOT NULL CHECK (writing_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    words INTEGER NOT NULL CHECK (typeof(words) = 'integer' AND words > 0)
  );
  CREATE INDEX writing_records_work_date ON writing_records (work_id, writing_date);
`
const writingSchemaSql = worldSchemaSql + writingTableSql
const analysisOccurrenceSql = manualOccurrenceSql.replace("source = 'manual'", "source IN ('manual', 'analysis')")
const analysisDecisionSql = `
  CREATE TABLE analysis_decisions (
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    batch_id TEXT NOT NULL,
    candidate_index INTEGER NOT NULL CHECK (candidate_index >= 0),
    occurrence_id TEXT,
    PRIMARY KEY (batch_id, candidate_index)
  );
`
const analysisSchemaSql = writingSchemaSql.replace(manualOccurrenceSql, analysisOccurrenceSql) + analysisDecisionSql
const webdavSql = `
  CREATE TABLE webdav_works (
    destination TEXT NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    base TEXT,
    etag TEXT,
    synced_at INTEGER,
    pending TEXT,
    PRIMARY KEY (destination, work_id),
    CHECK ((base IS NULL AND etag IS NULL AND synced_at IS NULL AND pending IS NOT NULL) OR
      (base IS NOT NULL AND etag IS NOT NULL AND synced_at IS NOT NULL))
  );
`
const divergenceSql = `
  CREATE TABLE webdav_divergences (
    id TEXT PRIMARY KEY,
    destination TEXT NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    local TEXT NOT NULL,
    remote TEXT NOT NULL,
    base TEXT
  );
`
const characterWebDavSql = `
  CREATE TABLE character_webdav_occurrences (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    evidence TEXT,
    located INTEGER NOT NULL CHECK (located IN (0, 1))
  );
  CREATE INDEX character_webdav_work ON character_webdav_occurrences (work_id);
`
const schema11Sql = analysisSchemaSql + webdavSql + divergenceSql
const schema15Sql = schema11Sql + characterWebDavSql
const worldWebDavSql = `
  CREATE TABLE world_source_evidence (
    id TEXT PRIMARY KEY NOT NULL REFERENCES world_sources(id) ON DELETE CASCADE,
    evidence TEXT NOT NULL,
    located INTEGER NOT NULL CHECK (located IN (0, 1))
  );
  CREATE TABLE world_tombstones (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('reference', 'source'))
  );
  CREATE INDEX world_tombstones_work ON world_tombstones (work_id);
`
const knowledgeSql = `
  CREATE TABLE chapter_summaries (
    id TEXT PRIMARY KEY NOT NULL,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    text TEXT NOT NULL,
    evidence TEXT NOT NULL
  );
  CREATE INDEX chapter_summaries_chapter ON chapter_summaries (chapter_id);
  CREATE TABLE knowledge_decisions (
    batch_id TEXT NOT NULL,
    candidate_index INTEGER NOT NULL,
    chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    disposition TEXT NOT NULL CHECK (disposition IN ('accepted', 'ignored')),
    resolution TEXT,
    PRIMARY KEY (batch_id, candidate_index)
  );
`
const schema16Sql = schema15Sql + worldWebDavSql
const schema17Sql = schema16Sql + knowledgeSql
const syncedVersionsSql = `
  CREATE TABLE synced_chapter_versions (${versionColumns}
  );
  CREATE INDEX synced_chapter_versions_by_chapter ON synced_chapter_versions (chapter_id);
  CREATE TABLE chapter_version_shares (
    version_id TEXT PRIMARY KEY NOT NULL REFERENCES chapter_versions(id) ON DELETE CASCADE
  );
`
const schema18Sql = schema17Sql + syncedVersionsSql
const planningSyncSql = `
  CREATE TABLE idea_departures (
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    idea_id TEXT NOT NULL,
    PRIMARY KEY (work_id, idea_id)
  );
  CREATE TABLE scene_sync_evidence (
    scene_id TEXT PRIMARY KEY NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    evidence TEXT NOT NULL
  );
`
const schema19Sql = schema18Sql + planningSyncSql
const plotSql = `
  CREATE TABLE plot_records (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  );
  CREATE INDEX plot_records_by_work ON plot_records (work_id, id);
`
const schema21Sql = schema19Sql + plotSql
const continuitySql = `
  CREATE TABLE continuity_facts (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  );
  CREATE INDEX continuity_facts_by_work ON continuity_facts (work_id, id);
`
const schema22Sql = schema21Sql + continuitySql
const secretsSql = `
  CREATE TABLE secret_records (
    id TEXT PRIMARY KEY NOT NULL,
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  );
  CREATE INDEX secret_records_by_work ON secret_records (work_id, id);
`
const schema23Sql = schema22Sql + secretsSql
const reviewsSql = `
  CREATE TABLE review_decisions (
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (work_id, id)
  );
`
const schema24Sql = schema23Sql + reviewsSql
const styleSql = `
  CREATE TABLE style_profiles (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  );
`
const schema25Sql = schema24Sql + styleSql
const sandboxSql = `
  CREATE TABLE story_sandboxes (
    work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  );
`
const schema26Sql = schema25Sql + sandboxSql
const workflowSql = `
  CREATE TABLE ai_workflows (
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (work_id, id)
  );
`
const tableSql = schema26Sql + workflowSql

function normalizeSql(sql: string) {
  return sql.trim().replace(/\s+/gu, ' ')
}

const schemaStatements = (sql: string) => sql.split(';').map(normalizeSql).filter(Boolean).sort()
const previousSchema = schemaStatements(previousTableSql)
const versionedSchema = schemaStatements(versionedTableSql)
const schema28 = [...schemaStatements(tableSql), ...autoReviewSchema.map(normalizeSql)]
const supportedSchemas = new Map([
  [1, previousSchema], [2, previousSchema], [3, versionedSchema],
  [4, schemaStatements(outlinedTableSql)], [5, schemaStatements(characterSchemaSql)],
  [6, schemaStatements(planningSchemaSql)],
  [7, schemaStatements(worldSchemaSql)],
  [8, schemaStatements(writingSchemaSql)],
  [9, schemaStatements(analysisSchemaSql)],
  [10, schemaStatements(analysisSchemaSql + webdavSql)],
  [11, schemaStatements(schema11Sql)],
  [12, schemaStatements(schema15Sql)],
  [13, schemaStatements(schema15Sql)],
  [14, schemaStatements(schema15Sql)],
  [15, schemaStatements(schema15Sql)],
  [16, schemaStatements(schema16Sql)],
  [17, schemaStatements(schema17Sql)],
  [18, schemaStatements(schema18Sql)],
  [19, schemaStatements(schema19Sql)],
  [20, schemaStatements(schema21Sql)], [21, schemaStatements(schema21Sql)], [22, schemaStatements(schema22Sql)],
  [23, schemaStatements(schema23Sql)],
  [24, schemaStatements(schema24Sql)],
  [25, schemaStatements(schema25Sql)],
  [26, schemaStatements(schema26Sql)],
  [27, schemaStatements(tableSql)],
  [28, schema28.slice().sort()],
  [29, [...schema28, ...seriesSchema.map(normalizeSql)].sort()],
  [30, [...schema28, ...seriesSchema.map(normalizeSql), ...handoffSchema.map(normalizeSql)].sort()],
  [31, [...schema28, ...seriesSchema.map(normalizeSql), ...handoffSchema.map(normalizeSql), normalizeSql(deskSchema)].sort()],
  [32, [...schema28, ...seriesSchema.map(normalizeSql), ...handoffSchema.map(normalizeSql), normalizeSql(deskSchema), normalizeSql(draftSchema)].sort()],
])
// 读音沿用案头 JSON 存储，新版本保护含读音的书库不被旧端写入。
supportedSchemas.set(33, supportedSchemas.get(32)!)
supportedSchemas.set(34, [...supportedSchemas.get(33)!, normalizeSql(chapterFlowSchema), normalizeSql(activeChapterSchema)].sort())
supportedSchemas.set(35, [...supportedSchemas.get(34)!, normalizeSql(publicationSchema)].sort())
supportedSchemas.set(36, [...supportedSchemas.get(35)!, ...testimonySql.map(normalizeSql)].sort())
supportedSchemas.set(37, [...supportedSchemas.get(36)!, normalizeSql(blindReadingSchema)].sort())
supportedSchemas.set(38, [...supportedSchemas.get(37)!, normalizeSql(revisionImpactSchema)].sort())
supportedSchemas.set(39, [...supportedSchemas.get(38)!, normalizeSql(storyRouteSchema)].sort())
supportedSchemas.set(schemaVersion, [...supportedSchemas.get(39)!, ...readerRecordsSchema.map(normalizeSql)].sort())

function markCurrent(db: Database.Database) {
  db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${schemaVersion};`)
}

export function initializeLibrary(db: Database.Database) {
  db.transaction(() => {
    db.exec(tableSql)
    for (const statement of autoReviewSchema) db.exec(statement)
    for (const statement of seriesSchema) db.exec(statement)
    for (const statement of handoffSchema) db.exec(statement)
    db.exec(deskSchema)
    db.exec(draftSchema)
    db.exec(chapterFlowSchema)
    db.exec(activeChapterSchema)
    db.exec(publicationSchema)
    for (const statement of testimonySql) db.exec(statement)
    db.exec(blindReadingSchema)
    db.exec(revisionImpactSchema)
    db.exec(storyRouteSchema)
    for (const statement of readerRecordsSchema) db.exec(statement)
    markCurrent(db)
  }).immediate()
}

export function inspectLibrary(db: Database.Database) {
  const id = db.pragma('application_id', { simple: true })
  const version = db.pragma('user_version', { simple: true })
  if (id === applicationId && typeof version === 'number' && version > schemaVersion) {
    throw new Error(`书库版本 ${version} 太新，请使用支持该版本的应用。`)
  }
  const expected = typeof version === 'number' ? supportedSchemas.get(version) : undefined
  if (!expected || id !== (version === 1 ? 0 : applicationId)) {
    throw new Error('文件的应用标识或版本不属于受支持的书库。')
  }
  const actual = db.prepare<[], string>('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL')
    .pluck().all().map(normalizeSql).sort()
  if (actual.length !== expected.length || actual.some((sql, i) => sql !== expected[i])) {
    throw new Error('书库结构与该版本的预期不符。')
  }
  const integrity = db.pragma('integrity_check') as { integrity_check: string }[]
  const foreignKeys = db.pragma('foreign_key_check') as unknown[]
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || foreignKeys.length) {
    throw new Error('书库未通过完整性检查。')
  }
  return {
    legacy: version !== schemaVersion,
    works: db.prepare<[], number>('SELECT COUNT(*) FROM works').pluck().get()!,
    chapters: db.prepare<[], number>(Number(version) >= 34 ? 'SELECT COUNT(*) FROM active_chapters' : 'SELECT COUNT(*) FROM chapters').pluck().get()!,
  }
}

export function inspectLibraryFile(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    return inspectLibrary(db)
  } finally {
    db.close()
  }
}

export function upgradeLegacyLibrary(db: Database.Database) {
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true }) as number
    if (version < 3) db.exec(versionTableSql)
    if (version < 4) db.exec(outlineTableSql)
    if (version < 5) db.exec(characterTableSql)
    if (version < 6) db.exec(planningTableSql)
    if (version < 7) db.exec(worldTableSql)
    if (version < 8) db.exec(writingTableSql)
    if (version < 9) db.exec(`
      ALTER TABLE character_occurrences RENAME TO manual_occurrences;
      ${analysisOccurrenceSql}
      INSERT INTO character_occurrences SELECT * FROM manual_occurrences;
      DROP TABLE manual_occurrences;
      ${occurrenceIndexesSql}
      ${analysisDecisionSql}
    `)
    if (version < 10) db.exec(webdavSql)
    if (version < 11) db.exec(divergenceSql)
    if (version < 12) {
      db.exec(characterWebDavSql)
      new Characters(db).initializeSyncEvidence()
    } else if (version < 15) {
      new Characters(db).revalidatePreviousLocations()
    }
    if (version < 16) db.exec(worldWebDavSql)
    if (version < 17) db.exec(knowledgeSql)
    if (version < 18) db.exec(syncedVersionsSql)
    if (version < 19) db.exec(planningSyncSql)
    if (version < 20) db.exec(plotSql)
    if (version < 22) db.exec(continuitySql)
    if (version < 23) db.exec(secretsSql)
    if (version < 24) db.exec(reviewsSql)
    if (version < 25) db.exec(styleSql)
    if (version < 26) db.exec(sandboxSql)
    if (version < 27) db.exec(workflowSql)
    if (version < 28) for (const statement of autoReviewSchema) db.exec(statement)
    if (version < 29) for (const statement of seriesSchema) db.exec(statement)
    if (version < 30) for (const statement of handoffSchema) db.exec(statement)
    if (version < 31) db.exec(deskSchema)
    if (version < 32) db.exec(draftSchema)
    if (version < 34) {
      db.exec(chapterFlowSchema)
      db.exec(activeChapterSchema)
    }
    if (version < 35) db.exec(publicationSchema)
    if (version < 36) for (const statement of testimonySql) db.exec(statement)
    if (version < 37) db.exec(blindReadingSchema)
    if (version < 38) db.exec(revisionImpactSchema)
    if (version < 39) db.exec(storyRouteSchema)
    if (version < 40) for (const statement of readerRecordsSchema) db.exec(statement)
    markCurrent(db)
  }).immediate()
}

export function isCurrentLibrary(db: Database.Database) {
  return db.pragma('application_id', { simple: true }) === applicationId &&
    db.pragma('user_version', { simple: true }) === schemaVersion
}
