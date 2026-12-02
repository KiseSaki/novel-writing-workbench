package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceAutoReview {
    static final int SCHEMA_VERSION = 21;
    static final String[] SCHEMA = schema();
    private final SQLiteDatabase db;

    DeviceAutoReview(SQLiteDatabase db) { this.db = db; }

    private static String[] schema() {
        List<String> sql = new ArrayList<>(Arrays.asList(
            "CREATE TABLE auto_review_queue (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE, "
                + "token TEXT NOT NULL, queued_at INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0, checkpoint TEXT)",
            "CREATE TABLE auto_review_changes (work_id TEXT NOT NULL REFERENCES auto_review_queue(work_id) ON DELETE CASCADE, "
                + "kind TEXT NOT NULL, id TEXT NOT NULL, previous TEXT, reference TEXT, PRIMARY KEY (work_id, kind, id))",
            "CREATE TABLE auto_review_reports (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)"
        ));
        String chapterOwner = "(SELECT work_id FROM volumes WHERE id = r.volume_id)";
        add(sql, "chapters", "chapter", "body", "r.body", "NULL", chapterOwner, "NEW.body <> ''", "INSERT", "UPDATE");
        add(sql, "chapters", "order", "volume_id,ordinal", "r.volume_id || ':' || r.ordinal", "NULL", chapterOwner, null, "UPDATE");
        add(sql, "volumes", "order", "ordinal", "'volume:' || r.ordinal", "NULL", "r.work_id", null, "UPDATE");
        add(sql, "characters", "person", "name,aliases", "r.aliases", "r.name", "r.work_id", null, "INSERT", "UPDATE", "DELETE");
        add(sql, "world_entries", "entry", "kind,name,aliases", "r.aliases", "r.kind || char(31) || r.name", "r.work_id",
                "NEW.kind IN ('item', 'place', 'rule')", "INSERT", "UPDATE", "DELETE");
        add(sql, "world_sources", "source", "entry_id,chapter_id,evidence", "r.evidence", "r.entry_id", "r.work_id",
                "NEW.entry_id IS NOT NULL", "INSERT", "UPDATE", "DELETE");
        add(sql, "continuity_facts", "continuity", "record", "r.record", "NULL", "r.work_id", null, "INSERT", "UPDATE", "DELETE");
        add(sql, "secret_records", "secret", "record", "r.record", "NULL", "r.work_id", null, "INSERT", "UPDATE", "DELETE");
        add(sql, "plot_records", "event", "record", "r.record", "NULL", "r.work_id", null, "INSERT", "UPDATE", "DELETE");
        return sql.toArray(new String[0]);
    }

    private static void add(List<String> sql, String table, String kind, String columns, String value, String reference,
            String work, String qualifier, String... events) {
        final String time = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
        for (String event : events) {
            String row = event.equals("DELETE") ? "OLD" : "NEW";
            String owner = work.replace("r.", row + ".");
            boolean insert = event.equals("INSERT"), update = event.equals("UPDATE");
            List<String> differences = new ArrayList<>();
            for (String column : columns.split(",")) differences.add("OLD." + column + " IS NOT NEW." + column);
            String when = update ? " AND (" + String.join(" OR ", differences) + ")"
                    : insert && qualifier != null ? " AND (" + qualifier + ")" : "";
            String previous = insert ? "NULL" : value.replace("r.", "OLD.");
            String ref = insert ? "NULL" : reference.replace("r.", "OLD.");
            sql.add("CREATE TRIGGER auto_review_" + kind + "_" + table + "_" + event.toLowerCase(java.util.Locale.ROOT)
                + " AFTER " + event + (update ? " OF " + columns : "") + " ON " + table
                + " WHEN " + owner + " IN (SELECT id FROM works)" + when + " BEGIN "
                + "INSERT INTO auto_review_queue (work_id, token, queued_at) SELECT " + owner + ", lower(hex(randomblob(16))), " + time
                + " WHERE NOT EXISTS (SELECT 1 FROM auto_review_queue WHERE work_id = " + owner + "); "
                + "UPDATE auto_review_queue SET token = lower(hex(randomblob(16))), cursor = 0, checkpoint = NULL, queued_at = "
                + time + " WHERE work_id = " + owner + "; "
                + "INSERT INTO auto_review_changes SELECT " + owner + ", '" + kind + "', " + row + ".id, " + previous + ", " + ref
                + " WHERE NOT EXISTS (SELECT 1 FROM auto_review_changes WHERE work_id = " + owner
                + " AND kind = '" + kind + "' AND id = " + row + ".id); END");
        }
    }

    private String text(String sql, String... args) {
        try { return DatabaseUtils.stringForQuery(db, sql, args); }
        catch (SQLiteDoneException missing) { return null; }
    }

    private static JSONArray array(String value) throws Exception {
        return value == null ? new JSONArray() : new JSONArray(value);
    }

    JSONObject status(String work) throws Exception {
        String filter = work == null ? "WHERE paused = 0 ORDER BY queued_at, work_id LIMIT 1" : "WHERE work_id = ?";
        try (Cursor row = db.rawQuery("SELECT work_id, token, paused FROM auto_review_queue " + filter,
                work == null ? null : new String[]{work})) {
            if (!row.moveToFirst()) return null;
            String id = row.getString(0);
            String checkpoint = text("SELECT checkpoint FROM auto_review_queue WHERE work_id = ?", id);
            return new JSONObject().put("workId", id).put("token", row.getString(1)).put("paused", row.getInt(2) != 0)
                    .put("checkpoint", checkpoint == null ? JSONObject.NULL : new JSONObject(checkpoint));
        }
    }

    JSONObject capture(String work, String token, DeviceLibrary library) throws Exception {
        String queued = text("SELECT CAST(queued_at AS TEXT) FROM auto_review_queue WHERE work_id = ? AND token = ? AND paused = 0", work, token);
        if (queued == null) return null;
        JSONArray changes = new JSONArray();
        // 单章正文可以超过 CursorWindow，旧正文逐列取回。
        try (Cursor rows = db.rawQuery("SELECT kind, id, reference FROM auto_review_changes WHERE work_id = ? ORDER BY kind, id", new String[]{work})) {
            while (rows.moveToNext()) {
                String kind = rows.getString(0), id = rows.getString(1);
                String previous = text("SELECT previous FROM auto_review_changes WHERE work_id = ? AND kind = ? AND id = ?", work, kind, id);
                changes.put(new JSONObject().put("kind", kind).put("id", id)
                        .put("previous", previous == null ? JSONObject.NULL : previous)
                        .put("reference", rows.isNull(2) ? JSONObject.NULL : rows.getString(2)));
            }
        }
        return new JSONObject().put("at", Long.parseLong(queued)).put("changes", changes).put("work", library.reviewState(work));
    }

    void pause(String work, boolean paused) {
        db.execSQL("UPDATE auto_review_queue SET paused = ? WHERE work_id = ?", new Object[]{paused ? 1 : 0, work});
    }

    boolean advance(JSONObject input) throws Exception {
        String work = input.getString("workId");
        if (text("SELECT token FROM auto_review_queue WHERE work_id = ? AND token = ? AND paused = 0 AND cursor = ?", work,
                input.getString("token"), Integer.toString(input.getInt("cursor"))) == null) return false;
        JSONObject checkpoint = input.getJSONObject("checkpoint");
        JSONObject report = input.optJSONObject("report");
        if (report != null || checkpoint.getJSONArray("impacts").length() == 0) {
            if (report != null) finish(work, report);
            clear(work);
        } else {
            db.execSQL("UPDATE auto_review_queue SET cursor = ?, checkpoint = ? WHERE work_id = ?",
                    new Object[]{checkpoint.getJSONArray("done").length(), checkpoint.toString(), work});
        }
        return true;
    }

    private void finish(String work, JSONObject report) throws Exception {
        JSONArray current = reports(work), next = new JSONArray().put(report);
        Set<String> replaced = new HashSet<>();
        JSONArray targets = report.getJSONArray("targets");
        for (int i = 0; i < targets.length(); i++) replaced.add(targets.getJSONObject(i).getString("chapterId"));
        long at = report.getLong("at");
        for (int i = 0; i < current.length(); i++) {
            JSONObject batch = current.getJSONObject(i);
            at = Math.max(at, batch.getLong("at") + 1);
            JSONArray kept = new JSONArray(), rows = batch.getJSONArray("targets");
            for (int j = 0; j < rows.length(); j++) {
                JSONObject target = rows.getJSONObject(j);
                if (!replaced.contains(target.getString("chapterId"))) kept.put(target);
            }
            if (kept.length() > 0) next.put(batch.put("targets", kept));
        }
        report.put("at", at);
        put(work, next);
    }

    void clear(String work) {
        db.execSQL("DELETE FROM auto_review_queue WHERE work_id = ?", new Object[]{work});
    }

    boolean hasQueue(String work) {
        return text("SELECT token FROM auto_review_queue WHERE work_id = ?", work) != null;
    }

    JSONArray reports(String work) throws Exception {
        return array(text("SELECT record FROM auto_review_reports WHERE work_id = ?", work));
    }

    void put(String work, JSONArray reports) {
        db.execSQL("INSERT OR REPLACE INTO auto_review_reports VALUES (?, ?)", new Object[]{work, reports.toString()});
    }
}
