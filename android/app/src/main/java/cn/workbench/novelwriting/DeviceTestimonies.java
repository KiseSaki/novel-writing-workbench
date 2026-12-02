package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceTestimonies {
    static final int SCHEMA_VERSION = 29;
    static final String[] SCHEMA = {
        "CREATE TABLE testimony_records (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)",
        "CREATE INDEX testimony_records_by_work ON testimony_records (work_id, id)"
    };
    private final SQLiteDatabase db;

    DeviceTestimonies(SQLiteDatabase db) { this.db = db; }

    private static DeviceBackups.Feedback invalid() {
        return new DeviceBackups.Feedback("证词记录有误，或关联内容不属于当前作品。");
    }

    JSONArray records(String work) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT record FROM testimony_records WHERE work_id=? ORDER BY id", new String[]{work})) {
            while (rows.moveToNext()) result.put(new JSONObject(rows.getString(0)));
        }
        return result;
    }

    JSONObject state(DeviceLibrary library, String work) throws Exception {
        JSONArray rows = records(work), active = new JSONArray();
        try (Cursor chapters = db.rawQuery("SELECT c.id FROM active_chapters c JOIN volumes v ON v.id=c.volume_id "
                + "WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal", new String[]{work})) {
            while (chapters.moveToNext()) active.put(chapters.getString(0));
        }
        return new DeviceSecrets(db).catalog(work).put("records", rows).put("activeChapterIds", active)
                .put("sources", DeviceSecrets.sources(library, work, rows));
    }

    void save(DeviceLibrary library, String work, JSONObject record, JSONObject selection) throws Exception {
        String recordId = record.getString("id"), kind = record.getString("kind");
        JSONArray current = records(work), updated = new JSONArray();
        JSONObject evidence = null;
        for (int i = 0; i < current.length(); i++) {
            JSONObject earlier = current.getJSONObject(i);
            if (!recordId.equals(earlier.getString("id"))) updated.put(earlier);
            else {
                if (!kind.equals(earlier.getString("kind")) || !record.optString("eventId").equals(earlier.optString("eventId"))) throw invalid();
                evidence = earlier.optJSONObject("evidence");
            }
        }
        if (!"event".equals(kind)) {
            if (selection != null) {
                String chapterId = selection.getString("chapterId");
                var chapter = library.analysisChapter(work, chapterId);
                var body = new DeviceCharacters.Chapter(chapter.body(), chapter.revision(), DeviceCharacters.hash(chapter.body()));
                var at = DeviceCharacters.select(body, selection);
                if (DeviceAnalysisProvider.trimText(body.body().substring(at.start(), at.end())).isEmpty()) throw invalid();
                evidence = DeviceCharacters.capture(chapterId, body.body(), at, body.digest());
            }
            if (evidence == null) throw new DeviceBackups.Feedback("请先在正文中选中记录的原句。");
            record.put("evidence", evidence);
        } else if (selection != null) throw invalid();
        validate(work, updated.put(record));
        put(work, record);
    }

    private static HashSet<String> ids(JSONArray items) throws Exception {
        var result = new HashSet<String>();
        for (int i = 0; i < items.length(); i++) result.add(items.getJSONObject(i).getString("id"));
        return result;
    }

    private void validate(String work, JSONArray rows) throws Exception {
        JSONObject catalog = new DeviceSecrets(db).catalog(work);
        var chapters = ids(catalog.getJSONArray("chapters"));
        var people = ids(catalog.getJSONArray("people"));
        var ids = new HashSet<String>();
        var events = new HashSet<String>();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            String id = row.getString("id");
            if (!id.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}") || !ids.add(id)) throw invalid();
            if ("event".equals(row.getString("kind"))) events.add(id);
        }
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.getJSONObject(i);
            switch (row.getString("kind")) {
                case "event" -> {
                    String title = row.getString("title");
                    if (row.length() != 3 || !DeviceAnalysisProvider.title(title) ||
                            !DeviceAnalysisProvider.trimText(title).equals(title)) throw invalid();
                }
                case "fact", "belief", "speech" -> {
                    boolean fact = "fact".equals(row.getString("kind"));
                    String text = row.getString("text");
                    JSONObject source = row.getJSONObject("evidence");
                    if (row.length() != (fact ? 6 : 7) || !events.contains(row.getString("eventId")) ||
                            !chapters.contains(row.getString("chapterId")) || !chapters.contains(source.getString("chapterId")) ||
                            !source.getString("bodyHash").matches("[a-f0-9]{64}") ||
                            (!fact && !people.contains(row.getString("personId"))) || text.length() > 8000 ||
                            text.isEmpty() || !DeviceAnalysisProvider.trimText(text).equals(text) || text.indexOf(0) >= 0 ||
                            text.contains("\r") || !StandardCharsets.UTF_8.newEncoder().canEncode(text)) throw invalid();
                }
                default -> throw invalid();
            }
        }
    }

    void replaceSynced(String work, JSONArray rows) throws Exception {
        validate(work, rows);
        for (int i = 0; i < rows.length(); i++) put(work, rows.getJSONObject(i));
        db.execSQL("DELETE FROM testimony_records WHERE work_id=? AND id NOT IN (SELECT value FROM json_each(?))",
                new Object[]{work, new JSONArray(ids(rows)).toString()});
    }

    private void put(String work, JSONObject record) throws Exception {
        String id = record.getString("id"), json = record.toString();
        try (Cursor row = db.rawQuery("SELECT work_id FROM testimony_records WHERE id=?", new String[]{id})) {
            if (row.moveToFirst() && !work.equals(row.getString(0))) throw invalid();
        }
        db.execSQL("INSERT OR IGNORE INTO testimony_records VALUES (?,?,?)", new Object[]{id, work, json});
        db.execSQL("UPDATE testimony_records SET record=? WHERE id=? AND work_id=? AND record<>?", new Object[]{json, id, work, json});
    }
}
