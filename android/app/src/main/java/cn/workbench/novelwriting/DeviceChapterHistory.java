package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceChapterHistory {
    static final int SCHEMA_VERSION = 10;
    static final String[] SCHEMA = {
        "CREATE TABLE chapter_versions (id TEXT PRIMARY KEY NOT NULL, chapter_id TEXT NOT NULL REFERENCES chapters(id), "
                + "revision INTEGER NOT NULL CHECK (revision >= 0), body TEXT NOT NULL, created_at INTEGER NOT NULL, "
                + "kind TEXT NOT NULL CHECK (kind IN ('import', 'manual', 'before-rollback', 'rollback')), "
                + "local_revision INTEGER CHECK (local_revision = revision), UNIQUE (chapter_id, local_revision))"
    };
    private static final String METADATA = "h.id, h.revision, h.created_at, h.kind";
    private final SQLiteDatabase db;

    DeviceChapterHistory(SQLiteDatabase db) { this.db = db; }

    private static JSONObject info(Cursor row) throws Exception {
        return new JSONObject().put("id", row.getString(0)).put("revision", row.getLong(1))
                .put("createdAt", row.getLong(2)).put("kind", row.getString(3));
    }

    JSONArray list(String chapterId) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT " + METADATA + " FROM chapter_versions h WHERE h.chapter_id=? "
                + "ORDER BY h.created_at DESC, h.revision DESC, h.id", new String[]{chapterId})) {
            while (rows.moveToNext()) result.put(info(rows));
        }
        return result;
    }

    String body(String chapterId, String id) throws Exception {
        // 正文单列读取，避免长章触及游标窗口大小限制。
        try {
            return DatabaseUtils.stringForQuery(db, "SELECT body FROM chapter_versions WHERE chapter_id=? AND id=?",
                    new String[]{chapterId, id});
        } catch (SQLiteDoneException missing) {
            throw new DeviceBackups.Feedback("所选版本不属于当前章节。");
        }
    }

    JSONObject keep(String chapterId, long revision, String body, String kind, long timestamp) throws Exception {
        try (Cursor found = db.rawQuery("SELECT " + METADATA + " FROM chapter_versions h WHERE h.chapter_id=? AND h.local_revision=?",
                new String[]{chapterId, Long.toString(revision)})) {
            if (found.moveToFirst()) return info(found);
        }
        return add(chapterId, revision, body, kind, timestamp);
    }

    JSONObject add(String chapterId, long revision, String body, String kind, long timestamp) throws Exception {
        String id = UUID.randomUUID().toString();
        insert(id, chapterId, revision, body, timestamp, kind, revision);
        return new JSONObject().put("id", id).put("revision", revision).put("createdAt", timestamp).put("kind", kind);
    }

    boolean contains(String chapterId, String id) {
        return DatabaseUtils.longForQuery(db, "SELECT EXISTS(SELECT 1 FROM chapter_versions WHERE chapter_id=? AND id=?)",
                new String[]{chapterId, id}) != 0;
    }

    void addReviewReceipt(String chapterId, long revision, String body, String id) {
        insert(id, chapterId, revision, body, System.currentTimeMillis(), "manual", revision);
    }

    private void insert(String id, String chapterId, long revision, String body, long createdAt, String kind, Long localRevision) {
        db.execSQL("INSERT INTO chapter_versions (id, chapter_id, revision, body, created_at, kind, local_revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
                new Object[]{id, chapterId, revision, body, createdAt, kind, localRevision});
    }

    JSONArray snapshot(String workId) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT " + METADATA + ", h.chapter_id FROM chapter_versions h "
                + "JOIN chapters c ON c.id=h.chapter_id JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? ORDER BY h.id",
                new String[]{workId})) {
            while (rows.moveToNext()) {
                String id = rows.getString(0), chapterId = rows.getString(4);
                result.put(new JSONObject().put("id", id).put("chapterId", chapterId).put("revision", rows.getLong(1))
                        .put("body", body(chapterId, id)).put("createdAt", rows.getLong(2)).put("kind", rows.getString(3)));
            }
        }
        return result;
    }

    void apply(String workId, JSONArray history) throws Exception {
        for (int index = 0; index < history.length(); index++) {
            JSONObject item = history.getJSONObject(index);
            String id = item.getString("id"), chapterId = item.getString("chapterId");
            String content = item.getString("body"), kind = item.getString("kind");
            long revision = item.getLong("revision"), createdAt = item.getLong("createdAt");
            if (DatabaseUtils.longForQuery(db, "SELECT EXISTS(SELECT 1 FROM chapters c JOIN volumes v ON v.id=c.volume_id "
                    + "WHERE c.id=? AND v.work_id=?)", new String[]{chapterId, workId}) == 0) {
                throw new DeviceBackups.Feedback("历史版本不属于所选作品。");
            }
            try (Cursor known = db.rawQuery("SELECT " + METADATA + ", h.chapter_id FROM chapter_versions h WHERE h.id=?",
                    new String[]{id})) {
                if (!known.moveToFirst()) {
                    // 同步版本保留来源修订号。本机修订号由本机保存队列独立管理。
                    insert(id, chapterId, revision, content, createdAt, kind, null);
                } else if (!chapterId.equals(known.getString(4)) || revision != known.getLong(1) || createdAt != known.getLong(2)
                        || !kind.equals(known.getString(3)) || !content.equals(body(chapterId, id))) {
                    throw new DeviceBackups.Feedback("历史版本 ID 已对应其他正文或章节。本机稿保持原样。");
                }
            }
        }
    }
}
