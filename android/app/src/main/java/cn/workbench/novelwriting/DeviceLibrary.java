package cn.workbench.novelwriting;

import android.content.Context;
import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import android.database.sqlite.SQLiteOpenHelper;
import android.text.TextUtils;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;

final class DeviceLibrary extends SQLiteOpenHelper {
    static final int HANDOFF_SCHEMA_VERSION = 23;
    static final int DESK_SCHEMA_VERSION = 24;
    static final int DRAFT_SCHEMA_VERSION = 25;
    static final int FLOW_SCHEMA_VERSION = 27;
    static final int PUBLICATION_SCHEMA_VERSION = 28;
    static final int IMPACT_SCHEMA_VERSION = 31;
    static final String IMPACT_SCHEMA = "CREATE TABLE revision_explanations (work_id TEXT NOT NULL REFERENCES works(id) "
            + "ON DELETE CASCADE, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id, id))";
    static final int STORY_ROUTE_SCHEMA_VERSION = 32;
    static final String STORY_ROUTE_SCHEMA = "CREATE TABLE story_routes (work_id TEXT PRIMARY KEY NOT NULL "
            + "REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)";
    static final int RECORDS_SCHEMA_VERSION = 33;
    static final String[] RECORDS_SCHEMA = {
        "CREATE TABLE reader_feedback (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, key TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id, key))",
        "CREATE TABLE income_rows (key TEXT PRIMARY KEY NOT NULL, scope TEXT NOT NULL, record TEXT NOT NULL)",
        "CREATE TABLE income_consent (destination TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (destination, scope))"
    };
    static final int VERSION = RECORDS_SCHEMA_VERSION;
    static final String DESK_SCHEMA = "CREATE TABLE writing_desk (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id, id))";
    static final String DRAFT_SCHEMA = DESK_SCHEMA.replace("writing_desk", "draft_notebook");
    static final String PUBLICATION_SCHEMA = "CREATE TABLE publication_records (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, "
            + "id TEXT NOT NULL, part INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id, id, part))";
    static final String FLOW_SCHEMA = "CREATE TABLE chapter_flow (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, "
            + "id TEXT NOT NULL, record TEXT NOT NULL, absorbed_id TEXT UNIQUE REFERENCES chapters(id) ON DELETE CASCADE, PRIMARY KEY (work_id, id))";
    static final String ACTIVE_CHAPTER_VIEW = "CREATE VIEW active_chapters AS SELECT c.* FROM chapters c WHERE NOT EXISTS ("
            + "SELECT 1 FROM chapter_flow f WHERE f.absorbed_id=c.id)";
    static final String[] HANDOFF_SCHEMA = {
        "CREATE TABLE handoff_notes (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id, id))",
        "CREATE TABLE webdav_work_preferences (destination TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0, 1)), conflict INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)), PRIMARY KEY (destination, work_id))"
    };
    static final int BACKUP_VERSION = VERSION;
    static final int TRUSTED_CHARACTER_VERSION = 6;
    static final int ANALYSIS_VERSION = 7;
    static final int APPLICATION_ID = 0x4e57574d;
    static final String GENERATION_KEY = "library_generation";
    static final String[] SCHEMA = {
        "CREATE TABLE works (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL)",
        "CREATE TABLE volumes (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), title TEXT NOT NULL, ordinal INTEGER NOT NULL)",
        "CREATE INDEX volumes_work ON volumes(work_id, ordinal)",
        "CREATE TABLE chapters (id TEXT PRIMARY KEY NOT NULL, volume_id TEXT NOT NULL REFERENCES volumes(id), title TEXT NOT NULL, ordinal INTEGER NOT NULL, body TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1)",
        "CREATE INDEX chapters_volume ON chapters(volume_id, ordinal)",
        "CREATE TABLE positions (chapter_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id), start_at INTEGER NOT NULL, end_at INTEGER NOT NULL, scroll_top REAL NOT NULL)",
        "CREATE TABLE state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)",
        "CREATE TABLE drafts (chapter_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id), body TEXT NOT NULL, revision INTEGER NOT NULL)",
        "CREATE TABLE bindings (destination TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), base TEXT, etag TEXT, synced_at INTEGER, pending TEXT, PRIMARY KEY(destination, work_id))",
        "CREATE TABLE divergences (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, destination TEXT NOT NULL, title TEXT NOT NULL, saved_at INTEGER NOT NULL, local TEXT NOT NULL, remote TEXT NOT NULL, base TEXT)",
        "CREATE INDEX divergences_work ON divergences(work_id, saved_at)"
    };
    private static final String OUTLINE_COLUMNS = ", body TEXT, revision INTEGER NOT NULL DEFAULT 0, draft_body TEXT, draft_revision INTEGER, "
            + "CHECK ((body IS NULL AND revision = 0) OR (body IS NOT NULL AND revision > 0)), CHECK ((draft_body IS NULL) = (draft_revision IS NULL)))";
    static final String[] OUTLINE_SCHEMA = {
        "CREATE TABLE work_outlines (owner_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id)" + OUTLINE_COLUMNS,
        "CREATE TABLE volume_outlines (owner_id TEXT PRIMARY KEY NOT NULL REFERENCES volumes(id)" + OUTLINE_COLUMNS,
        "CREATE TABLE chapter_outlines (owner_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id)" + OUTLINE_COLUMNS
    };
    static final String[] CHARACTER_SCHEMA = DeviceCharacters.SCHEMA;
    private final DeviceBackups backups;
    private record ImportPreview(String id, String generation, JSONArray chapters) {}
    private ImportPreview importPreview;

    DeviceLibrary(Context context) {
        super(context, "workbench.sqlite", null, VERSION);
        backups = new DeviceBackups(context);
        setWriteAheadLoggingEnabled(true);
    }

    @Override public void onConfigure(SQLiteDatabase db) { db.setForeignKeyConstraintsEnabled(true); }

    @Override public void onCreate(SQLiteDatabase db) {
        createSchema(db, VERSION);
        DeviceAnalysis.createSchema(db);
        DeviceKnowledge.createSchema(db);
        DeviceKnowledge.createAutoSchema(db);
    }

    static void createSchema(SQLiteDatabase db, int version) {
        for (String statement : SCHEMA) db.execSQL(statement);
        if (version >= 2) createOutlineSchema(db);
        if (version >= 3) createCharacterSchema(db);
        if (version >= DeviceWorld.SCHEMA_VERSION) createWorldSchema(db);
        if (version >= DeviceSummaries.SCHEMA_VERSION) createSummarySchema(db);
        if (version >= DeviceChapterHistory.SCHEMA_VERSION) createHistorySchema(db);
        if (version >= DevicePlanning.SCHEMA_VERSION) createPlanningSchema(db);
        if (version >= DeviceWriting.SCHEMA_VERSION) createWritingSchema(db);
        if (version >= DevicePlot.SCHEMA_VERSION) createPlotSchema(db);
        if (version >= DeviceContinuity.SCHEMA_VERSION) createContinuitySchema(db);
        if (version >= DeviceSecrets.SCHEMA_VERSION) createSecretsSchema(db);
        if (version >= DeviceReviewDecisions.SCHEMA_VERSION) createReviewSchema(db);
        if (version >= DeviceStyleProfiles.SCHEMA_VERSION) db.execSQL(DeviceStyleProfiles.SCHEMA);
        if (version >= DeviceStorySandbox.SCHEMA_VERSION) db.execSQL(DeviceStorySandbox.SCHEMA);
        if (version >= DeviceWorkflows.SCHEMA_VERSION) db.execSQL(DeviceWorkflows.SCHEMA);
        if (version >= DeviceAutoReview.SCHEMA_VERSION) for (String statement : DeviceAutoReview.SCHEMA) db.execSQL(statement);
        if (version >= DeviceSeries.SCHEMA_VERSION) for (String statement : DeviceSeries.SCHEMA) db.execSQL(statement);
        if (version >= HANDOFF_SCHEMA_VERSION) for (String statement : HANDOFF_SCHEMA) db.execSQL(statement);
        if (version >= DESK_SCHEMA_VERSION) db.execSQL(DESK_SCHEMA);
        if (version >= DRAFT_SCHEMA_VERSION) db.execSQL(DRAFT_SCHEMA);
        if (version >= FLOW_SCHEMA_VERSION) createFlowSchema(db);
        if (version >= PUBLICATION_SCHEMA_VERSION) db.execSQL(PUBLICATION_SCHEMA);
        if (version >= DeviceTestimonies.SCHEMA_VERSION) for (String statement : DeviceTestimonies.SCHEMA) db.execSQL(statement);
        if (version >= DeviceBlindReading.SCHEMA_VERSION) db.execSQL(DeviceBlindReading.SCHEMA);
        if (version >= IMPACT_SCHEMA_VERSION) db.execSQL(IMPACT_SCHEMA);
        if (version >= STORY_ROUTE_SCHEMA_VERSION) db.execSQL(STORY_ROUTE_SCHEMA);
        if (version >= RECORDS_SCHEMA_VERSION) for (String statement : RECORDS_SCHEMA) db.execSQL(statement);
        db.execSQL("PRAGMA application_id=" + APPLICATION_ID);
    }

    private static void createOutlineSchema(SQLiteDatabase db) {
        for (String statement : OUTLINE_SCHEMA) db.execSQL(statement);
    }

    private static void createFlowSchema(SQLiteDatabase db) {
        db.execSQL(FLOW_SCHEMA);
        db.execSQL(ACTIVE_CHAPTER_VIEW);
    }

    private static void createCharacterSchema(SQLiteDatabase db) {
        for (String statement : CHARACTER_SCHEMA) db.execSQL(statement);
    }

    private static void createWorldSchema(SQLiteDatabase db) {
        for (String statement : DeviceWorld.SCHEMA) db.execSQL(statement);
    }

    private static void createSummarySchema(SQLiteDatabase db) {
        for (String statement : DeviceSummaries.SCHEMA) db.execSQL(statement);
    }

    private static void createHistorySchema(SQLiteDatabase db) {
        for (String statement : DeviceChapterHistory.SCHEMA) db.execSQL(statement);
    }

    private static void createPlanningSchema(SQLiteDatabase db) {
        for (String statement : DevicePlanning.SCHEMA) db.execSQL(statement);
    }

    private static void createWritingSchema(SQLiteDatabase db) {
        for (String statement : DeviceWriting.SCHEMA) db.execSQL(statement);
    }

    private static void createContinuitySchema(SQLiteDatabase db) {
        for (String statement : DeviceContinuity.SCHEMA) db.execSQL(statement);
    }

    private static void createSecretsSchema(SQLiteDatabase db) {
        for (String statement : DeviceSecrets.SCHEMA) db.execSQL(statement);
    }

    private static void createReviewSchema(SQLiteDatabase db) {
        for (String statement : DeviceReviewDecisions.SCHEMA) db.execSQL(statement);
    }

