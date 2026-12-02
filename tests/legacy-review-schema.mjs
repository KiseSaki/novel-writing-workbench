export function removeChapterFlowSchema(db) {
  db.exec('DROP TABLE reader_feedback; DROP TABLE income_rows; DROP TABLE income_consent; DROP TABLE story_routes; DROP TABLE revision_explanations; DROP TABLE blind_reading_rounds; DROP TABLE testimony_records; DROP TABLE publication_records; DROP VIEW active_chapters; DROP TABLE chapter_flow')
}

export function removeV41Schema(db) {
  removeChapterFlowSchema(db)
  db.exec('DROP TABLE draft_notebook; DROP TABLE writing_desk; DROP TABLE webdav_work_preferences; DROP TABLE handoff_notes')
}

export function removeV34Schema(db) {
  removeV41Schema(db)
  db.exec('DROP TABLE work_series; DROP TABLE shared_world_versions; DROP TABLE series_catalog')
}

export function removeV33Schema(db) {
  removeV34Schema(db)
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'auto_review_*'").all()) {
    db.exec("DROP TRIGGER " + name)
  }
  db.exec('DROP TABLE auto_review_changes; DROP TABLE auto_review_queue; DROP TABLE auto_review_reports')
}
