package cn.workbench.novelwriting;

import android.content.Context;
import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteStatement;
import android.text.TextUtils;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceBackups {
    static final long SIZE_LIMIT = 512L * 1024 * 1024;
    private static final String DAILY_WARNING = "今日自动备份未成功。正文仍可保存，可在书库设置手动备份。";
    private static final String INVALID = "无法校验备份。文件可能已损坏或不完整。";
    private static final String TIMESTAMP = "backup_at";
    private static final String DAILY_NAME = "\\d{4}-\\d{2}-\\d{2}\\.sqlite";
    private static final String PROTECTION_NAME = "恢复前-\\d{13}-[0-9a-f-]{36}\\.sqlite";
    private static final int LEGACY_TABLES = 8;
    private static final int OUTLINED_TABLES = 11;
    private static final int CHARACTER_TABLES = 13;
    private static final int WORLD_TABLES = 16;
    private static final int SUMMARY_TABLES = 17;
    private static final int HISTORY_TABLES = 18;
    private static final int PLANNING_TABLES = 25;
    private static final int WRITING_TABLES = 27;
    private static final int CONTINUITY_TABLES = 29;
    private static final int SECRET_TABLES = 30;
    private static final int REVIEW_TABLES = 31;
    private static final int STYLE_TABLES = 32;
    private static final int AUTO_REVIEW_TABLES = 35;
    private static final int SERIES_TABLES = 38;
    // 保留各版本的表顺序。大文本逐列读取，避免单章或同步副本塞满 CursorWindow。
    private record BackupTable(String name, String... largeFields) {}

    private static final BackupTable[] TABLES = {
        new BackupTable("works"),
        new BackupTable("volumes"),
        new BackupTable("chapters", "body"),
        new BackupTable("positions"),
        new BackupTable("state"),
        new BackupTable("drafts", "body"),
        new BackupTable("bindings", "base", "pending"),
        new BackupTable("divergences", "local", "remote", "base"),
        new BackupTable("work_outlines", "body", "draft_body"),
        new BackupTable("volume_outlines", "body", "draft_body"),
        new BackupTable("chapter_outlines", "body", "draft_body"),
        new BackupTable("characters", "notes", "aliases", "details"),
        new BackupTable("character_occurrences", "evidence"),
        new BackupTable("world_entries", "description", "aliases"),
        new BackupTable("world_references"),
        new BackupTable("world_sources", "evidence"),
        new BackupTable("chapter_summaries", "text", "evidence"),
        new BackupTable("chapter_versions", "body"),
        new BackupTable("work_plans", "pitch", "genre", "theme", "synopsis", "selling_points"),
        new BackupTable("ideas", "body"),
        new BackupTable("idea_departures"),
        new BackupTable("scenes", "place", "viewpoint", "goal", "conflict", "outcome"),
        new BackupTable("scene_characters"),
        new BackupTable("scene_sources", "evidence"),
        new BackupTable("chapter_progress"),
        new BackupTable("writing_goals"),
        new BackupTable("writing_records"),
        new BackupTable("plot_records", "record"),
        new BackupTable("continuity_facts", "record"),
        new BackupTable("secret_records", "record"),
        new BackupTable("review_decisions", "record"),
        new BackupTable("style_profiles", "record"),
        new BackupTable("story_sandboxes", "record"),
        new BackupTable("ai_workflows", "record"),
        new BackupTable("auto_review_reports", "record"),
        new BackupTable("series_catalog", "record"),
        new BackupTable("shared_world_versions", "record"),
        new BackupTable("work_series", "pins"),
        new BackupTable("handoff_notes", "record"),
        new BackupTable("webdav_work_preferences"),
        new BackupTable("writing_desk", "record"),
        new BackupTable("draft_notebook", "record"),
        new BackupTable("chapter_flow", "record"),
        new BackupTable("publication_records", "record"),
        new BackupTable("testimony_records", "record"),
        new BackupTable("blind_reading_rounds", "record"),
        new BackupTable("revision_explanations", "record"),
        new BackupTable("story_routes", "record"),
        new BackupTable("reader_feedback", "record"),
        new BackupTable("income_rows", "record"),
        new BackupTable("income_consent"),
    };
    private final File daily;
    private final File protection;
    private Selection selection;
    private String warning;

    record Selection(File file, String token, boolean temporary) {}

    static final class Feedback extends Exception {
        Feedback(String message) { super(message); }
    }

    DeviceBackups(Context context) {
        File directory = new File(context.getFilesDir(), "library-backups");
        daily = new File(directory, "daily");
        protection = new File(directory, "before-restore");
    }

    private static SQLiteDatabase readOnly(File file) {
        // 保留损坏的备份以便排查。只读校验不让 SQLite 自动移除它。
        return SQLiteDatabase.openDatabase(file.getPath(), null,
                SQLiteDatabase.OPEN_READONLY | SQLiteDatabase.NO_LOCALIZED_COLLATORS, db -> {});
    }

    private static long scalar(SQLiteDatabase db, String sql, String... args) {
        return DatabaseUtils.longForQuery(db, sql, args);
    }

    private static boolean hasRows(SQLiteDatabase db, String sql) {
        try (Cursor rows = db.rawQuery(sql, null)) { return rows.moveToFirst(); }
    }

    private static void copyTable(SQLiteDatabase from, SQLiteDatabase to, BackupTable entry, boolean restore) {
        String table = entry.name();
        Set<String> large = new HashSet<>(Arrays.asList(entry.largeFields()));
        // 先读列名，再按 rowid 复制。作品 rowid 的相对顺序也是书架显示顺序。
        String[] columns;
        try (Cursor metadata = from.rawQuery("SELECT * FROM " + table + " LIMIT 0", null)) {
            columns = metadata.getColumnNames();
        }
        String[] projected = columns.clone();
        String[] placeholders = new String[columns.length];
        Arrays.fill(placeholders, "?");
        for (int c = 0; c < columns.length; c++) {
            if (large.contains(columns[c])) projected[c] = "NULL";
        }
        String filter = "";
        if (table.equals("state")) {
            filter = " WHERE key <> '" + DeviceLibrary.GENERATION_KEY + "'";
            if (restore) filter += " AND key <> '" + TIMESTAMP + "'";
        }
        String select = "SELECT rowid," + TextUtils.join(",", projected) + " FROM " + table + filter + " ORDER BY rowid";
        String insert = "INSERT INTO " + table + " VALUES (" + TextUtils.join(",", placeholders) + ")";
        try (Cursor rows = from.rawQuery(select, null); SQLiteStatement write = to.compileStatement(insert)) {
            while (rows.moveToNext()) {
                for (int c = 0; c < columns.length; c++) {
                    int cell = c + 1;
                    if (large.contains(columns[c])) {
                        String value = DatabaseUtils.stringForQuery(from,
                                "SELECT " + columns[c] + " FROM " + table + " WHERE rowid=?",
                                new String[]{Long.toString(rows.getLong(0))});
                        if (value == null) write.bindNull(cell);
                        else write.bindString(cell, value);
                    } else {
                        switch (rows.getType(cell)) {
                            case Cursor.FIELD_TYPE_NULL -> write.bindNull(cell);
                            case Cursor.FIELD_TYPE_INTEGER -> write.bindLong(cell, rows.getLong(cell));
                            case Cursor.FIELD_TYPE_FLOAT -> write.bindDouble(cell, rows.getDouble(cell));
                            case Cursor.FIELD_TYPE_STRING -> write.bindString(cell, rows.getString(cell));
                            default -> throw new IllegalStateException();
                        }
                    }
                }
                write.executeInsert();
            }
        }
    }

    void create(SQLiteDatabase active, File file) throws Exception {
        // 本地分析批次不入备份，旧版本 7 仍生成原有的版本 6 书库副本。
        int version = active.getVersion() == DeviceLibrary.ANALYSIS_VERSION ? DeviceLibrary.TRUSTED_CHARACTER_VERSION : active.getVersion();
        try (SQLiteDatabase output = SQLiteDatabase.openDatabase(file.getPath(), null,
                SQLiteDatabase.CREATE_IF_NECESSARY | SQLiteDatabase.NO_LOCALIZED_COLLATORS)) {
            output.setForeignKeyConstraintsEnabled(true);
            output.beginTransaction();
            try {
                DeviceLibrary.createSchema(output, version);
                output.setVersion(version);
                for (int i = 0; i < tableCount(version); i++) copyTable(active, output, TABLES[i], false);
                if (version >= DeviceAutoReview.SCHEMA_VERSION) output.execSQL("DELETE FROM auto_review_queue");
                output.execSQL("INSERT OR REPLACE INTO state VALUES (?, ?)", new Object[]{TIMESTAMP, Long.toString(System.currentTimeMillis())});
                output.setTransactionSuccessful();
            } finally {
                output.endTransaction();
            }
        }
        try (SQLiteDatabase verified = readOnly(file)) { inspect(file, verified, file.getName()); }
    }

    private static int tableCount(int version) {
        if (version == 1) return LEGACY_TABLES;
        if (version == 2) return OUTLINED_TABLES;
        if (version < DeviceWorld.SCHEMA_VERSION) return CHARACTER_TABLES;
        if (version < DeviceSummaries.SCHEMA_VERSION) return WORLD_TABLES;
        if (version < DeviceChapterHistory.SCHEMA_VERSION) return SUMMARY_TABLES;
        if (version < DevicePlanning.SCHEMA_VERSION) return HISTORY_TABLES;
        if (version < DeviceWriting.SCHEMA_VERSION) return PLANNING_TABLES;
        if (version < DevicePlot.SCHEMA_VERSION) return WRITING_TABLES;
        if (version < DeviceContinuity.SCHEMA_VERSION) return WRITING_TABLES + 1;
        if (version < DeviceSecrets.SCHEMA_VERSION) return CONTINUITY_TABLES;
        if (version < DeviceReviewDecisions.SCHEMA_VERSION) return SECRET_TABLES;
        if (version < DeviceStyleProfiles.SCHEMA_VERSION) return REVIEW_TABLES;
        if (version < DeviceStorySandbox.SCHEMA_VERSION) return STYLE_TABLES;
        if (version < DeviceWorkflows.SCHEMA_VERSION) return STYLE_TABLES + 1;
        if (version < DeviceAutoReview.SCHEMA_VERSION) return AUTO_REVIEW_TABLES - 1;
        if (version < DeviceSeries.SCHEMA_VERSION) return AUTO_REVIEW_TABLES;
        if (version < DeviceLibrary.HANDOFF_SCHEMA_VERSION) return SERIES_TABLES;
        if (version < DeviceLibrary.DESK_SCHEMA_VERSION) return SERIES_TABLES + 2;
        if (version < DeviceLibrary.DRAFT_SCHEMA_VERSION) return SERIES_TABLES + 3;
        if (version < DeviceLibrary.FLOW_SCHEMA_VERSION) return SERIES_TABLES + 4;
        if (version < DeviceLibrary.PUBLICATION_SCHEMA_VERSION) return SERIES_TABLES + 5;
        if (version < DeviceTestimonies.SCHEMA_VERSION) return SERIES_TABLES + 6;
        if (version < DeviceBlindReading.SCHEMA_VERSION) return SERIES_TABLES + 7;
        if (version < DeviceLibrary.IMPACT_SCHEMA_VERSION) return SERIES_TABLES + 8;
        if (version < DeviceLibrary.STORY_ROUTE_SCHEMA_VERSION) return SERIES_TABLES + 9;
        if (version < DeviceLibrary.RECORDS_SCHEMA_VERSION) return SERIES_TABLES + 10;
        return TABLES.length;
    }

    private JSONObject inspect(File file, SQLiteDatabase db, String name) throws Exception {
        if (file.length() > SIZE_LIMIT) throw new Feedback("备份文件超过 512 MB，无法在本机处理。");
        try (RandomAccessFile header = new RandomAccessFile(file, "r")) {
            header.seek(18);
            if (header.readUnsignedByte() != 1 || header.readUnsignedByte() != 1) throw new Feedback(INVALID);
        }
        if (scalar(db, "PRAGMA application_id") != DeviceLibrary.APPLICATION_ID)
            throw new Feedback("此文件不是网文创作工作台的 Android 书库备份。");
        int version = db.getVersion();
        if (version > DeviceLibrary.BACKUP_VERSION) throw new Feedback("备份版本较新，请更新工作台后再恢复。");
        if (version < 1) throw new Feedback("此备份版本无法在当前工作台中恢复。");
        Set<String> schema = new HashSet<>(Arrays.asList(DeviceLibrary.SCHEMA));
        if (version >= 2) schema.addAll(Arrays.asList(DeviceLibrary.OUTLINE_SCHEMA));
        if (version >= 3) schema.addAll(Arrays.asList(DeviceLibrary.CHARACTER_SCHEMA));
        if (version >= DeviceWorld.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceWorld.SCHEMA));
        if (version >= DeviceSummaries.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceSummaries.SCHEMA));
        if (version >= DeviceChapterHistory.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceChapterHistory.SCHEMA));
        if (version >= DevicePlanning.SCHEMA_VERSION) schema.addAll(Arrays.asList(DevicePlanning.SCHEMA));
        if (version >= DeviceWriting.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceWriting.SCHEMA));
        if (version >= DevicePlot.SCHEMA_VERSION) schema.addAll(Arrays.asList(DevicePlot.SCHEMA));
        if (version >= DeviceContinuity.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceContinuity.SCHEMA));
        if (version >= DeviceSecrets.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceSecrets.SCHEMA));
        if (version >= DeviceReviewDecisions.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceReviewDecisions.SCHEMA));
        if (version >= DeviceStyleProfiles.SCHEMA_VERSION) schema.add(DeviceStyleProfiles.SCHEMA);
        if (version >= DeviceStorySandbox.SCHEMA_VERSION) schema.add(DeviceStorySandbox.SCHEMA);
        if (version >= DeviceWorkflows.SCHEMA_VERSION) schema.add(DeviceWorkflows.SCHEMA);
        if (version >= DeviceAutoReview.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceAutoReview.SCHEMA));
        if (version >= DeviceSeries.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceSeries.SCHEMA));
        if (version >= DeviceLibrary.HANDOFF_SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceLibrary.HANDOFF_SCHEMA));
        if (version >= DeviceLibrary.DESK_SCHEMA_VERSION) schema.add(DeviceLibrary.DESK_SCHEMA);
        if (version >= DeviceLibrary.DRAFT_SCHEMA_VERSION) schema.add(DeviceLibrary.DRAFT_SCHEMA);
        if (version >= DeviceLibrary.FLOW_SCHEMA_VERSION) {
            schema.add(DeviceLibrary.FLOW_SCHEMA);
            schema.add(DeviceLibrary.ACTIVE_CHAPTER_VIEW);
        }
        if (version >= DeviceLibrary.PUBLICATION_SCHEMA_VERSION) schema.add(DeviceLibrary.PUBLICATION_SCHEMA);
        if (version >= DeviceTestimonies.SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceTestimonies.SCHEMA));
        if (version >= DeviceBlindReading.SCHEMA_VERSION) schema.add(DeviceBlindReading.SCHEMA);
        if (version >= DeviceLibrary.IMPACT_SCHEMA_VERSION) schema.add(DeviceLibrary.IMPACT_SCHEMA);
        if (version >= DeviceLibrary.STORY_ROUTE_SCHEMA_VERSION) schema.add(DeviceLibrary.STORY_ROUTE_SCHEMA);
        if (version >= DeviceLibrary.RECORDS_SCHEMA_VERSION) schema.addAll(Arrays.asList(DeviceLibrary.RECORDS_SCHEMA));
        try (Cursor rows = db.rawQuery("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name <> 'android_metadata'", null)) {
            while (rows.moveToNext()) if (!schema.remove(rows.getString(0))) throw new Feedback(INVALID);
        }
        if (!schema.isEmpty()) throw new Feedback(INVALID);
        try (Cursor check = db.rawQuery("PRAGMA integrity_check(1)", null)) {
            if (!check.moveToFirst() || !"ok".equals(check.getString(0))) throw new Feedback(INVALID);
        }
        if (hasRows(db, "PRAGMA foreign_key_check")
                || hasRows(db, "SELECT 1 FROM chapters GROUP BY volume_id, ordinal HAVING count(*) > 1 LIMIT 1")
                || hasRows(db, "SELECT 1 FROM volumes GROUP BY work_id, ordinal HAVING count(*) > 1 LIMIT 1"))
            throw new Feedback(INVALID);
        String stamp = DatabaseUtils.stringForQuery(db, "SELECT value FROM state WHERE key=?", new String[]{TIMESTAMP});
        long savedAt = Long.parseLong(stamp);
        if (savedAt <= 0 || savedAt > 8_640_000_000_000_000L) throw new Feedback(INVALID);
        long outlineDrafts = version == 1 ? 0 : scalar(db, "SELECT (SELECT count(*) FROM work_outlines WHERE draft_body IS NOT NULL)"
                + "+ (SELECT count(*) FROM volume_outlines WHERE draft_body IS NOT NULL)"
                + "+ (SELECT count(*) FROM chapter_outlines WHERE draft_body IS NOT NULL)");
        return new JSONObject().put("name", name).put("savedAt", savedAt)
                .put("works", scalar(db, "SELECT count(*) FROM works"))
                .put("chapters", scalar(db, version >= DeviceLibrary.FLOW_SCHEMA_VERSION ?
                        "SELECT count(*) FROM active_chapters" : "SELECT count(*) FROM chapters"))
                .put("drafts", scalar(db, "SELECT count(*) FROM drafts") + outlineDrafts);
    }

    private void publish(SQLiteDatabase db, File directory, String name) throws Exception {
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException();
        File staging = File.createTempFile(".writing-", ".sqlite", directory);
        try {
            create(db, staging);
            if (!staging.renameTo(new File(directory, name))) throw new IOException();
        } finally {
            SQLiteDatabase.deleteDatabase(staging);
        }
    }

    private static File[] orderedFiles(File directory, String pattern) {
        File[] files = directory.listFiles(file -> file.isFile() && file.getName().matches(pattern));
        if (files == null) return new File[0];
        Arrays.sort(files, (left, right) -> right.getName().compareTo(left.getName()));
        return files;
    }

    void beforeUpgrade(SQLiteDatabase db) throws Exception {
        // 和恢复前副本一样保留可在设置中预览的独立文件，迁移失败时事务保持旧库。
        publish(db, protection, protectionName());
    }

    private static String protectionName() {
        return "恢复前-" + System.currentTimeMillis() + "-" + UUID.randomUUID() + ".sqlite";
    }

    private void rotate() throws IOException {
        File[] files = orderedFiles(daily, DAILY_NAME);
        for (int i = 7; i < files.length; i++) {
            if (!files[i].delete()) throw new IOException();
        }
    }

    String beforeEdit(SQLiteDatabase db) {
        String date = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
        String name = date + ".sqlite";
        try {
            if (!new File(daily, name).isFile()) publish(db, daily, name);
            rotate();
            warning = null;
        } catch (Exception failure) { warning = DAILY_WARNING; }
        return warning;
    }

    private static JSONArray names(File directory, String pattern) {
        JSONArray list = new JSONArray();
        for (File file : orderedFiles(directory, pattern)) list.put(file.getName());
        return list;
    }

    JSONObject status() throws Exception {
        return new JSONObject().put("warning", warning).put("daily", names(daily, DAILY_NAME))
                .put("protection", names(protection, PROTECTION_NAME));
    }

    String warning() { return warning; }

    void cancel() {
        if (selection != null && selection.temporary()) SQLiteDatabase.deleteDatabase(selection.file());
        selection = null;
    }

    JSONObject preview(File staged, String name) throws Exception { return preview(staged, name, true); }

    JSONObject previewSaved(String name) throws Exception {
        File directory = name.matches(DAILY_NAME) ? daily : name.matches(PROTECTION_NAME) ? protection : null;
        if (directory == null) throw new Feedback(INVALID);
        return preview(new File(directory, name), name, false);
    }

    private JSONObject preview(File staged, String name, boolean temporary) throws Exception {
        cancel();
        try (SQLiteDatabase db = readOnly(staged)) {
            JSONObject value = inspect(staged, db, name);
            String token = UUID.randomUUID().toString();
            selection = new Selection(staged, token, temporary);
            return value.put("token", token);
        } catch (Feedback problem) {
            throw problem;
        } catch (Exception failure) {
            throw new Feedback(INVALID);
        } finally {
            if (temporary && selection == null) SQLiteDatabase.deleteDatabase(staged);
        }
    }

    JSONObject restore(SQLiteDatabase active, String token) throws Exception {
        if (selection == null || !selection.token().equals(token)) throw new Feedback("请重新选择备份并核对预览。");
        try (SQLiteDatabase incoming = readOnly(selection.file())) {
            inspect(selection.file(), incoming, selection.file().getName());
            String name = protectionName();
            try { publish(active, protection, name); }
            catch (Exception failure) { throw new Feedback("无法建立可读取的恢复前副本，书库未替换。"); }
            try {
                // 现用过和备份曾用过的连接都留下待核对标记，丢弃旧 ETag、共同稿和在途回执。
                active.execSQL("CREATE TEMP TABLE restore_bindings AS SELECT destination, work_id FROM bindings");
                active.execSQL("DELETE FROM bindings");
                for (int i = TABLES.length - 1; i >= 0; i--) {
                    String table = TABLES[i].name();
                    if (!table.equals("bindings")) active.execSQL("DELETE FROM " + table);
                }
                for (int i = 0; i < tableCount(incoming.getVersion()); i++) copyTable(incoming, active, TABLES[i], true);
                if (incoming.getVersion() >= 3 && incoming.getVersion() < DeviceLibrary.TRUSTED_CHARACTER_VERSION) {
                    new DeviceCharacters(active).revalidatePreviousLocations();
                }
                active.execSQL("DELETE FROM auto_review_queue");
                active.execSQL("UPDATE bindings SET base=NULL, etag=NULL, synced_at=NULL, pending=NULL");
                active.execSQL("UPDATE webdav_work_preferences SET automatic=0");
                // 恢复账本资料之后，由作者在当前连接重新授权。
                active.execSQL("DELETE FROM income_consent");
                active.execSQL("INSERT OR IGNORE INTO bindings (destination, work_id) SELECT r.destination, r.work_id FROM restore_bindings r JOIN works w ON w.id=r.work_id");
                active.execSQL("DROP TABLE restore_bindings");
                if (hasRows(active, "PRAGMA foreign_key_check")) throw new IllegalStateException();
            } catch (Exception failure) {
                throw new Feedback("恢复写入失败，原书库仍在。恢复前副本可在书库设置中查看。");
            }
            return new JSONObject().put("protection", name);
        }
    }
}