    private static void createPlotSchema(SQLiteDatabase db) {
        for (String statement : DevicePlot.SCHEMA) db.execSQL(statement);
    }

    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) {
        if (from < 1 || to != VERSION) throw new IllegalStateException("无法升级本机书库");
        try { backups.beforeUpgrade(db); }
        catch (Exception failure) { throw new IllegalStateException("无法建立升级前副本，原书库保持原样。", failure); }
        if (from < 2) createOutlineSchema(db);
        if (from < 3) createCharacterSchema(db);
        if (from >= 3 && from < TRUSTED_CHARACTER_VERSION) {
            try { new DeviceCharacters(db).revalidatePreviousLocations(); }
            catch (Exception failure) { throw new IllegalStateException("无法核对旧人物出处，原书库保持原样。", failure); }
        }
        if (from < DeviceWorld.SCHEMA_VERSION) createWorldSchema(db);
        if (from < ANALYSIS_VERSION) DeviceAnalysis.createSchema(db);
        if (from < DeviceSummaries.SCHEMA_VERSION) {
            createSummarySchema(db);
            DeviceKnowledge.createSchema(db);
        }
        if (from < DeviceChapterHistory.SCHEMA_VERSION) createHistorySchema(db);
        if (from < DevicePlanning.SCHEMA_VERSION) createPlanningSchema(db);
        if (from < DeviceWriting.SCHEMA_VERSION) createWritingSchema(db);
        if (from < DevicePlot.SCHEMA_VERSION) createPlotSchema(db);
        if (from < DeviceContinuity.SCHEMA_VERSION) {
            createContinuitySchema(db);
            DeviceKnowledge.createAutoSchema(db);
        }
        if (from < DeviceSecrets.SCHEMA_VERSION) createSecretsSchema(db);
        if (from < DeviceReviewDecisions.SCHEMA_VERSION) createReviewSchema(db);
        if (from < DeviceStyleProfiles.SCHEMA_VERSION) db.execSQL(DeviceStyleProfiles.SCHEMA);
        if (from < DeviceStorySandbox.SCHEMA_VERSION) db.execSQL(DeviceStorySandbox.SCHEMA);
        if (from < DeviceWorkflows.SCHEMA_VERSION) db.execSQL(DeviceWorkflows.SCHEMA);
        if (from < DeviceAutoReview.SCHEMA_VERSION) for (String statement : DeviceAutoReview.SCHEMA) db.execSQL(statement);
        if (from < DeviceSeries.SCHEMA_VERSION) for (String statement : DeviceSeries.SCHEMA) db.execSQL(statement);
        if (from < HANDOFF_SCHEMA_VERSION) for (String statement : HANDOFF_SCHEMA) db.execSQL(statement);
        if (from < DESK_SCHEMA_VERSION) db.execSQL(DESK_SCHEMA);
        if (from < DRAFT_SCHEMA_VERSION) db.execSQL(DRAFT_SCHEMA);
        if (from < FLOW_SCHEMA_VERSION) createFlowSchema(db);
        if (from < PUBLICATION_SCHEMA_VERSION) db.execSQL(PUBLICATION_SCHEMA);
        if (from < DeviceTestimonies.SCHEMA_VERSION) for (String statement : DeviceTestimonies.SCHEMA) db.execSQL(statement);
        if (from < DeviceBlindReading.SCHEMA_VERSION) db.execSQL(DeviceBlindReading.SCHEMA);
        if (from < IMPACT_SCHEMA_VERSION) db.execSQL(IMPACT_SCHEMA);
        if (from < STORY_ROUTE_SCHEMA_VERSION) db.execSQL(STORY_ROUTE_SCHEMA);
        if (from < RECORDS_SCHEMA_VERSION) for (String statement : RECORDS_SCHEMA) db.execSQL(statement);
    }

    JSONObject execute(String operation, JSONObject args) throws Exception {
        return switch (operation) {
            case "shelf" -> transaction(() -> shelf());
            case "directory" -> directory(args.getString("id"), false);
            case "readableBook" -> transaction(() -> {
                String id = args.getString("id");
                if (hasSyncDrafts(id)) throw new DeviceBackups.Feedback("这部作品有待恢复草稿，请先处理后再导出。");
                JSONObject book = directory(id, true, false, true);
                if (book == null) throw new DeviceBackups.Feedback("作品不存在。");
                return book;
            });
            case "structure" -> transaction(() -> structure(args));
            case "chapter" -> transaction(() -> chapter(args.getString("id"), args.optBoolean("remember", true)));
            case "bookSearchChapters", "bookSearchChapter" -> transaction(() -> bookSearch(operation, args));
            case "draftRecords", "draftWrite" -> transaction(() -> draftNotebook(operation, args));
            case "deskRecords", "deskWrite", "deskBatch" -> transaction(() -> writingDesk(operation, args));
            case "save" -> transaction(() -> save(args));
            case "chapterFlowState", "chapterFlowApply" -> transaction(() -> chapterFlow(operation, args));
            case "publicationState", "publicationWrite" -> transaction(() -> publication(operation, args));
            case "feedbackState", "feedbackSave", "ledgerState", "ledgerSave", "ledgerConsent" ->
                    transaction(() -> readerRecords(operation, args));
            case "saveRevisionExplanation" -> transaction(() -> saveRevisionExplanation(args));
            case "saveStoryRoute" -> transaction(() -> saveStoryRoute(args));
            case "readWorkOverview", "saveWritingGoals" -> transaction(() -> writingOverview(operation, args));
            case "stageImport" -> stageImport(args);
            case "cancelImport" -> { cancelImport(args.getString("id")); yield null; }
            case "confirmImport" -> confirmImport(args);
            case "chapterHistory", "readChapterVersion", "retainVersion", "rollbackChapter" ->
                    transaction(() -> history(operation, args));
            case "readOutline", "saveOutline", "stashOutline" -> transaction(() -> outline(operation, args));
            case "listIdeas", "saveIdea", "ideaTargets", "readPlan", "savePlan", "listScenes", "saveScene", "moveScene" ->
                    transaction(() -> planningOperation(operation, args));
            case "continuityState", "continuitySave", "plotState", "plotSave", "plotSources" -> transaction(() -> plotOperation(operation, args));
            case "sandboxState", "sandboxCommit" -> transaction(() -> sandboxOperation(operation, args));
            case "workflowsList", "workflowsSave" -> transaction(() -> workflowOperation(operation, args));
            case "secretsState", "secretsSave" -> transaction(() -> secretsOperation(operation, args));
            case "testimonyState", "testimonySave" -> transaction(() -> testimonyOperation(operation, args));
            case "reviewAutomatic", "reviewCapture", "reviewPause", "reviewAdvance" ->
                    transaction(() -> automaticReview(operation, args));
            case "reviewState" -> transaction(() -> {
                requireCurrent(args);
                return reviewState(args.getString("workId"));
            });
            case "reviewSave" -> transaction(() -> {
                requireCurrent(args);
                String work = args.getString("workId");
                workTitle(work);
                String warning = protectEdit();
                new DeviceReviewDecisions(getWritableDatabase()).save(work, args.getJSONObject("write"));
                return new JSONObject().put("warning", warning);
            });
            case "listCharacters", "readCharacter", "saveCharacter", "changeOccurrence" ->
                    transaction(() -> characterOperation(operation, args));
            case "listWorldEntries", "readWorldEntry", "listWorldReferences", "saveWorldEntry", "changeWorldReference", "changeWorldSource" ->
                    transaction(() -> worldOperation(operation, args));
            case "seriesState", "seriesCommit", "seriesRecover" -> transaction(() -> seriesOperation(operation, args));
            case "position" -> transaction(() -> position(args));
            case "stash" -> transaction(() -> { requireCurrent(args); return stash(args); });
            case "discardDraft" -> transaction(() -> { requireCurrent(args); return discardDraft(args); });
            case "dailyStatus" -> backups.status();
            case "syncRead" -> transaction(() -> syncRead(args));
            case "handoffNotes" -> transaction(() -> {
                requireCurrent(args);
                return new JSONObject().put("notes", handoffNotes(args.getString("workId")));
            });
            case "handoffWrite" -> transaction(() -> writeHandoff(args));
            case "workSyncState", "workSyncAutomatic", "workSyncConflict" -> transaction(() -> workSyncState(operation, args));
            case "syncClean" -> transaction(() -> syncClean(args));
            case "syncPlanningCheck" -> transaction(() -> new JSONObject().put("ok", current(args) &&
                    !new DevicePlanning(getWritableDatabase()).hasOtherOwner(args.getString("id"), args.getJSONArray("ideaIds"))));
            case "syncWritingCheck" -> transaction(() -> new JSONObject().put("ok", current(args) &&
                    !new DeviceWriting(getWritableDatabase()).hasConflict(args.getString("id"), args.getJSONArray("writingRecords"))));
            case "syncStage", "syncReject", "syncConfirm", "syncApply", "syncPreserve" -> transaction(() -> syncWrite(operation, args));
            case "divergences" -> divergences(args.getString("workId"));
            case "divergence" -> divergence(args.getString("id"));
            default -> throw new IllegalArgumentException("未知书库操作");
        };
    }

    private JSONObject automaticReview(String operation, JSONObject args) throws Exception {
        DeviceAutoReview review = new DeviceAutoReview(getWritableDatabase());
        String work = args.optString("workId", null);
        return switch (operation) {
            case "reviewAutomatic" -> review.status(work);
            case "reviewCapture" -> review.capture(work, args.getString("token"), this);
            case "reviewPause" -> { review.pause(work, args.getBoolean("paused")); yield null; }
            case "reviewAdvance" -> new JSONObject().put("ok", review.advance(args));
            default -> throw new IllegalArgumentException();
        };
    }

    private JSONObject seriesOperation(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        String title = workTitle(workId);
        DeviceSeries series = new DeviceSeries(getWritableDatabase());
        if (operation.equals("seriesState")) return series.state(workId, title);
        if (operation.equals("seriesCommit")) series.checkExpected(workId, args.optJSONObject("expected"));
        String warning = protectEdit();
        if (operation.equals("seriesRecover")) series.recover(workId, args.getJSONObject("version"));
        else series.apply(workId, args.getJSONObject("next"), args.optJSONObject("published"));
        return new JSONObject().put("warning", warning);
    }

    <T> T transaction(Callable<T> task) throws Exception {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransactionNonExclusive();
        try {
            T value = task.call();
            db.setTransactionSuccessful();
            return value;
        } finally {
            db.endTransaction();
        }
    }

    private Cursor query(String sql, String... args) { return getReadableDatabase().rawQuery(sql, args); }

    private String text(String sql, String... args) {
        // 大章和同步基准可能超过 CursorWindow 的单行限制。
        try { return DatabaseUtils.stringForQuery(getReadableDatabase(), sql, args); }
        catch (SQLiteDoneException missing) { return null; }
    }

    private long number(String sql, String... args) {
        return DatabaseUtils.longForQuery(getReadableDatabase(), sql, args);
    }

    private void run(String sql, Object... args) { getWritableDatabase().execSQL(sql, args); }

    String workTitle(String id) throws Exception {
        String title = text("SELECT title FROM works WHERE id=?", id);
        if (title == null) throw new DeviceBackups.Feedback("这部作品已找不到，请返回书架。");
        return title;
    }

    void writeWorkText(String id, File file) throws Exception {
        transaction(() -> {
            if (hasDrafts(id)) throw new DeviceBackups.Feedback("这部作品有待恢复草稿。请先在目录中打开并处理草稿，再导出正文。");
            try (OutputStreamWriter output = new OutputStreamWriter(new FileOutputStream(file), StandardCharsets.UTF_8);
                    Cursor volumes = query("SELECT id, title FROM volumes WHERE work_id=? ORDER BY ordinal", id)) {
                output.write(workTitle(id));
                int volumeNumber = 0;
                while (volumes.moveToNext()) {
                    output.write("\n\n第" + (++volumeNumber) + "卷 " + volumes.getString(1));
                    try (Cursor chapters = query("SELECT id, title FROM active_chapters WHERE volume_id=? ORDER BY ordinal", volumes.getString(0))) {
                        int chapterNumber = 0;
                        while (chapters.moveToNext()) {
                            output.write("\n\n第" + (++chapterNumber) + "章 " + chapters.getString(1) + "\n\n");
                            output.write(text("SELECT body FROM chapters WHERE id=?", chapters.getString(0)));
                        }
                    }
                }
            }
            return null;
        });
    }

    void manualBackup(File file) throws Exception {
        transaction(() -> { backups.create(getWritableDatabase(), file); return null; });
    }

    JSONObject previewBackup(File file, String name) throws Exception { return backups.preview(file, name); }
    JSONObject previewSavedBackup(String name) throws Exception { return backups.previewSaved(name); }
    void cancelRestore() { backups.cancel(); }

    JSONObject restore(String token) throws Exception {
        JSONObject result = transaction(() -> {
            JSONObject restored = backups.restore(getWritableDatabase(), token);
            run("INSERT INTO state VALUES (?, ?)", GENERATION_KEY, UUID.randomUUID().toString());
            return restored;
        });
        backups.cancel();
        importPreview = null;
        return result;
    }

    String generation() {
        String value = text("SELECT value FROM state WHERE key=?", GENERATION_KEY);
        if (value != null) return value;
        value = UUID.randomUUID().toString();
        run("INSERT INTO state VALUES (?, ?)", GENERATION_KEY, value);
        return value;
    }

    private boolean current(JSONObject args) { return generation().equals(args.optString("generation")); }

    void requireCurrent(JSONObject args) throws DeviceBackups.Feedback {
        if (!current(args)) throw new DeviceBackups.Feedback("书库已恢复，请重新打开章节后再编辑。");
    }

    boolean currentAnalysisChapter(String chapter) {
        return chapter.equals(text("SELECT value FROM state WHERE key='recent'"));
    }

    String protectEdit() { return backups.beforeEdit(getWritableDatabase()); }

    JSONObject writingChapter(JSONObject scope) throws Exception {
        requireCurrent(scope);
        String id = scope.getString("chapterId");
        JSONObject saved = chapter(id, false);
        if (saved == null || !currentAnalysisChapter(id) || saved.has("draft")
                || !saved.getString("workId").equals(scope.getString("workId"))
                || !saved.getString("volumeId").equals(scope.getString("volumeId"))
                || saved.getLong("revision") != scope.getLong("revision")
                || !saved.getString("body").equals(scope.getString("body"))) throw DeviceWritingTools.stale();
        return saved;
    }

    JSONObject adoptWriting(JSONObject scope, int start, int end, String fragment) throws Exception {
        String id = scope.getString("chapterId"), original = scope.getString("body");
        writingChapter(scope);
        String body = original.substring(0, start) + fragment + original.substring(end);
        if (body.equals(original)) throw new DeviceBackups.Feedback("拟采用文字与原选区相同。");
        protectEdit();
        // 由调用者的写入事务同时提交历史、原文出处和正文。
        new DeviceChapterHistory(getWritableDatabase()).keep(id, scope.getLong("revision"), original, "manual", System.currentTimeMillis());
        JSONObject saved = save(new JSONObject(scope.toString()).put("body", body));
        if (!"saved".equals(saved.optString("kind"))) throw DeviceWritingTools.stale();
        return saved;
    }

    JSONObject adoptWritingOutline(JSONObject scope, String level, JSONObject previous, String fragment) throws Exception {
        JSONObject args = new JSONObject(scope.toString()).put("level", level);
        JSONObject current = outline("readOutline", args);
        if (current.has("draft") || !DeviceWritingTools.sameOutline(current, previous)) throw DeviceWritingTools.stale();
        String before = current.getString("body"), body = before.isEmpty() ? fragment : before + "\n\n" + fragment;
        JSONObject saved = outline("saveOutline", args.put("body", body).put("revision", current.getLong("revision")));
        if (!"saved".equals(saved.optString("kind"))) throw DeviceWritingTools.stale();
        return saved.put("body", body);
    }

    record AnalysisChapter(String workTitle, String chapterTitle, long revision, String body, boolean hasDraft) {}

    AnalysisChapter analysisChapter(String work, String id) throws Exception {
        return analysisChapter(work, id, false);
    }

    AnalysisChapter analysisChapter(String work, String id, boolean includeAbsorbed) throws Exception {
        try (Cursor row = query("SELECT w.title,c.title,c.revision,EXISTS(SELECT 1 FROM drafts WHERE chapter_id=c.id) "
                + "FROM " + (includeAbsorbed ? "chapters" : "active_chapters") + " c JOIN volumes v ON v.id=c.volume_id JOIN works w ON w.id=v.work_id "
                + "WHERE w.id=? AND c.id=?", work, id)) {
            if (!row.moveToFirst()) throw new DeviceBackups.Feedback("找不到本作的原章节，请返回目录。");
            return new AnalysisChapter(row.getString(0), row.getString(1), row.getLong(2),
                    text("SELECT body FROM chapters WHERE id=?", id), row.getInt(3) != 0);
        }
    }

    private JSONObject characterOperation(String op, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        workTitle(work);
        DeviceCharacters characters = new DeviceCharacters(getWritableDatabase());
        if (op.equals("listCharacters")) return new JSONObject().put("people", characters.people(work, false));
        if (op.equals("readCharacter")) return characters.card(work, args.getString("id"));
        String warning = backups.beforeEdit(getWritableDatabase());
        if (op.equals("saveCharacter")) return new JSONObject().put("id", characters.save(work, args)).put("warning", warning);
        characters.change(work, args);
        return new JSONObject().put("warning", warning);
    }

    private JSONObject worldOperation(String op, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        workTitle(work);
        DeviceWorld world = new DeviceWorld(getWritableDatabase());
        switch (op) {
            case "listWorldEntries": return new JSONObject().put("entries", world.entries(work, false));
            case "readWorldEntry": return world.card(work, args.getString("id"));
            case "listWorldReferences": return new JSONObject().put("references", world.references(work, args.getJSONObject("endpoint")));
            default: break;
        }
        String warning = backups.beforeEdit(getWritableDatabase());
        switch (op) {
            case "saveWorldEntry" -> world.saveEntry(work, args);
            case "changeWorldReference" -> world.changeReference(work, args);
            case "changeWorldSource" -> world.changeSource(work, args);
            default -> throw new IllegalArgumentException("未知设定操作");
        }
        return new JSONObject().put("warning", warning);
    }

    private JSONObject secretsOperation(String op, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        workTitle(work);
        DeviceSecrets secrets = new DeviceSecrets(getWritableDatabase());
        if ("secretsState".equals(op)) return secrets.state(this, work);
        String warning = protectEdit();
        secrets.save(this, work, args.getJSONObject("record"), args.optJSONObject("selection"), args.optBoolean("clearEvidence"));
        return new JSONObject().put("warning", warning);
    }

    private JSONObject testimonyOperation(String op, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        workTitle(work);
        var testimony = new DeviceTestimonies(getWritableDatabase());
        if ("testimonyState".equals(op)) return testimony.state(this, work);
        String warning = protectEdit();
        testimony.save(this, work, args.getJSONObject("record"), args.optJSONObject("selection"));
        return new JSONObject().put("warning", warning);
    }

    private JSONObject plotOperation(String op, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        workTitle(work);
        DevicePlot plot = new DevicePlot(getWritableDatabase());
        return switch (op) {
            case "plotState" -> {
                JSONArray records = plot.records(work);
                yield new DeviceContinuity(getWritableDatabase()).catalog(work).put("records", records)
                        .put("chapters", plot.chapters(work)).put("eventPositions", plot.eventPositions(work, records));
            }
            case "continuityState" -> new DeviceContinuity(getWritableDatabase()).state(this, work, args.getString("chapterId"));
            case "continuitySave" -> {
                String warning = protectEdit();
                new DeviceContinuity(getWritableDatabase()).save(this, work, args.getJSONObject("fact"), args.optJSONObject("selection"));
                yield new JSONObject().put("warning", warning);
            }
            case "plotSources" -> new JSONObject().put("sources", plot.sources(work, args.getString("id")));
            case "plotSave" -> {
                String warning = protectEdit();
                plot.save(work, args.getJSONObject("record"), args.optJSONObject("selection"), args.optJSONObject("payoffSelection"));
                yield new JSONObject().put("warning", warning);
            }
            default -> throw new IllegalArgumentException();
        };
    }

    private JSONObject planningOperation(String op, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = nullable(args, "workId"), chapter = nullable(args, "chapterId");
        DevicePlanning planning = new DevicePlanning(getWritableDatabase());
        switch (op) {
            case "listIdeas": return planning.ideas(work);
            case "readPlan": return planning.plan(work, true);
            case "listScenes": return new JSONObject().put("cards", planning.scenes(work, chapter));
            case "ideaTargets": {
                workTitle(work);
                JSONArray chapters = new JSONArray();
                try (Cursor rows = query("SELECT c.id,c.title,v.title FROM active_chapters c JOIN volumes v ON v.id=c.volume_id " +
                        "WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal", work)) {
                    while (rows.moveToNext()) chapters.put(identity(rows.getString(0), rows.getString(1)).put("volumeTitle", rows.getString(2)));
                }
                return new JSONObject().put("chapters", chapters).put("characters", new DeviceCharacters(getReadableDatabase()).people(work, false));
            }
            default: break;
        }
        JSONObject result = new JSONObject().put("warning", protectEdit());
        switch (op) {
            case "saveIdea" -> planning.saveIdea(args, work, false);
            case "savePlan" -> planning.savePlan(work, args.getJSONObject("plan"));
            case "saveScene" -> planning.saveScene(work, chapter, args, null);
            case "moveScene" -> planning.moveScene(work, chapter, args.getString("id"), args.getInt("delta"));
            default -> throw new IllegalArgumentException("未知策划操作");
        }
        if (op.equals("saveScene") || op.equals("moveScene")) result.put("cards", planning.scenes(work, chapter));
        return result;
    }

    private JSONObject identity(String id, String title) throws Exception {
        return new JSONObject().put("id", id).put("title", title);
    }

    private JSONObject shelf() throws Exception {
        JSONArray works = new JSONArray();
        try (Cursor rows = query("SELECT id, title FROM works ORDER BY rowid DESC")) {
            while (rows.moveToNext()) works.put(identity(rows.getString(0), rows.getString(1)));
        }
        JSONObject reply = new JSONObject().put("works", works).put("generation", generation());
        try (Cursor recent = query("SELECT c.id, c.title, w.id, w.title FROM state s JOIN chapters c ON c.id=s.value JOIN volumes v ON v.id=c.volume_id JOIN works w ON w.id=v.work_id WHERE s.key='recent'")) {
            if (recent.moveToFirst()) reply.put("recent", identity(recent.getString(0), recent.getString(1))
                    .put("workId", recent.getString(2)).put("workTitle", recent.getString(3)));
        }
        return reply;
    }

    JSONObject reviewState(String workId) throws Exception {
        JSONObject work = directory(workId, true, true);
        if (work == null) throw new DeviceBackups.Feedback("这部作品已找不到，请返回书架。");
        return work;
    }

    JSONObject reviewInput(String workId, String kind, String selected) throws Exception {
        workTitle(workId);
        String filter = switch (kind) {
            case "chapter" -> " AND c.id=?";
            case "volume" -> " AND v.id=?";
            case "work" -> "";
            default -> throw DeviceWorkReview.invalidScope();
        };
        if ("volume".equals(kind) && text("SELECT id FROM volumes WHERE work_id=? AND id=?", workId, selected) == null) {
            throw DeviceWorkReview.invalidScope();
        }
        JSONArray chapters = new JSONArray();
        try (Cursor rows = query("SELECT c.id,c.title FROM active_chapters c JOIN volumes v ON v.id=c.volume_id " +
                "WHERE v.work_id=?" + filter + " ORDER BY v.ordinal,c.ordinal",
                filter.isEmpty() ? new String[]{workId} : new String[]{workId, selected})) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                chapters.put(identity(id, rows.getString(1)).put("body", text("SELECT body FROM chapters WHERE id=?", id)));
            }
        }
        if ("chapter".equals(kind) && chapters.length() == 0) throw DeviceWorkReview.invalidScope();
        return new JSONObject().put("chapters", chapters);
    }

    private JSONObject workflowOperation(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        if (number("SELECT count(*) FROM works WHERE id=?", work) != 1) throw new DeviceBackups.Feedback("这部作品已找不到。");
        if (operation.equals("workflowsList")) return new JSONObject().put("records", DeviceWorkflows.list(getReadableDatabase(), work));
        String warning = protectEdit();
        DeviceWorkflows.save(getWritableDatabase(), work, args.getJSONObject("command"));
        return new JSONObject().put("warning", warning);
    }

    private JSONObject sandboxOperation(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        JSONObject snapshot = directory(work, true);
        String stamp = DeviceCharacters.hash(snapshot.toString());
        if (operation.equals("sandboxState")) return new JSONObject().put("snapshot", snapshot).put("stamp", stamp);
        if (!stamp.equals(args.getString("stamp"))) throw new DeviceBackups.Feedback("预览中的内容已变化。请重新核对当前值，再确认。");
        JSONArray entries = args.getJSONArray("entries");
        String warning = protectEdit();
        long timestamp = System.currentTimeMillis();
        SQLiteDatabase db = getWritableDatabase();
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            String[] key = entry.getString("key").split(":", -1);
            if (key.length != 2) throw new IllegalArgumentException();
            String id = key[0], field = key[1];
            Object value = entry.get("candidate");
            switch (field) {
                case "body" -> {
                    String previous = text("SELECT c.body FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=? AND v.work_id=?", id, work);
                    if (previous == null || !previous.equals(entry.getString("current")) || number("SELECT COUNT(*) FROM drafts WHERE chapter_id=?", id) != 0) {
                        throw new DeviceBackups.Feedback("目标章节已有待处理的本机草稿或正文已变，请先打开该章核对。");
                    }
                    String body = (String) value;
                    long revision = number("SELECT revision FROM chapters WHERE id=?", id);
                    new DeviceChapterHistory(db).keep(id, revision, previous, "manual", timestamp);
                    new DeviceCharacters(db).revised(id, previous, body, revision);
                    new DeviceWorld(db).revised(id, previous, body, revision);
                    new DevicePlanning(db).revised(id, previous, body, revision);
                    run("UPDATE chapters SET body=?, revision=revision+1 WHERE id=?", body, id);
                    run("UPDATE positions SET start_at=MIN(start_at, ?), end_at=MIN(end_at, ?) WHERE chapter_id=?", body.length(), body.length(), id);
                }
                case "description" -> {
                    if (number("SELECT COUNT(*) FROM world_entries WHERE work_id=? AND id=?", work, id) != 1) throw new IllegalArgumentException();
                    run("UPDATE world_entries SET description=? WHERE work_id=? AND id=?", (String) value, work, id);
                }
                case "relationship", "status" -> {
                    JSONObject fact = sandboxTarget("continuity_facts", work, id);
                    if (field.equals("relationship") != fact.getString("field").equals("relationship")) throw new IllegalArgumentException();
                    new DeviceContinuity(db).put(work, fact.put("value", value));
                }
                case "account", "result", "authorAnswer", "effect" -> {
                    JSONObject record = sandboxTarget("plot_records", work, id);
                    String kind = field.equals("account") || field.equals("result") ? "event" : "clue";
                    if (!kind.equals(record.getString("kind"))) throw new IllegalArgumentException();
                    new DevicePlot(db).apply(work, new JSONArray().put(record.put(field, (String) value)));
                }
                default -> throw new IllegalArgumentException();
            }
        }
        DeviceStorySandbox.put(db, work, args.getJSONArray("records"));
        return new JSONObject().put("warning", warning);
    }

    private JSONObject sandboxTarget(String table, String work, String id) throws Exception {
        String saved = text("SELECT record FROM " + table + " WHERE work_id=? AND id=?", work, id);
        if (saved == null) throw new IllegalArgumentException();
        return new JSONObject(saved);
    }

    private JSONObject directory(String workId, boolean includeBody) throws Exception {
        return directory(workId, includeBody, false);
    }

    JSONObject reviewManuscript(String workId, JSONObject client) throws Exception {
        return transaction(() -> {
            requireCurrent(client);
            String title = text("SELECT title FROM works WHERE id=?", workId);
            if (title == null) throw new DeviceBackups.Feedback("作品不存在。");
            JSONArray chapters = new JSONArray();
            try (Cursor rows = query("SELECT c.id,c.title,v.title,c.revision FROM active_chapters c JOIN volumes v ON v.id=c.volume_id "
                    + "WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal", workId)) {
                while (rows.moveToNext()) {
                    String id = rows.getString(0);
                    chapters.put(new JSONObject().put("id", id).put("title", rows.getString(1)).put("volume", rows.getString(2))
                            .put("revision", rows.getLong(3)).put("body", text("SELECT body FROM chapters WHERE id=?", id)));
                }
            }
            return new JSONObject().put("id", workId).put("title", title).put("chapters", chapters);
        });
    }

    JSONObject adoptReview(JSONObject application, JSONObject client) throws Exception {
        return transaction(() -> {
            requireCurrent(client);
            var conflict = new JSONObject().put("kind", "conflict");
            JSONObject source = application.getJSONObject("chapter"), suggestion = application.getJSONObject("suggestion");
            String workId = DeviceCollaboration.identifier(application, "workId"), id = DeviceCollaboration.identifier(source, "id");
            String receipt = DeviceCollaboration.identifier(suggestion, "id");
            if (!id.equals(suggestion.getString("chapterId")) || !source.getString("version").equals(suggestion.getString("version"))) return conflict;
            String localTitle = text("SELECT c.title FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=? AND v.work_id=?", id, workId);
            if (localTitle == null) return conflict;
            String base = source.getString("body"), original = suggestion.getString("original"), replacement = suggestion.getString("replacement");
            int start = suggestion.getInt("start"), end = suggestion.getInt("end");
            if (start < 0 || start >= end || end > base.length() ||
                    Character.isLowSurrogate(base.charAt(start)) || (end < base.length() && Character.isLowSurrogate(base.charAt(end))) ||
                    !base.substring(start, end).equals(original) || original.equals(replacement) ||
                    replacement.length() > 160_000 || replacement.indexOf(0) >= 0 || replacement.indexOf(13) >= 0 ||
                    !replacement.codePoints().allMatch(cp -> cp < 0xD800 || cp > 0xDFFF)) return conflict;
            String body = base.substring(0, start) + replacement + base.substring(end);
            var versions = new DeviceChapterHistory(getWritableDatabase());
            var result = new JSONObject().put("kind", "saved").put("chapterId", id);
            // 先识别已提交的采纳回执，补传状态时即使作者后来编辑过也不再改正文。
            if (versions.contains(id, receipt)) return body.equals(versions.body(id, receipt)) ? result : conflict;
            if (!localTitle.equals(source.getString("title")) || !base.equals(text("SELECT body FROM chapters WHERE id=?", id)) ||
                    number("SELECT EXISTS(SELECT 1 FROM drafts WHERE chapter_id=?)", id) != 0) return conflict;
            long revision = number("SELECT revision FROM chapters WHERE id=?", id);
            String warning = protectEdit();
            versions.keep(id, revision, base, "manual", System.currentTimeMillis());
            JSONObject saved = save(new JSONObject().put("chapterId", id).put("revision", revision)
                    .put("generation", client.getString("generation")).put("body", body));
            if (!"saved".equals(saved.getString("kind"))) throw new DeviceBackups.Feedback("协作建议未能保存。");
            versions.addReviewReceipt(id, saved.getLong("revision"), body, receipt);
            return result.put("warning", warning);
        });
    }

    private JSONObject directory(String workId, boolean includeBody, boolean forReview) throws Exception {
        return directory(workId, includeBody, forReview, false);
    }

    private JSONObject directory(String workId, boolean includeBody, boolean forReview, boolean readableOnly) throws Exception {
        String title = text("SELECT title FROM works WHERE id=?", workId);
        if (title == null) return null;
        JSONObject work = includeBody ? new JSONObject().put("version", 1) : new JSONObject();
        work.put("id", workId).put("title", title);
        boolean outlines = includeBody && putOutline(work, "work_outlines", workId);
        JSONArray volumes = new JSONArray();
        try (Cursor rows = query("SELECT id, title FROM volumes WHERE work_id=? ORDER BY ordinal", workId)) {
            while (rows.moveToNext()) {
                String volumeId = rows.getString(0);
                JSONObject volume = identity(volumeId, rows.getString(1));
                if (includeBody) outlines |= putOutline(volume, "volume_outlines", volumeId);
                JSONArray chapters = new JSONArray();
                try (Cursor items = query("SELECT c.id,c.title,EXISTS(SELECT 1 FROM drafts d WHERE d.chapter_id=c.id),COALESCE(p.status,'draft') " +
                        "FROM " + (includeBody && !readableOnly ? "chapters" : "active_chapters") +
                                " c LEFT JOIN chapter_progress p ON p.chapter_id=c.id WHERE volume_id=? ORDER BY ordinal", volumeId)) {
                    while (items.moveToNext()) {
                        String id = items.getString(0);
                        JSONObject chapter = identity(id, items.getString(1));
                        if (includeBody) {
                            chapter.put("body", text("SELECT body FROM chapters WHERE id=?", id));
                            outlines |= putOutline(chapter, "chapter_outlines", id);
                        }
                        else {
                            chapter.put("status", items.getString(3));
                            if (items.getInt(2) != 0) chapter.put("hasDraft", true);
                        }
                        chapters.put(chapter);
                    }
                }
                volumes.put(volume.put("chapters", chapters));
            }
        }
        if (outlines) work.put("version", 2);
        work.put("volumes", volumes);
        if (readableOnly) {
            return work.put("people", new DeviceCharacters(getReadableDatabase()).people(workId, false))
                    .put("plot", new DevicePlot(getReadableDatabase()).records(workId));
        }
        if (includeBody) {
            JSONObject people = new DeviceCharacters(getReadableDatabase()).snapshot(workId);
            if (people != null) work.put("version", 3).put("characters", people);
            JSONObject world = new DeviceWorld(getReadableDatabase()).snapshot(workId);
            if (world != null) work.put("version", 4).put("world", world);
            if (!forReview) {
                JSONArray summaries = new DeviceSummaries(getReadableDatabase()).snapshot(workId);
                if (summaries.length() > 0) work.put("version", 5).put("summaries", summaries);
            }
            JSONArray history = new DeviceChapterHistory(getReadableDatabase()).snapshot(workId);
            if (history.length() > 0) work.put("version", 6).put("history", history);
            if (!forReview) {
                JSONObject planning = new DevicePlanning(getReadableDatabase()).snapshot(workId);
                if (planning != null) work.put("version", 7).put("planning", planning);
                JSONObject writing = new DeviceWriting(getReadableDatabase()).snapshot(workId);
                if (writing != null) work.put("version", 8).put("writing", writing);
            }
            JSONArray plot = new DevicePlot(getReadableDatabase()).records(workId);
            if (plot.length() > 0) work.put("version", DevicePlot.snapshotVersion(plot)).put("plot", plot);
            JSONArray facts = new DeviceContinuity(getReadableDatabase()).records(workId);
            if (facts.length() > 0) work.put("version", 11).put("continuity", facts);
            JSONArray secrets = new DeviceSecrets(getReadableDatabase()).records(workId);
            if (secrets.length() > 0) work.put("version", 12).put("secrets", secrets);
            JSONArray reviews = new DeviceReviewDecisions(getReadableDatabase()).records(workId);
            if (reviews.length() > 0) work.put("version", 13).put("reviews", reviews);
            if (!forReview) {
                JSONObject style = new DeviceStyleProfiles(getReadableDatabase()).read(workId);
                if (style != null) work.put("version", 14).put("styleProfile", style);
                JSONArray sandbox = DeviceStorySandbox.read(getReadableDatabase(), workId);
                if (sandbox != null && sandbox.length() > 0) work.put("version", 15).put("sandbox", sandbox);
                JSONArray workflows = DeviceWorkflows.list(getReadableDatabase(), workId);
                if (workflows.length() > 0) work.put("version", 16).put("workflows", workflows);
            }
            JSONArray automatic = new DeviceAutoReview(getReadableDatabase()).reports(workId);
            if (automatic.length() > 0) work.put("version", 17).put("autoReview", automatic);
            JSONObject series = forReview ? null : new DeviceSeries(getReadableDatabase()).snapshot(workId);
            if (series != null) work.put("version", 18).put("series", series);
            if (!forReview) {
                JSONArray handoff = handoffNotes(workId);
                if (handoff.length() > 0) work.put("version", 19).put("handoff", handoff);
                JSONArray desk = deskRecords(workId);
                if (desk.length() > 0) work.put("version", 20).put("writingDesk", desk);
                JSONArray notebook = draftRecords(workId);
                if (notebook.length() > 0) work.put("version", 21).put("draftNotebook", notebook);
                for (int i = 0; i < desk.length(); i++) {
                    JSONObject record = desk.getJSONObject(i);
                    if (record.has("pronunciation") || record.getString("kind").equals("homophones")) {
                        work.put("version", 22);
                        break;
                    }
                }
            }
            JSONArray flow = flowRecords(workId);
            if (flow.length() > 0) work.put("version", 23).put("chapterFlow", flow);
            if (!forReview) {
                JSONArray publication = publicationRecords(workId);
                if (publication.length() > 0) work.put("version", 24).put("publication", publication);
                JSONArray testimonies = new DeviceTestimonies(getReadableDatabase()).records(workId);
                if (testimonies.length() > 0) work.put("version", 25).put("testimonies", testimonies);
                JSONArray blindReading = DeviceBlindReading.records(getReadableDatabase(), workId);
                if (blindReading.length() > 0) work.put("version", 26).put("blindReading", blindReading);
                JSONArray explanations = new JSONArray();
                try (Cursor rows = query("SELECT record FROM revision_explanations WHERE work_id=? ORDER BY id", workId)) {
                    while (rows.moveToNext()) explanations.put(new JSONObject(rows.getString(0)));
                }
                if (explanations.length() > 0) work.put("version", 27).put("revisionExplanations", explanations);
                String storyRoute = text("SELECT record FROM story_routes WHERE work_id=?", workId);
                if (storyRoute != null) work.put("version", 28).put("storyRoute", new JSONObject(storyRoute));
                for (int i = 0; i < publication.length(); i++) {
                    JSONObject entry = publication.getJSONObject(i);
                    if (entry.getString("kind").equals("sent") && entry.isNull("copyId")) {
                        work.put("version", 28);
                        break;
                    }
                }
                JSONArray feedback = readerFeedback(workId);
                if (feedback.length() > 0) work.put("version", 29).put("feedback", feedback);
            }
        }
        return work;
    }

    private boolean putOutline(JSONObject item, String table, String ownerId) throws Exception {
        String outline = text("SELECT body FROM " + table + " WHERE owner_id=?", ownerId);
        if (outline == null) return false;
        item.put("outline", outline);
        return true;
    }

    private JSONObject structure(JSONObject args) throws Exception {
        String work = args.getString("workId");
        String action = args.getString("action");
        switch (action) {
            case "create" -> run("INSERT INTO works VALUES (?,?)", work, args.getString("title"));
            case "volume" -> run("INSERT INTO volumes VALUES (?, ?, ?, (SELECT COALESCE(MAX(ordinal)+1,0) FROM volumes WHERE work_id=?))",
                    args.getString("volumeId"), work, args.getString("title"), work);
            case "chapter" -> {
                String volume = args.getString("volumeId");
                if (!work.equals(text("SELECT work_id FROM volumes WHERE id=?", volume))) throw new IllegalStateException();
                run("INSERT INTO chapters (id, volume_id, title, ordinal) VALUES (?, ?, ?, (SELECT COALESCE(MAX(ordinal)+1,0) FROM chapters WHERE volume_id=?))",
                        args.getString("chapterId"), volume, args.getString("title"), volume);
            }
            case "renameWork" -> run("UPDATE works SET title=? WHERE id=?", args.getString("title"), work);
            case "renameVolume" -> run("UPDATE volumes SET title=? WHERE id=? AND work_id=?", args.getString("title"), args.getString("volumeId"), work);
            case "renameChapter" -> run("UPDATE chapters SET title=? WHERE id=? AND volume_id IN (SELECT id FROM volumes WHERE work_id=?)",
                    args.getString("title"), args.getString("chapterId"), work);
            case "moveVolume" -> move("volumes", "work_id", work, args.getString("volumeId"), args.getInt("delta"));
            case "moveChapter" -> {
                String volume = args.getString("volumeId");
                if (!work.equals(text("SELECT work_id FROM volumes WHERE id=?", volume))) throw new IllegalStateException();
                move("chapters", "volume_id", volume, args.getString("chapterId"), args.getInt("delta"));
            }
            case "transferChapter" -> {
                JSONObject undo = transferChapter(work, args);
                return directory(work, false).put("chapterMove", new JSONObject().put("undo", undo));
            }
            case "chapterStatus" -> {
                String chapter = args.getString("chapterId");
                if (!args.getString("volumeId").equals(text("SELECT volume_id FROM chapters WHERE id=?", chapter)))
                    throw new DeviceBackups.Feedback("章节不属于当前卷。");
                protectEdit();
                new DevicePlanning(getWritableDatabase()).status(work, chapter, args.getString("status"));
            }
            default -> throw new IllegalArgumentException();
        }
        return directory(work, false);
    }

    private void move(String table, String owner, String parent, String id, int delta) {
        String visible = table.equals("chapters") ? "active_chapters" : table;
        long index = number("SELECT ordinal FROM " + visible + " WHERE id=? AND " + owner + "=?", id, parent);
        String neighbor = text("SELECT id FROM " + visible + " WHERE " + owner + "=? AND ordinal" + (delta < 0 ? "<? ORDER BY ordinal DESC" : ">? ORDER BY ordinal")
                + " LIMIT 1", parent, Long.toString(index));
        if (neighbor == null) return;
        long target = number("SELECT ordinal FROM " + visible + " WHERE id=?", neighbor);
        run("UPDATE " + table + " SET ordinal=? WHERE id=?", index, neighbor);
        run("UPDATE " + table + " SET ordinal=? WHERE id=?", target, id);
    }

    private JSONObject transferChapter(String work, JSONObject args) throws Exception {
        String volume = args.getString("volumeId"), target = args.getString("targetVolumeId");
        String chapter = args.getString("chapterId");
        if (volume.equals(target) || !work.equals(text("SELECT work_id FROM volumes WHERE id=?", volume)) ||
                !work.equals(text("SELECT work_id FROM volumes WHERE id=?", target))) {
            throw new DeviceBackups.Feedback("请选择当前作品的另一卷。");
        }
        String next;
        try (Cursor row = query("SELECT ordinal FROM active_chapters WHERE id=? AND volume_id=?", chapter, volume)) {
            if (!row.moveToFirst()) throw new DeviceBackups.Feedback("章节所在卷已变化，请重新选择。");
            next = text("SELECT id FROM active_chapters WHERE volume_id=? AND ordinal>? ORDER BY ordinal LIMIT 1",
                    volume, Long.toString(row.getLong(0)));
        }
        Object before = args.get("beforeChapterId");
        long ordinal;
        if (before == JSONObject.NULL) {
            ordinal = number("SELECT COALESCE(MAX(ordinal)+1,0) FROM chapters WHERE volume_id=?", target);
        } else {
            try (Cursor row = query("SELECT ordinal FROM active_chapters WHERE id=? AND volume_id=?", args.getString("beforeChapterId"), target)) {
                if (!row.moveToFirst()) throw new DeviceBackups.Feedback("目标章节不属于目标卷。");
                ordinal = row.getLong(0);
            }
            // 隐藏章也占用序号，移出后仍按原相对顺序保留。
            run("UPDATE chapters SET ordinal=ordinal+1 WHERE volume_id=? AND ordinal>=?", target, ordinal);
        }
        run("UPDATE chapters SET volume_id=?, ordinal=? WHERE id=? AND volume_id=?", target, ordinal, chapter, volume);
        return new JSONObject().put("workId", work).put("volumeId", target).put("chapterId", chapter)
                .put("targetVolumeId", volume).put("beforeChapterId", next == null ? JSONObject.NULL : next);
    }

    private static final String SEARCH_CHAPTER = "SELECT c.id, c.title, v.title, c.revision FROM active_chapters c "
            + "JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=?";

    private JSONObject bookSearch(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        if (operation.equals("bookSearchChapter")) {
            return bookSearchChapter(work, args.getString("chapterId"));
        }
        JSONArray result = new JSONArray();
        String queryText = args.getString("query");
        if (!queryText.isEmpty() && queryText.indexOf(0) < 0) {
            try (Cursor rows = query(SEARCH_CHAPTER + " AND instr(c.body, ?) > 0 ORDER BY v.ordinal, c.ordinal", work, queryText)) {
                while (rows.moveToNext()) result.put(savedSearchChapter(work, rows));
            }
        }
        return new JSONObject().put("chapters", result);
    }

    JSONObject bookSearchChapter(String work, String chapterId) throws Exception {
        try (Cursor row = query(SEARCH_CHAPTER + " AND c.id=?", work, chapterId)) {
            return row.moveToFirst() ? savedSearchChapter(work, row) : null;
        }
    }

    JSONArray blindChapters(String work) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = query(SEARCH_CHAPTER + " ORDER BY v.ordinal, c.ordinal", work)) {
            while (rows.moveToNext()) result.put(new JSONObject().put("chapterId", rows.getString(0))
                    .put("chapterTitle", rows.getString(1)).put("volumeTitle", rows.getString(2)));
        }
        return result;
    }

    JSONObject blindHistoricalChapter(String work, String chapterId, String body) throws Exception {
        try (Cursor row = query("SELECT c.title, v.title, c.revision FROM chapters c JOIN volumes v ON v.id=c.volume_id "
                + "WHERE v.work_id=? AND c.id=?", work, chapterId)) {
            return row.moveToFirst() ? new JSONObject().put("workId", work).put("chapterId", chapterId)
                    .put("chapterTitle", row.getString(0)).put("volumeTitle", row.getString(1))
                    .put("revision", row.getLong(2)).put("body", body) : null;
        }
    }

    private JSONArray draftRecords(String workId) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = query("SELECT record FROM draft_notebook WHERE work_id=? ORDER BY id", workId)) {
            while (rows.moveToNext()) records.put(new JSONObject(rows.getString(0)));
        }
        return records;
    }

    private void putDraftRecord(String workId, JSONObject record) throws Exception {
        run("INSERT OR REPLACE INTO draft_notebook VALUES (?, ?, ?)", workId, record.getString("id"), record.toString());
    }

    private JSONObject draftNotebook(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        if (operation.equals("draftRecords")) return new JSONObject().put("records", draftRecords(work));
        JSONObject record = args.getJSONObject("record"), expected = args.optJSONObject("expected"), change = args.optJSONObject("change");
        JSONObject source = record.getJSONObject("source"), manual = args.optJSONObject("manual");
        String id = record.getString("id"), chapterId = source.getString("chapterId");
        JSONObject current = bookSearchChapter(work, chapterId);
        DeviceBackups.Feedback stale = new DeviceBackups.Feedback("记录或正文已变化。请重读当前版本后再操作。");
        String original = text("SELECT record FROM draft_notebook WHERE work_id=? AND id=?", work, id);
        if (current == null || !Objects.equals(original, expected == null ? null : expected.toString()) ||
                (expected != null && (!expected.getString("id").equals(id) || !expected.getString("kind").equals(record.getString("kind")) ||
                        !expected.getJSONObject("source").toString().equals(source.toString())))) throw stale;
        String body = current.getString("body"), quote = source.getString("quote"), state = record.getString("state");
        String digest = DeviceCharacters.hash(body), sourceDigest = source.getString("digest");
        long revision = current.getLong("revision");
        int start = source.getInt("start");
        if (change != null && (!change.getString("chapterId").equals(chapterId) ||
                !change.getString("before").equals(body) || change.getLong("revision") != revision)) throw stale;
        if (expected == null && (!digest.equals(sourceDigest) || start < 0 || !body.startsWith(quote, start))) throw stale;
        if (record.getString("kind").equals("scrap")) {
            if (change == null || manual != null) throw stale;
            String after = change.getString("after"), remainder = record.getString("remainder");
            if (expected == null) {
                if (!state.equals("archived") || !remainder.equals(DeviceCharacters.hash(after)) ||
                        !after.equals(body.substring(0, start) + body.substring(start + quote.length()))) throw stale;
            } else {
                if (!expected.getString("state").equals("archived") || !state.equals("restored") ||
                        !remainder.equals(expected.getString("remainder"))) throw stale;
                String restored = remainder.equals(digest)
                        ? body.substring(0, start) + quote + body.substring(start)
                        : body.isEmpty() ? quote : body + (body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n") + quote;
                if (!after.equals(restored)) throw stale;
            }
        } else {
            String idea = record.isNull("ideaId") ? null : record.getString("ideaId");
            if ((expected != null && expected.getString("state").equals("filled")) ||
                    (state.equals("filled") != (change != null)) || (expected == null && !state.equals("open")) ||
                    (manual != null && change == null) || (idea != null &&
                    number("SELECT EXISTS(SELECT 1 FROM ideas WHERE id=? AND work_id=?)", idea, work) == 0)) throw stale;
            if (change != null) {
                int first = manual == null ? start : manual.getInt("start");
                int last = manual == null ? start + quote.length() : manual.getInt("end");
                String after = change.getString("after");
                if (first < 0 || first >= last || last > body.length() ||
                        !DeviceCharacters.boundary(body, first) || !DeviceCharacters.boundary(body, last) ||
                        (manual == null && !digest.equals(sourceDigest)) ||
                        !after.startsWith(body.substring(0, first)) || !after.endsWith(body.substring(last)) ||
                        after.length() < first + body.length() - last) throw stale;
            }
        }
        String warning;
        Object saved = JSONObject.NULL;
        if (change == null) {
            warning = protectEdit();
        } else {
            JSONObject result = writeDeskBatch(work, new JSONObject().put("generation", args.getString("generation"))
                    .put("changes", new JSONArray().put(change)).put("undo", false));
            warning = result.optString("dailyBackupWarning", null);
            saved = result.getJSONArray("value").getJSONObject(0).getLong("revision");
        }
        putDraftRecord(work, record);
        return new JSONObject().put("value", saved).put("dailyBackupWarning", warning);
    }

    private JSONArray deskRecords(String workId) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = query("SELECT id FROM writing_desk WHERE work_id=? ORDER BY id", workId)) {
            while (rows.moveToNext()) records.put(new JSONObject(text(
                    "SELECT record FROM writing_desk WHERE work_id=? AND id=?", workId, rows.getString(0))));
        }
        return records;
    }

    private void putDeskRecord(String workId, JSONObject record) throws Exception {
        run("INSERT OR REPLACE INTO writing_desk VALUES (?, ?, ?)", workId, record.getString("id"), record.toString());
    }

    private JSONObject writingDesk(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId");
        if (operation.equals("deskRecords")) return new JSONObject().put("records", deskRecords(work));
        if (operation.equals("deskWrite")) {
            JSONObject record = args.getJSONObject("record"), expected = args.optJSONObject("expected");
            String id = record.getString("id");
            String original = text("SELECT record FROM writing_desk WHERE work_id=? AND id=?", work, id);
            if (Objects.equals(original, record.toString())) return new JSONObject();
            if (!Objects.equals(original, expected == null ? null : expected.toString()))
                throw new DeviceBackups.Feedback("这条案头资料已变化。请保留当前文字，重新打开查看已保存版本。");
            if (expected == null && record.getString("kind").equals("reference")) {
                String sourceId = record.getString("sourceId");
                boolean owned = record.getString("source").equals("material")
                        ? number("SELECT EXISTS(SELECT 1 FROM world_entries WHERE work_id=? AND id=?)", work, sourceId) != 0
                        : bookSearchChapter(work, sourceId) != null;
                if (!owned) throw new DeviceBackups.Feedback("参考来源不在当前作品中。");
            }
            String warning = protectEdit();
            putDeskRecord(work, record);
            return new JSONObject().put("dailyBackupWarning", warning);
        }
        return writeDeskBatch(work, args);
    }

    private JSONObject writeDeskBatch(String work, JSONObject args) throws Exception {
        String generation = args.getString("generation");
        JSONArray changes = args.getJSONArray("changes"), receipts = new JSONArray();
        boolean undo = args.getBoolean("undo");
        String stale = "稿件已变化或有待处理草稿。请确认各章正文后重试，整批操作未写入。";
        ArrayList<String> targets = new ArrayList<>();
        Set<String> chapters = new java.util.HashSet<>();
        for (int i = 0; i < changes.length(); i++) {
            JSONObject change = changes.getJSONObject(i);
            String id = change.getString("chapterId");
            long revision = change.getLong("revision");
            String before = change.getString("before"), after = change.getString("after");
            JSONObject current = bookSearchChapter(work, id);
            if (!chapters.add(id) || current == null || current.getLong("revision") != revision
                    || !current.getString("body").equals(before) || before.equals(after)
                    || number("SELECT EXISTS(SELECT 1 FROM drafts WHERE chapter_id=?)", id) != 0)
                throw new DeviceBackups.Feedback(stale);
            String target = undo ? text("SELECT id FROM chapter_versions WHERE chapter_id=? AND local_revision=? AND body=?",
                    id, Long.toString(revision - 1), after) : null;
            if (undo && target == null) throw new DeviceBackups.Feedback(stale);
            targets.add(target);
        }
        if (changes.length() == 0) throw new DeviceBackups.Feedback("请选择要修改的命中。");
        String warning = protectEdit();
        DeviceChapterHistory versions = new DeviceChapterHistory(getWritableDatabase());
        long timestamp = System.currentTimeMillis();
        for (int i = 0; i < changes.length(); i++) {
            JSONObject change = changes.getJSONObject(i);
            String id = change.getString("chapterId");
            long revision = change.getLong("revision");
            JSONObject command = new JSONObject().put("chapterId", id).put("revision", revision).put("generation", generation);
            JSONObject result;
            if (undo) {
                result = history("rollbackChapter", command.put("versionId", targets.get(i)));
            } else {
                versions.keep(id, revision, change.getString("before"), "manual", timestamp);
                result = save(command.put("body", change.getString("after")));
            }
            if (!result.getString("kind").equals("saved")) throw new DeviceBackups.Feedback(stale);
            receipts.put(new JSONObject().put("chapterId", id).put("revision", revision + 1));
        }
        return new JSONObject().put("value", receipts).put("dailyBackupWarning", warning);
    }

    JSONArray bookQaChapters(String work, List<String> terms, Set<String> chapterIds) throws Exception {
        JSONArray result = new JSONArray();
        if (terms.isEmpty() && chapterIds.isEmpty()) return result;
        ArrayList<String> filters = new ArrayList<>(), args = new ArrayList<>();
        args.add(work);
        for (String term : terms) {
            filters.add("instr(c.body, ?) > 0");
            args.add(term);
        }
        for (String id : chapterIds) {
            filters.add("c.id = ?");
            args.add(id);
        }
        String select = SEARCH_CHAPTER + " AND (" + TextUtils.join(" OR ", filters) + ") ORDER BY v.ordinal, c.ordinal";
        try (Cursor rows = query(select, args.toArray(new String[0]))) {
            while (rows.moveToNext()) result.put(savedSearchChapter(work, rows));
        }
        return result;
    }

    private JSONObject savedSearchChapter(String work, Cursor row) throws Exception {
        String id = row.getString(0);
        return new JSONObject().put("workId", work).put("chapterId", id).put("chapterTitle", row.getString(1))
                .put("volumeTitle", row.getString(2)).put("revision", row.getLong(3))
                .put("body", text("SELECT body FROM chapters WHERE id=?", id));
    }

    private JSONObject chapter(String id, boolean remember) throws Exception {
        try (Cursor row = query("SELECT c.title, v.id, v.title, v.work_id, c.revision, p.start_at, p.end_at, p.scroll_top, d.revision FROM active_chapters c JOIN volumes v ON v.id=c.volume_id LEFT JOIN positions p ON p.chapter_id=c.id LEFT JOIN drafts d ON d.chapter_id=c.id WHERE c.id=?", id)) {
            if (!row.moveToFirst()) return null;
            JSONObject chapter = identity(id, row.getString(0)).put("volumeId", row.getString(1)).put("volumeTitle", row.getString(2))
                    .put("workId", row.getString(3)).put("revision", row.getLong(4)).put("generation", generation())
                    .put("body", text("SELECT body FROM chapters WHERE id=?", id))
                    .put("position", new JSONObject().put("selectionStart", row.getInt(5)).put("selectionEnd", row.getInt(6)).put("scrollTop", row.getDouble(7)));
            if (!row.isNull(8)) chapter.put("draft", new JSONObject().put("revision", row.getLong(8)).put("body", text("SELECT body FROM drafts WHERE chapter_id=?", id)));
            chapter.put("outlines", new JSONObject()
                    .put("work", readOutline("work_outlines", row.getString(3)))
                    .put("volume", readOutline("volume_outlines", row.getString(1)))
                    .put("chapter", readOutline("chapter_outlines", id)));
            if (remember) run("INSERT OR REPLACE INTO state VALUES ('recent', ?)", id);
            return chapter;
        }
    }

    private JSONObject readOutline(String table, String id) throws Exception {
        try (Cursor row = query("SELECT revision, draft_revision FROM " + table + " WHERE owner_id=?", id)) {
            if (!row.moveToFirst()) return new JSONObject().put("body", "").put("revision", 0);
            String saved = text("SELECT body FROM " + table + " WHERE owner_id=?", id);
            JSONObject outline = new JSONObject().put("body", saved == null ? "" : saved).put("revision", row.getLong(0));
            if (!row.isNull(1)) outline.put("draft", new JSONObject().put("revision", row.getLong(1))
                    .put("body", text("SELECT draft_body FROM " + table + " WHERE owner_id=?", id)));
            return outline;
        }
    }

    private JSONObject outline(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String work = args.getString("workId"), volume = args.getString("volumeId"), chapter = args.getString("chapterId");
        if (number("SELECT EXISTS(SELECT 1 FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=? AND v.id=? AND v.work_id=?)",
                chapter, volume, work) == 0) throw new DeviceBackups.Feedback("大纲对应的作品、卷和章不匹配。");
        String level = args.getString("level");
        String id = switch (level) {
            case "work" -> work;
            case "volume" -> volume;
            case "chapter" -> chapter;
            default -> throw new IllegalArgumentException("未知大纲层级");
        };
        String table = level + "_outlines";
        JSONObject saved = readOutline(table, id);
        if (operation.equals("readOutline")) return saved;
        Object input = args.get("body");
        if (!(input instanceof String body) || body.indexOf('\0') >= 0 || body.indexOf('\r') >= 0
                || !StandardCharsets.UTF_8.newEncoder().canEncode(body)) throw new IllegalArgumentException("大纲含有无效文字");
        long expected = args.getLong("revision"), revision = saved.getLong("revision");
        if (operation.equals("stashOutline")) {
            if (!body.equals(saved.getString("body"))) {
                run("INSERT OR IGNORE INTO " + table + " (owner_id) VALUES (?)", id);
                run("UPDATE " + table + " SET draft_body=?, draft_revision=? WHERE owner_id=?", body, expected, id);
            } else {
                run("UPDATE " + table + " SET draft_body=NULL, draft_revision=NULL WHERE owner_id=? AND draft_revision=?", id, expected);
            }
            return new JSONObject();
        }
        String warning = backups.warning();
        if (!body.equals(saved.getString("body"))) {
            if (revision != expected) return new JSONObject().put("kind", "conflict");
            warning = backups.beforeEdit(getWritableDatabase());
            writeOutline(table, id, body);
            revision++;
        }
        run("UPDATE " + table + " SET draft_body=NULL, draft_revision=NULL WHERE owner_id=? AND (draft_revision IN (?, ?) OR draft_body=?)",
                id, expected, args.optLong("draftRevision", expected), body);
        return new JSONObject().put("kind", "saved").put("revision", revision).put("dailyBackupWarning", warning);
    }

    private void writeOutline(String table, String id, String body) {
        run("INSERT OR IGNORE INTO " + table + " (owner_id) VALUES (?)", id);
        run("UPDATE " + table + " SET body=?, revision=revision+1 WHERE owner_id=? AND body IS NOT ?", body, id, body);
    }

    private JSONObject writingOverview(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        workTitle(workId);
        DeviceWriting writing = new DeviceWriting(getWritableDatabase());
        if (operation.equals("saveWritingGoals")) {
            JSONObject goals = args.getJSONObject("goals");
            String warning = protectEdit();
            writing.saveGoals(workId, goals);
            return new JSONObject().put("value", writing.overviewGoals(workId)).put("dailyBackupWarning", warning);
        }
        Date today = new Date();
        JSONArray volumes = directory(workId, false).getJSONArray("volumes");
        JSONObject status = new JSONObject().put("draft", 0).put("revising", 0).put("done", 0);
        long words = 0;
        for (int v = 0; v < volumes.length(); v++) {
            JSONObject volume = volumes.getJSONObject(v);
            JSONArray chapters = volume.getJSONArray("chapters");
            long volumeWords = 0;
            for (int c = 0; c < chapters.length(); c++) {
                JSONObject chapter = chapters.getJSONObject(c);
                String chapterStatus = chapter.getString("status");
                int count = DeviceWriting.countWords(text("SELECT body FROM chapters WHERE id=?", chapter.getString("id")));
                chapter.put("order", c + 1).put("words", count);
                volumeWords += count;
                status.put(chapterStatus, status.getInt(chapterStatus) + 1);
            }
            volume.put("order", v + 1).put("words", volumeWords);
            words += volumeWords;
        }
        return new JSONObject().put("today", DeviceWriting.localDate(today)).put("goals", writing.overviewGoals(workId))
                .put("words", words).put("status", status).put("volumes", volumes).put("days", writing.days(workId))
                .put("characterCount", number("SELECT COUNT(*) FROM characters WHERE work_id=?", workId));
    }

    private JSONObject save(JSONObject args) throws Exception {
        if (!current(args)) return new JSONObject().put("kind", "conflict");
        String id = args.getString("chapterId");
        String body = args.getString("body");
        String saved = text("SELECT body FROM active_chapters WHERE id=?", id);
        if (saved == null) throw new IllegalStateException();
        long current = number("SELECT revision FROM chapters WHERE id=?", id);
        long expected = args.getLong("revision");
        String warning = backups.warning();
        if (!saved.equals(body)) {
            if (current != expected) return new JSONObject().put("kind", "conflict");
            Date writtenAt = new Date();
            warning = backups.beforeEdit(getWritableDatabase());
            new DeviceCharacters(getWritableDatabase()).revised(id, saved, body, current);
            new DeviceWorld(getWritableDatabase()).revised(id, saved, body, current);
            new DevicePlanning(getWritableDatabase()).revised(id, saved, body, current);
            run("UPDATE chapters SET body=?, revision=revision+1 WHERE id=? AND revision=?", body, id, expected);
            String workId = text("SELECT v.work_id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=?", id);
            putFlowRecord(workId, DeviceChapterFlow.save(id, writtenAt.getTime(), saved, body));
            new DeviceWriting(getWritableDatabase()).record(id, writtenAt, DeviceWriting.countWords(body) - DeviceWriting.countWords(saved));
            current++;
        }
        run("DELETE FROM drafts WHERE chapter_id=? AND (revision=? OR body=?)", id, expected, body);
        return new JSONObject().put("kind", "saved").put("revision", current).put("dailyBackupWarning", warning);
    }

    private JSONObject stageImport(JSONObject args) throws Exception {
        requireCurrent(args);
        JSONArray chapters = args.getJSONArray("chapters");
        if (chapters.length() == 0) throw new DeviceBackups.Feedback("旧稿没有可导入的章节。");
        String id = UUID.randomUUID().toString();
        importPreview = new ImportPreview(id, args.getString("generation"), chapters);
        return new JSONObject().put("id", id);
    }

    private void cancelImport(String id) {
        if (importPreview != null && importPreview.id().equals(id)) importPreview = null;
    }

    private JSONObject confirmImport(JSONObject args) throws Exception {
        ImportPreview preview = importPreview;
        if (preview == null || !preview.id().equals(args.optString("id")) || !preview.generation().equals(generation())) {
            throw new DeviceBackups.Feedback("该旧稿预览已失效，请重新选择文件。");
        }
        String title = args.getString("title").trim();
        if (title.isEmpty() || title.length() > 160 || title.chars().anyMatch(c -> c < 32)) {
            throw new DeviceBackups.Feedback("请输入有效的作品名。");
        }
        JSONObject imported = transaction(() -> {
            String warning = protectEdit();
            String workId = preview.id(), volumeId = UUID.randomUUID().toString(), firstId = UUID.randomUUID().toString();
            long timestamp = System.currentTimeMillis();
            run("INSERT INTO works VALUES (?, ?)", workId, title);
            run("INSERT INTO volumes VALUES (?, ?, ?, 0)", volumeId, workId, "正文");
            DeviceChapterHistory versions = new DeviceChapterHistory(getWritableDatabase());
            for (int i = 0; i < preview.chapters().length(); i++) {
                JSONObject item = preview.chapters().getJSONObject(i);
                String chapterId = i == 0 ? firstId : UUID.randomUUID().toString();
                String body = item.getString("body");
                run("INSERT INTO chapters (id, volume_id, title, ordinal, body, revision) VALUES (?, ?, ?, ?, ?, 1)",
                        chapterId, volumeId, item.getString("title"), i, body);
                versions.add(chapterId, 1, body, "import", timestamp);
            }
            return new JSONObject().put("directory", directory(workId, false)).put("chapter", chapter(firstId, true))
                    .put("dailyBackupWarning", warning);
        });
        // 只有事务成功后才消耗预览，失败可以用同一预览重试。
        importPreview = null;
        return imported;
    }

    private JSONObject history(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String id = args.getString("chapterId");
        DeviceChapterHistory versions = new DeviceChapterHistory(getWritableDatabase());
        if (operation.equals("readChapterVersion")) {
            return new JSONObject().put("body", versions.body(id, args.getString("versionId")));
        }
        String title = text("SELECT title FROM chapters WHERE id=?", id);
        if (title == null) throw new DeviceBackups.Feedback("此章已找不到，请从目录重新选择。");
        long revision = number("SELECT revision FROM chapters WHERE id=?", id);
        String body = text("SELECT body FROM chapters WHERE id=?", id);
        if (operation.equals("chapterHistory")) {
            return new JSONObject().put("current", new JSONObject().put("chapterId", id).put("chapterTitle", title)
                    .put("revision", revision).put("body", body)).put("versions", versions.list(id));
        }
        if (args.getLong("revision") != revision || number("SELECT EXISTS(SELECT 1 FROM drafts WHERE chapter_id=?)", id) != 0) {
            return new JSONObject().put("kind", "conflict");
        }
        long timestamp = System.currentTimeMillis();
        if (operation.equals("retainVersion")) {
            return new JSONObject().put("kind", "saved").put("version", versions.keep(id, revision, body, "manual", timestamp));
        }
        String target = versions.body(id, args.getString("versionId"));
        String warning = protectEdit();
        versions.keep(id, revision, body, "before-rollback", timestamp);
        new DeviceCharacters(getWritableDatabase()).revised(id, body, target, revision);
        new DeviceWorld(getWritableDatabase()).revised(id, body, target, revision);
        new DevicePlanning(getWritableDatabase()).revised(id, body, target, revision);
        run("UPDATE chapters SET body=?, revision=revision+1 WHERE id=?", target, id);
        run("UPDATE positions SET start_at=MIN(start_at, ?), end_at=MIN(end_at, ?) WHERE chapter_id=?", target.length(), target.length(), id);
        versions.add(id, revision + 1, target, "rollback", timestamp);
        return new JSONObject().put("kind", "saved").put("chapter", chapter(id, false)).put("dailyBackupWarning", warning);
    }

    private JSONObject position(JSONObject args) throws Exception {
        if (!current(args)) return new JSONObject();
        String id = args.getString("chapterId");
        if (number("SELECT revision FROM chapters WHERE id=?", id) == args.getLong("revision")) {
            run("INSERT OR REPLACE INTO positions VALUES (?, ?, ?, ?)", id, args.getInt("selectionStart"), args.getInt("selectionEnd"), args.getDouble("scrollTop"));
        }
        return new JSONObject();
    }

    private JSONObject stash(JSONObject args) throws Exception {
        run("INSERT OR REPLACE INTO drafts VALUES (?, ?, ?)", args.getString("chapterId"), args.getString("body"), args.getLong("revision"));
        return new JSONObject();
    }

    private JSONObject discardDraft(JSONObject args) throws Exception {
        run("DELETE FROM drafts WHERE chapter_id=? AND body=? AND revision=?", args.getString("chapterId"), args.getString("body"), args.getLong("revision"));
        return new JSONObject();
    }

    private boolean hasDrafts(String id) {
        return number("SELECT EXISTS(SELECT 1 FROM drafts d JOIN chapters c ON c.id=d.chapter_id JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=?)", id) != 0;
    }

    private boolean hasSyncDrafts(String id) {
        return hasDrafts(id) || number("SELECT EXISTS(SELECT 1 FROM work_outlines WHERE owner_id=? AND draft_body IS NOT NULL"
                + " UNION ALL SELECT 1 FROM volume_outlines o JOIN volumes v ON v.id=o.owner_id WHERE v.work_id=? AND o.draft_body IS NOT NULL"
                + " UNION ALL SELECT 1 FROM chapter_outlines o JOIN chapters c ON c.id=o.owner_id JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? AND o.draft_body IS NOT NULL)",
                id, id, id) != 0;
    }

    private String nullable(JSONObject value, String key) throws Exception {
        return value.isNull(key) ? null : value.getString(key);
    }

    private Object jsonNull(String value) { return value == null ? JSONObject.NULL : value; }

    private JSONObject binding(String destination, String id) throws Exception {
        try (Cursor row = query("SELECT etag, synced_at FROM bindings WHERE destination=? AND work_id=?", destination, id)) {
            if (!row.moveToFirst()) return null;
            return new JSONObject().put("base", jsonNull(text("SELECT base FROM bindings WHERE destination=? AND work_id=?", destination, id)))
                    .put("etag", row.isNull(0) ? JSONObject.NULL : row.getString(0))
                    .put("syncedAt", row.isNull(1) ? JSONObject.NULL : row.getLong(1))
                    .put("pending", jsonNull(text("SELECT pending FROM bindings WHERE destination=? AND work_id=?", destination, id)));
        }
    }

    private boolean sameBinding(JSONObject a, JSONObject b) throws Exception {
        if (a == null || b == null) return a == b;
        for (String key : new String[]{"base", "etag", "syncedAt", "pending"}) {
            if (!Objects.equals(nullable(a, key), nullable(b, key))) return false;
        }
        return true;
    }

    private JSONArray handoffNotes(String workId) throws Exception {
        JSONArray notes = new JSONArray();
        try (Cursor rows = query("SELECT id FROM handoff_notes WHERE work_id=? ORDER BY id", workId)) {
            while (rows.moveToNext()) notes.put(new JSONObject(text(
                    "SELECT record FROM handoff_notes WHERE work_id=? AND id=?", workId, rows.getString(0))));
        }
        return notes;
    }

    private void putHandoff(String workId, JSONObject note) throws Exception {
        run("INSERT OR REPLACE INTO handoff_notes VALUES (?, ?, ?)", workId, note.getString("id"), note.toString());
    }

    private JSONObject writeHandoff(JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        JSONObject write = args.getJSONObject("write");
        JSONObject note = write.getJSONObject("note");
        JSONObject source = note.getJSONObject("source");
        String id = note.getString("id");
        String original = text("SELECT record FROM handoff_notes WHERE work_id=? AND id=?", workId, id);
        JSONObject expected = write.optJSONObject("expected");
        var changed = new DeviceBackups.Feedback("便签或正文已变化，请重读后再操作。");
        if (!Objects.equals(original, expected == null ? null : expected.toString())) throw changed;
        if (expected != null && (expected.getBoolean("done") || !expected.getString("text").equals(note.getString("text"))
                || expected.getLong("createdAt") != note.getLong("createdAt")
                || !expected.getJSONObject("source").getString("chapterId").equals(source.getString("chapterId")))) throw changed;
        if (note.getBoolean("done")) {
            if (expected == null || !expected.getJSONObject("source").toString().equals(source.toString())) throw changed;
        } else {
            String chapterId = source.getString("chapterId");
            long revision = number("SELECT c.revision FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=? AND v.work_id=?",
                    chapterId, workId);
            if (revision < 1 || write.getLong("revision") != revision) throw changed;
            String body = text("SELECT body FROM chapters WHERE id=?", chapterId);
            int start = source.getInt("start"), end = source.getInt("end");
            if (start >= end || !DeviceCharacters.boundary(body, start) || !DeviceCharacters.boundary(body, end)
                    || !body.substring(start, end).equals(source.getString("quote"))
                    || !DeviceCharacters.hash(body).equals(source.getString("bodyHash"))) throw changed;
        }
        protectEdit();
        putHandoff(workId, note);
        return new JSONObject();
    }

    private void markSyncConflict(String destination, String id, boolean conflict) {
        if (conflict) {
            run("INSERT INTO webdav_work_preferences (destination, work_id, conflict) VALUES (?, ?, 1)"
                    + " ON CONFLICT (destination, work_id) DO UPDATE SET conflict=1", destination, id);
        } else run("UPDATE webdav_work_preferences SET conflict=0 WHERE destination=? AND work_id=?", destination, id);
    }

    private JSONObject workSyncState(String operation, JSONObject args) throws Exception {
        String id = args.getString("id"), destination = args.getString("destination");
        JSONObject binding = binding(destination, id);
        boolean bound = binding != null && !binding.isNull("base");
        if (operation.equals("workSyncConflict")) {
            if (current(args)) markSyncConflict(destination, id, args.getBoolean("conflict"));
            return new JSONObject();
        }
        if (operation.equals("workSyncAutomatic")) {
            requireCurrent(args);
            if (!bound) throw new DeviceBackups.Feedback("请先手动同步并绑定这部作品。");
            run("INSERT INTO webdav_work_preferences (destination, work_id, automatic) VALUES (?, ?, ?)"
                    + " ON CONFLICT (destination, work_id) DO UPDATE SET automatic=excluded.automatic",
                    destination, id, args.getBoolean("enabled") ? 1 : 0);
        }
        boolean enabled = false, conflict = false;
        if (bound) try (Cursor row = query("SELECT automatic, conflict FROM webdav_work_preferences WHERE destination=? AND work_id=?", destination, id)) {
            if (row.moveToFirst()) {
                enabled = row.getInt(0) == 1;
                conflict = row.getInt(1) == 1;
            }
        }
        String status = conflict ? "conflict" : bound && syncClean(args).getBoolean("clean") ? "synced" : "local";
        return new JSONObject().put("bound", bound).put("enabled", enabled).put("status", status);
    }

    private JSONObject syncRead(JSONObject args) throws Exception {
        String id = args.getString("id");
        return new JSONObject().put("snapshot", directory(id, true))
                .put("binding", binding(args.getString("destination"), id)).put("hasDrafts", hasSyncDrafts(id))
                .put("generation", generation());
    }

    private JSONObject syncClean(JSONObject args) throws Exception {
        String id = args.getString("id");
        JSONObject binding = binding(args.getString("destination"), id);
        String base = binding == null ? null : nullable(binding, "base");
        JSONObject current = base == null ? null : directory(id, true);
        return new JSONObject().put("clean", current != null && !hasSyncDrafts(id) && binding.isNull("pending") &&
                current.toString().equals(new JSONObject(base).toString()));
    }

    private void saveBinding(String destination, String id, JSONObject value) throws Exception {
        if (value == null) run("DELETE FROM bindings WHERE destination=? AND work_id=?", destination, id);
        else run("INSERT OR REPLACE INTO bindings VALUES (?, ?, ?, ?, ?, ?)", destination, id,
                nullable(value, "base"), nullable(value, "etag"), value.isNull("syncedAt") ? null : value.getLong("syncedAt"), nullable(value, "pending"));
    }

    private JSONObject syncWrite(String operation, JSONObject args) throws Exception {
        if (!current(args)) return new JSONObject().put("ok", false);
        String destination = args.getString("destination");
        String id = args.getString("id");
        if (operation.equals("syncPreserve")) {
            run("INSERT OR IGNORE INTO divergences VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args.getString("key"), id, destination,
                    args.getString("title"), args.getLong("savedAt"), args.getString("local"), args.getString("remote"), nullable(args, "base"));
            return new JSONObject().put("ok", true);
        }
        JSONObject current = binding(destination, id);
        JSONObject next = args.optJSONObject("next");
        if (!sameBinding(current, args.optJSONObject("expected"))) return new JSONObject().put("ok", false);
        if (operation.equals("syncApply") || operation.equals("syncStage")) {
            JSONObject local = directory(id, true);
            JSONObject expected = args.optJSONObject("local");
            if (hasSyncDrafts(id) || !Objects.equals(local == null ? null : local.toString(), expected == null ? null : expected.toString())) {
                return new JSONObject().put("ok", false);
            }
            JSONArray ideaIds = args.optJSONArray("ideaIds");
            if (ideaIds != null && new DevicePlanning(getWritableDatabase()).hasOtherOwner(id, ideaIds))
                throw new DeviceBackups.Feedback(DevicePlanning.OTHER_OWNER);
            if (operation.equals("syncStage") && new DeviceWriting(getWritableDatabase()).hasConflict(id, args.optJSONArray("writingRecords")))
                throw new DeviceBackups.Feedback(DeviceWriting.CONFLICT);
            if (operation.equals("syncApply")) {
                JSONObject target = args.getJSONObject("remote");
                if (local == null || !local.toString().equals(target.toString())) {
                    // 复用每日保护副本；正文和共同底稿仍在同一笔事务中保存。
                    if (local != null) backups.beforeEdit(getWritableDatabase());
                    DeviceCharacters.ChapterSources originals = new DeviceCharacters.ChapterSources(id);
                    if (target.has("characters") || target.has("world") || target.has("planning")) {
                        originals.add(local);
                        originals.addStored(current == null ? null : nullable(current, "base"));
                        originals.add(args.optJSONObject("source"));
                        originals.useRetained(target);
                    }
                    applySnapshot(target, originals);
                }
            }
        }
        saveBinding(destination, id, next);
        if (operation.equals("syncApply") || operation.equals("syncConfirm")) markSyncConflict(destination, id, false);
        return new JSONObject().put("ok", true);
    }

    private void applySnapshot(JSONObject work, DeviceCharacters.ChapterSources originals) throws Exception {
        String workId = work.getString("id");
        DeviceAutoReview review = new DeviceAutoReview(getWritableDatabase());
        boolean hadActiveReview = review.hasQueue(workId);
        DeviceCharacters characters = new DeviceCharacters(getWritableDatabase());
        DeviceWorld world = new DeviceWorld(getWritableDatabase());
        DevicePlanning planning = new DevicePlanning(getWritableDatabase());
        run("INSERT OR IGNORE INTO works VALUES (?, ?)", workId, work.getString("title"));
        run("UPDATE works SET title=? WHERE id=?", work.getString("title"), workId);
        if (work.has("outline")) writeOutline("work_outlines", workId, work.getString("outline"));
        JSONArray volumes = work.getJSONArray("volumes");
        for (int v = 0; v < volumes.length(); v++) {
            JSONObject volume = volumes.getJSONObject(v);
            String volumeId = volume.getString("id");
            String owner = text("SELECT work_id FROM volumes WHERE id=?", volumeId);
            if (owner == null) run("INSERT INTO volumes VALUES (?, ?, ?, ?)", volumeId, workId, volume.getString("title"), v);
            else {
                if (!workId.equals(owner)) throw new IllegalStateException();
                run("UPDATE volumes SET title=?, ordinal=? WHERE id=?", volume.getString("title"), v, volumeId);
            }
            if (volume.has("outline")) writeOutline("volume_outlines", volumeId, volume.getString("outline"));
            JSONArray chapters = volume.getJSONArray("chapters");
            for (int c = 0; c < chapters.length(); c++) {
                JSONObject chapter = chapters.getJSONObject(c);
                String chapterId = chapter.getString("id");
                String body = chapter.getString("body");
                String chapterOwner = text("SELECT v.work_id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=?", chapterId);
                if (chapterOwner == null) {
                    run("INSERT INTO chapters (id, volume_id, title, ordinal, body) VALUES (?, ?, ?, ?, ?)", chapterId, volumeId, chapter.getString("title"), c, body);
                } else {
                    if (!workId.equals(chapterOwner)) throw new IllegalStateException();
                    String previous = text("SELECT body FROM chapters WHERE id=?", chapterId);
                    if (!body.equals(previous)) {
                        long revision = number("SELECT revision FROM chapters WHERE id=?", chapterId);
                        characters.revised(chapterId, previous, body, revision);
                        world.revised(chapterId, previous, body, revision);
                        planning.revised(chapterId, previous, body, revision);
                    }
                    run("UPDATE chapters SET volume_id=?, title=?, ordinal=?, revision=revision+(body<>?), body=? WHERE id=?",
                            volumeId, chapter.getString("title"), c, body, body, chapterId);
                }
                if (chapter.has("outline")) writeOutline("chapter_outlines", chapterId, chapter.getString("outline"));
            }
        }
        if (work.has("characters")) characters.apply(workId, work.getJSONObject("characters"), originals);
        if (work.has("world")) world.apply(workId, work.getJSONObject("world"), originals);
        JSONArray summaries = work.optJSONArray("summaries");
        if (summaries != null) {
            DeviceSummaries saved = new DeviceSummaries(getWritableDatabase());
            for (int i = 0; i < summaries.length(); i++) saved.put(summaries.getJSONObject(i), workId);
        }
        JSONArray history = work.optJSONArray("history");
        if (history != null) new DeviceChapterHistory(getWritableDatabase()).apply(workId, history);
        if (work.has("planning")) planning.apply(workId, work.getJSONObject("planning"), originals);
        if (work.has("writing")) new DeviceWriting(getWritableDatabase()).apply(workId, work.getJSONObject("writing"));
        if (work.has("plot")) new DevicePlot(getWritableDatabase()).apply(workId, work.getJSONArray("plot"));
        if (work.getInt("version") >= 11) new DeviceContinuity(getWritableDatabase()).replaceSynced(workId,
                work.has("continuity") ? work.getJSONArray("continuity") : new JSONArray());
        if (work.has("secrets")) new DeviceSecrets(getWritableDatabase()).replaceSynced(workId, work.getJSONArray("secrets"));
        if (work.has("testimonies")) new DeviceTestimonies(getWritableDatabase()).replaceSynced(workId, work.getJSONArray("testimonies"));
        JSONArray blindReading = work.optJSONArray("blindReading");
        if (blindReading != null) for (int i = 0; i < blindReading.length(); i++) {
            DeviceBlindReading.insert(getWritableDatabase(), workId, blindReading.getJSONObject(i));
        }
        JSONArray explanations = work.optJSONArray("revisionExplanations");
        if (explanations != null) for (int i = 0; i < explanations.length(); i++) {
            insertRevisionExplanation(workId, explanations.getJSONObject(i));
        }
        if (work.has("reviews")) new DeviceReviewDecisions(getWritableDatabase()).apply(workId, work.getJSONArray("reviews"));
        if (work.has("styleProfile")) new DeviceStyleProfiles(getWritableDatabase()).put(workId, work.getJSONObject("styleProfile"));
        if (work.has("sandbox")) DeviceStorySandbox.put(getWritableDatabase(), workId, work.getJSONArray("sandbox"));
        if (work.has("workflows")) DeviceWorkflows.apply(getWritableDatabase(), workId, work.getJSONArray("workflows"));
        if (work.has("autoReview")) review.put(workId, work.getJSONArray("autoReview"));
        if (work.has("series")) new DeviceSeries(getWritableDatabase()).apply(workId, work.getJSONObject("series"), null);
        JSONArray handoff = work.optJSONArray("handoff");
        if (handoff != null) for (int i = 0; i < handoff.length(); i++) putHandoff(workId, handoff.getJSONObject(i));
        JSONArray desk = work.optJSONArray("writingDesk");
        if (desk != null) for (int i = 0; i < desk.length(); i++) putDeskRecord(workId, desk.getJSONObject(i));
        JSONArray notebook = work.optJSONArray("draftNotebook");
        if (notebook != null) for (int i = 0; i < notebook.length(); i++) putDraftRecord(workId, notebook.getJSONObject(i));
        JSONArray flow = work.optJSONArray("chapterFlow");
        if (flow != null) for (int i = 0; i < flow.length(); i++) putFlowRecord(workId, flow.getJSONObject(i));
        JSONArray publication = work.optJSONArray("publication");
        if (publication != null) for (int i = 0; i < publication.length(); i++) putPublication(workId, publication.getJSONObject(i));
        JSONArray feedback = work.optJSONArray("feedback");
        if (feedback != null) replaceFeedback(workId, feedback);
        JSONObject storyRoute = work.optJSONObject("storyRoute");
        if (storyRoute != null) putStoryRoute(workId, storyRoute);
        run("UPDATE state SET value=(SELECT c.id FROM active_chapters c JOIN volumes v ON v.id=c.volume_id "
                + "WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal LIMIT 1) WHERE key='recent' "
                + "AND value IN (SELECT c.id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=?) "
                + "AND value NOT IN (SELECT id FROM active_chapters)", workId, workId);
        if (!hadActiveReview) review.clear(workId);
    }

    private JSONArray flowRecords(String workId) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = query("SELECT id FROM chapter_flow WHERE work_id=? ORDER BY id", workId)) {
            while (rows.moveToNext()) records.put(new JSONObject(text("SELECT record FROM chapter_flow WHERE work_id=? AND id=?",
                    workId, rows.getString(0))));
        }
        return records;
    }

    private void putFlowRecord(String workId, JSONObject record) throws Exception {
        String id = record.getString("id");
        String prior = text("SELECT record FROM chapter_flow WHERE work_id=? AND id=?", workId, id);
        if (Objects.equals(prior, record.toString())) return;
        if (prior != null) throw new DeviceBackups.Feedback("相同拆并或回放记录已有其他内容。");
        run("INSERT INTO chapter_flow VALUES (?,?,?,?)", workId, id, record.toString(),
                record.getString("kind").equals("merge") ? record.getString("right") : null);
    }

    private JSONObject chapterFlow(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        JSONObject snapshot = directory(workId, true);
        if (snapshot == null) throw new DeviceBackups.Feedback("作品已找不到。");
        String stamp = DeviceCharacters.hash(snapshot.toString());
        if (operation.equals("chapterFlowState")) {
            JSONObject revisions = new JSONObject();
            try (Cursor rows = query("SELECT c.id,c.revision FROM active_chapters c JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=?", workId)) {
                while (rows.moveToNext()) revisions.put(rows.getString(0), rows.getLong(1));
            }
            return new JSONObject().put("snapshot", snapshot).put("stamp", stamp).put("revisions", revisions);
        }
        String id = args.getString("chapterId");
        if (!stamp.equals(args.getString("stamp")) || hasSyncDrafts(workId) || number("SELECT COUNT(*) FROM active_chapters c "
                + "JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? AND c.id=? AND c.revision=?",
                workId, id, Long.toString(args.getLong("revision"))) != 1)
            throw new DeviceBackups.Feedback("正文或目录已变，或仍有待保存的草稿。请核对后重试。");
        JSONObject target = args.getJSONObject("target");
        if (!workId.equals(target.getString("id"))) throw new DeviceBackups.Feedback("操作不属于当前作品。");
        String warning = protectEdit();
        DeviceCharacters.ChapterSources originals = new DeviceCharacters.ChapterSources(workId);
        originals.add(snapshot);
        applySnapshot(target, originals);
        return new JSONObject().put("warning", warning);
    }

    private String publicationRecord(String workId, String id) {
        StringBuilder record = new StringBuilder();
        try (Cursor rows = query("SELECT record FROM publication_records WHERE work_id=? AND id=? ORDER BY part", workId, id)) {
            while (rows.moveToNext()) record.append(rows.getString(0));
        }
        return record.length() == 0 ? null : record.toString();
    }

    private JSONArray publicationRecords(String workId) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = query("SELECT id FROM publication_records WHERE work_id=? AND part=0 ORDER BY id", workId)) {
            while (rows.moveToNext()) records.put(new JSONObject(publicationRecord(workId, rows.getString(0))));
        }
        return records;
    }

    private void putPublication(String workId, JSONObject record) throws Exception {
        String id = record.getString("id"), json = record.toString();
        if (json.equals(publicationRecord(workId, id))) return;
        run("DELETE FROM publication_records WHERE work_id=? AND id=?", workId, id);
        // 整书净稿分段存放，避免大留版超出 Android 数据库游标容量。
        for (int start = 0, part = 0; start < json.length(); part++) {
            int end = Math.min(start + 128 * 1024, json.length());
            if (end < json.length() && Character.isHighSurrogate(json.charAt(end - 1))) end--;
            run("INSERT INTO publication_records VALUES (?,?,?,?)", workId, id, part, json.substring(start, end));
            start = end;
        }
    }

    private boolean publicationChapter(String workId, String chapterId) {
        return number("SELECT count(*) FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? AND c.id=?", workId, chapterId) == 1;
    }

    private void putStoryRoute(String workId, JSONObject route) {
        run("INSERT OR REPLACE INTO story_routes VALUES (?,?)", workId, route.toString());
    }

    private JSONObject saveStoryRoute(JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        workTitle(workId);
        JSONObject route = args.getJSONObject("route"), expected = args.optJSONObject("expected");
        String prior = text("SELECT record FROM story_routes WHERE work_id=?", workId);
        if (Objects.equals(prior, route.toString())) return new JSONObject();
        DeviceBackups.Feedback stale = new DeviceBackups.Feedback("日期、地图或引用已变化，请检查后重新预览。");
        if (!Objects.equals(prior, expected == null ? null : expected.toString())) throw stale;
        JSONArray maps = route.getJSONArray("maps");
        for (int i = 0; i < maps.length(); i++) {
            JSONArray pins = maps.getJSONObject(i).getJSONArray("pins");
            for (int j = 0; j < pins.length(); j++) {
                String id = pins.getJSONObject(j).getString("placeId");
                if (number("SELECT COUNT(*) FROM world_entries WHERE work_id=? AND id=?", workId, id) != 1) throw stale;
            }
        }
        for (String key : List.of("dates", "orders", "journeys")) {
            JSONArray rows = route.getJSONArray(key);
            for (int i = 0; i < rows.length(); i++) {
                JSONObject row = rows.getJSONObject(i);
                for (String field : key.equals("dates") ? List.of("eventId") : List.of("fromId", "toId")) {
                    String record = text("SELECT record FROM plot_records WHERE work_id=? AND id=?", workId, row.getString(field));
                    if (record == null || !new JSONObject(record).getString("kind").equals("event")) throw stale;
                }
                if (key.equals("journeys")) for (String field : List.of("fromPlaceId", "toPlaceId")) {
                    if (!row.isNull(field) && number("SELECT COUNT(*) FROM world_entries WHERE work_id=? AND id=?",
                            workId, row.getString(field)) != 1) throw stale;
                }
            }
        }
        String warning = protectEdit();
        putStoryRoute(workId, route);
        return new JSONObject().put("warning", warning);
    }

    private void insertRevisionExplanation(String workId, JSONObject record) throws Exception {
        String id = record.getString("id"), json = record.toString();
        String prior = text("SELECT record FROM revision_explanations WHERE work_id=? AND id=?", workId, id);
        if (json.equals(prior)) return;
        if (prior != null) throw new DeviceBackups.Feedback("同一条改稿解释的内容不同。已保留原记录。");
        run("INSERT INTO revision_explanations VALUES (?,?,?)", workId, id, json);
    }

    private JSONObject saveRevisionExplanation(JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        JSONObject record = args.getJSONObject("record");
        if (!publicationChapter(workId, record.getJSONObject("before").getString("chapterId")) ||
                !publicationChapter(workId, record.getJSONObject("after").getString("chapterId"))) {
            throw new DeviceBackups.Feedback("改稿解释无效，或原文已不可用。");
        }
        insertRevisionExplanation(workId, record);
        return new JSONObject();
    }

    private JSONArray readerFeedback(String workId) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = query("SELECT record FROM reader_feedback WHERE work_id=? ORDER BY key", workId)) {
            while (rows.moveToNext()) records.put(new JSONObject(rows.getString(0)));
        }
        return records;
    }

    private void replaceFeedback(String workId, JSONArray records) throws Exception {
        run("DELETE FROM reader_feedback WHERE work_id=?", workId);
        for (int i = 0; i < records.length(); i++) {
            JSONObject row = records.getJSONObject(i);
            run("INSERT INTO reader_feedback VALUES (?,?,?)", workId, row.getString("id"), row.toString());
        }
    }

    private JSONArray ledgerRows(String scope, boolean keyed) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = scope == null ? query("SELECT key, record FROM income_rows ORDER BY key")
                : query("SELECT key, record FROM income_rows WHERE scope=? ORDER BY key", scope)) {
            while (rows.moveToNext()) {
                JSONObject row = new JSONObject(rows.getString(1));
                records.put(keyed ? new JSONObject().put("key", rows.getString(0)).put("row", row) : row);
            }
        }
        return records;
    }

    private boolean matchesRecords(JSONArray before, JSONArray expected, String key) throws Exception {
        if (before.length() != expected.length()) return false;
        java.util.Map<String, String> found = new java.util.HashMap<>();
        for (int i = 0; i < before.length(); i++) {
            JSONObject row = before.getJSONObject(i);
            found.put(row.getString(key), row.toString());
        }
        for (int i = 0; i < expected.length(); i++) {
            JSONObject row = expected.getJSONObject(i);
            if (!row.toString().equals(found.remove(row.getString(key)))) return false;
        }
        return found.isEmpty();
    }

    private JSONObject readerRecords(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        DeviceBackups.Feedback stale = new DeviceBackups.Feedback("录入依据已变化，请重新打开预览后确认。");
        if (operation.equals("feedbackState") || operation.equals("feedbackSave")) {
            String workId = args.getString("workId");
            workTitle(workId);
            if (operation.equals("feedbackState")) {
                JSONObject work = directory(workId, true);
                return new JSONObject().put("title", work.getString("title")).put("volumes", work.getJSONArray("volumes"))
                        .put("chapterFlow", work.optJSONArray("chapterFlow")).put("publication", work.optJSONArray("publication"))
                        .put("feedback", readerFeedback(workId)).put("works", shelf().getJSONArray("works"));
            }
            // 同一事务内核对原发稿依据与既有反馈，再落盘作者确认的整批记录。
            if (!matchesRecords(readerFeedback(workId), args.getJSONArray("expected"), "id") ||
                    !matchesRecords(publicationRecords(workId), args.getJSONArray("publication"), "id")) throw stale;
            String warning = protectEdit();
            replaceFeedback(workId, args.getJSONArray("rows"));
            return new JSONObject().put("warning", warning);
        }
        String scope = args.optString("scope", null), destination = args.optString("destination", null);
        boolean allowed = false;
        if (scope != null) {
            if (!scope.equals("account")) workTitle(scope);
            if (destination == null || !destination.matches("[0-9a-f]{64}")) throw stale;
            if (operation.equals("ledgerConsent") && args.has("enabled")) {
                if (args.getBoolean("enabled")) run("INSERT OR IGNORE INTO income_consent VALUES (?,?)", destination, scope);
                else run("DELETE FROM income_consent WHERE destination=? AND scope=?", destination, scope);
            }
            allowed = number("SELECT EXISTS(SELECT 1 FROM income_consent WHERE destination=? AND scope=?)", destination, scope) != 0;
        }
        if (operation.equals("ledgerConsent")) return new JSONObject().put("enabled", allowed);
        if (scope != null && !allowed) throw new DeviceBackups.Feedback("请先为这个范围授权账本 WebDAV 同步。");
        if (operation.equals("ledgerState")) {
            return new JSONObject().put("works", shelf().getJSONArray("works")).put("rows", ledgerRows(scope, false));
        }

        JSONArray changes = args.getJSONArray("rows"), expected = args.getJSONArray("expected");
        if (!matchesRecords(ledgerRows(scope, true), expected, "key")) throw stale;
        java.util.Map<String, String> before = new java.util.HashMap<>();
        for (int i = 0; i < expected.length(); i++) {
            JSONObject item = expected.getJSONObject(i);
            before.put(item.getString("key"), item.getJSONObject("row").toString());
        }
        String warning = null;
        boolean changed = false;
        for (int i = 0; i < changes.length(); i++) {
            JSONObject item = changes.getJSONObject(i), row = item.getJSONObject("row");
            String key = item.getString("key"), rowScope = row.getString("scope");
            if (rowScope.equals("work")) {
                rowScope = row.getString("workId");
                workTitle(rowScope);
            } else if (!rowScope.equals("account") && !rowScope.equals("unknown")) throw stale;
            if (scope != null && !scope.equals(rowScope)) throw stale;
            if (row.toString().equals(before.get(key))) continue;
            if (!changed) warning = protectEdit();
            run("INSERT OR REPLACE INTO income_rows VALUES (?,?,?)", key, rowScope, row.toString());
            changed = true;
        }
        return new JSONObject().put("changed", changed).put("warning", warning);
    }

    private JSONObject publication(String operation, JSONObject args) throws Exception {
        requireCurrent(args);
        String workId = args.getString("workId");
        workTitle(workId);
        if (operation.equals("publicationState")) {
            JSONObject work = directory(workId, true);
            return new JSONObject().put("volumes", work.getJSONArray("volumes"))
                    .put("chapterFlow", work.optJSONArray("chapterFlow")).put("planning", work.optJSONObject("planning"))
                    .put("publication", work.optJSONArray("publication"));
        }
        JSONObject record = args.getJSONObject("record"), expected = args.optJSONObject("expected");
        String id = record.getString("id"), kind = record.getString("kind"), current = publicationRecord(workId, id);
        if (Objects.equals(current, record.toString())) return new JSONObject();
        DeviceBackups.Feedback stale = new DeviceBackups.Feedback("发稿记录或章节已变化，请重开后再操作。");
        if (!Objects.equals(current, expected == null ? null : expected.toString()) || expected != null &&
                (!kind.equals(expected.getString("kind")) || kind.equals("copy") || kind.equals("sent") &&
                        (!record.getString("chapterId").equals(expected.getString("chapterId")) || record.getLong("at") != expected.getLong("at"))))
            throw stale;
        switch (kind) {
            case "copy" -> {
                JSONArray sections = record.getJSONArray("sections");
                for (int i = 0; i < sections.length(); i++)
                    if (!publicationChapter(workId, sections.getJSONObject(i).getString("chapterId"))) throw stale;
            }
            case "destination" -> {
                if (!publicationChapter(workId, record.getString("startId"))) throw stale;
            }
            case "sent" -> {
                String destination = publicationRecord(workId, record.getString("destinationId"));
                if (!publicationChapter(workId, record.getString("chapterId")) || destination == null ||
                        !new JSONObject(destination).getString("kind").equals("destination")) throw stale;
                if (record.isNull("copyId")) break;
                String copy = publicationRecord(workId, record.getString("copyId"));
                if (copy == null) throw stale;
                JSONArray sections = new JSONObject(copy).optJSONArray("sections");
                if (sections == null) throw stale;
                boolean found = false;
                for (int i = 0; i < sections.length(); i++)
                    if (record.getString("chapterId").equals(sections.getJSONObject(i).getString("chapterId"))) found = true;
                if (!found) throw stale;
            }
            case "rhythm" -> { }
            default -> throw stale;
        }
        String warning = protectEdit();
        putPublication(workId, record);
        return new JSONObject().put("warning", warning);
    }

    private JSONObject divergences(String workId) throws Exception {
        JSONArray entries = new JSONArray();
        try (Cursor rows = query("SELECT id, title, saved_at FROM divergences WHERE work_id=? ORDER BY saved_at DESC", workId)) {
            while (rows.moveToNext()) entries.put(identity(rows.getString(0), rows.getString(1)).put("savedAt", rows.getLong(2)));
        }
        return new JSONObject().put("entries", entries);
    }

    private JSONObject divergence(String id) throws Exception {
        return new JSONObject().put("local", text("SELECT local FROM divergences WHERE id=?", id))
                .put("remote", text("SELECT remote FROM divergences WHERE id=?", id))
                .put("base", text("SELECT base FROM divergences WHERE id=?", id));
    }
}
