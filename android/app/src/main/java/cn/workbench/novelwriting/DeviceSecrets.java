package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.TreeMap;

final class DeviceSecrets {
    static final int SCHEMA_VERSION = 16;
    static final String[] SCHEMA = {
        "CREATE TABLE secret_records (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)",
        "CREATE INDEX secret_records_by_work ON secret_records (work_id,id)"
    };
    private final SQLiteDatabase db;

    DeviceSecrets(SQLiteDatabase db) { this.db = db; }

    private static DeviceBackups.Feedback invalid() {
        return new DeviceBackups.Feedback("秘密字段无效，或关联内容不属于当前作品。");
    }

    private static String id(JSONObject item, String field) throws Exception {
        Object value = item.opt(field);
        if (!(value instanceof String text) || !text.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}")) throw invalid();
        return text;
    }

    private static String text(JSONObject item, String field) throws Exception {
        Object value = item.opt(field);
        if (!(value instanceof String text) || text.length() > 8000 || text.indexOf(0) >= 0 || text.contains("\r")
                || !StandardCharsets.UTF_8.newEncoder().canEncode(text)) throw invalid();
        return text;
    }

    private static String slot(JSONObject record) throws Exception {
        return switch (record.getString("kind")) {
            case "secret" -> record.getString("id");
            case "reveal" -> record.getString("secretId") + ":" + record.getString("chapterId");
            case "knowledge" -> record.getString("secretId") + ":" + record.getString("personId") + ":" + record.getString("chapterId");
            default -> throw invalid();
        };
    }

    JSONArray records(String work) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT record FROM secret_records WHERE work_id=? ORDER BY id", new String[]{work})) {
            while (rows.moveToNext()) result.put(new JSONObject(rows.getString(0)));
        }
        return result;
    }

    JSONObject catalog(String work) throws Exception {
        JSONArray people = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT id,name FROM characters WHERE work_id=? ORDER BY name,id", new String[]{work})) {
            while (rows.moveToNext()) people.put(new JSONObject().put("id", rows.getString(0)).put("title", rows.getString(1)));
        }
        return new JSONObject().put("people", people).put("chapters", new DevicePlot(db).chapters(work));
    }

    JSONObject state(DeviceLibrary library, String work) throws Exception {
        JSONArray records = records(work);
        return catalog(work).put("records", records).put("sources", sources(library, work, records));
    }

    static JSONArray sources(DeviceLibrary library, String work, JSONArray records) throws Exception {
        JSONArray sources = new JSONArray();
        var chapters = new HashMap<String, DeviceLibrary.AnalysisChapter>();
        var bodies = new HashMap<String, DeviceCharacters.Chapter>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i), source = record.optJSONObject("evidence");
            if (source == null) continue;
            String chapterId = source.getString("chapterId");
            var chapter = chapters.get(chapterId);
            var body = bodies.get(chapterId);
            if (chapter == null) {
                chapter = library.analysisChapter(work, chapterId, true);
                chapters.put(chapterId, chapter);
                body = new DeviceCharacters.Chapter(chapter.body(), chapter.revision(), DeviceCharacters.hash(chapter.body()));
                bodies.put(chapterId, body);
            }
            var at = body.digest().equals(source.getString("bodyHash")) ? DeviceCharacters.receive(body, source, null) : null;
            JSONObject location = at == null ? null : new JSONObject().put("chapterId", chapterId).put("revision", at.revision())
                    .put("start", at.start()).put("end", at.end());
            sources.put(new JSONObject().put("id", record.getString("id")).put("chapterId", chapterId)
                    .put("chapterTitle", chapter.chapterTitle()).put("quote", source.getString("quote"))
                    .put("before", source.getString("before")).put("after", source.getString("after"))
                    .put("location", location == null ? JSONObject.NULL : location));
        }
        return sources;
    }

    void save(DeviceLibrary library, String work, JSONObject record, JSONObject selection, boolean clear) throws Exception {
        String recordId = id(record, "id"), chapterId = id(record, "chapterId");
        JSONArray current = records(work), updated = new JSONArray();
        JSONObject evidence = null;
        for (int i = 0; i < current.length(); i++) {
            JSONObject earlier = current.getJSONObject(i);
            if (!recordId.equals(earlier.getString("id"))) updated.put(earlier);
            else {
                if (!earlier.getString("kind").equals(record.getString("kind")) || !slot(earlier).equals(slot(record))) throw invalid();
                if (!clear) evidence = earlier.optJSONObject("evidence");
            }
        }
        if (selection != null) {
            if (clear || !chapterId.equals(selection.getString("chapterId"))) throw invalid();
            var chapter = library.analysisChapter(work, chapterId);
            var body = new DeviceCharacters.Chapter(chapter.body(), chapter.revision(), DeviceCharacters.hash(chapter.body()));
            var at = DeviceCharacters.select(body, selection);
            if (DeviceAnalysisProvider.trimText(body.body().substring(at.start(), at.end())).isEmpty()) throw invalid();
            evidence = DeviceCharacters.capture(chapterId, body.body(), at, body.digest());
        }
        record.put("evidence", evidence == null ? JSONObject.NULL : evidence);
        validate(work, updated.put(record));
        put(work, record);
    }

    private void validate(String work, JSONArray records) throws Exception {
        JSONObject catalog = catalog(work);
        var chapters = index(catalog.getJSONArray("chapters"));
        var people = index(catalog.getJSONArray("people"));
        var ids = new HashSet<String>();
        var secrets = new HashSet<String>();
        var slots = new HashSet<String>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject item = records.getJSONObject(i);
            String id = id(item, "id");
            if (!ids.add(id)) throw invalid();
            if ("secret".equals(item.getString("kind"))) secrets.add(id);
        }
        for (int i = 0; i < records.length(); i++) {
            JSONObject item = records.getJSONObject(i);
            String chapter = id(item, "chapterId"), kind = item.getString("kind");
            if (!chapters.containsKey(chapter) || !slots.add(slot(item))) throw invalid();
            JSONObject source = item.optJSONObject("evidence");
            if (source == null ? item.opt("evidence") != JSONObject.NULL :
                    !chapter.equals(id(source, "chapterId")) || !source.getString("bodyHash").matches("[0-9a-f]{64}")) throw invalid();
            if ("secret".equals(kind)) {
                String title = text(item, "title");
                if (item.length() != 6 || !DeviceAnalysisProvider.title(title) ||
                        !DeviceAnalysisProvider.trimText(title).equals(title)) throw invalid();
                text(item, "answer");
                continue;
            }
            if (!secrets.contains(id(item, "secretId"))) throw invalid();
            String value = text(item, "text");
            if ("reveal".equals(kind)) {
                if (item.length() != 6 || DeviceAnalysisProvider.trimText(value).isEmpty()) throw invalid();
            } else {
                String status = item.getString("status");
                if (item.length() != 8 || !people.containsKey(id(item, "personId")) || !status.matches("known|partial|unknown")
                        || ("unknown".equals(status) ? !value.isEmpty() : DeviceAnalysisProvider.trimText(value).isEmpty())) throw invalid();
            }
        }
    }

    void replaceSynced(String work, JSONArray records) throws Exception {
        validate(work, records);
        JSONArray ids = new JSONArray();
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            put(work, record);
            ids.put(record.getString("id"));
        }
        db.execSQL("DELETE FROM secret_records WHERE work_id=? AND id NOT IN (SELECT value FROM json_each(?))",
                new Object[]{work, ids.toString()});
    }

    private void put(String work, JSONObject record) throws Exception {
        String id = record.getString("id");
        try (Cursor row = db.rawQuery("SELECT work_id FROM secret_records WHERE id=?", new String[]{id})) {
            if (row.moveToFirst() && !work.equals(row.getString(0))) throw invalid();
        }
        String json = record.toString();
        db.execSQL("INSERT OR IGNORE INTO secret_records VALUES (?,?,?)", new Object[]{id, work, json});
        db.execSQL("UPDATE secret_records SET record=? WHERE id=? AND work_id=? AND record<>?", new Object[]{json, id, work, json});
    }

    private static HashMap<String, Integer> index(JSONArray items) throws Exception {
        var result = new HashMap<String, Integer>();
        for (int i = 0; i < items.length(); i++) result.put(items.getJSONObject(i).getString("id"), i);
        return result;
    }

    JSONObject perspective(String work, JSONObject setting, JSONArray materials) throws Exception {
        JSONObject catalog = catalog(work);
        JSONArray chapters = catalog.getJSONArray("chapters"), people = catalog.getJSONArray("people");
        String chapter = id(setting, "chapterId"), person = id(setting, "personId");
        var order = index(chapters);
        Integer end = order.get(chapter), who = index(people).get(person);
        if (end == null || who == null) throw invalid();
        JSONArray records = records(work);
        var eligible = new HashSet<String>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject item = records.getJSONObject(i);
            if ("secret".equals(item.getString("kind")) && order.get(item.getString("chapterId")) <= end)
                eligible.add(item.getString("id"));
        }
        var latest = new HashMap<String, JSONObject>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject item = records.getJSONObject(i);
            if (!"knowledge".equals(item.getString("kind")) || !person.equals(item.getString("personId"))) continue;
            String secret = item.getString("secretId");
            int at = order.get(item.getString("chapterId"));
            if (!eligible.contains(secret) || at > end) continue;
            JSONObject earlier = latest.get(secret);
            if (earlier == null || at > order.get(earlier.getString("chapterId"))) latest.put(secret, item);
        }
        var inOrder = new TreeMap<String, JSONObject>();
        for (JSONObject item : latest.values()) inOrder.put(item.getString("id"), item);
        // 角色只获得其本人已经确认掌握的文字。
        for (JSONObject item : inOrder.values()) {
            String status = item.getString("status");
            if (!"unknown".equals(status)) materials.put(new JSONObject()
                    .put("label", "known".equals(status) ? "知道" : "部分知道").put("text", item.getString("text")));
        }
        return new JSONObject().put("chapter", chapters.getJSONObject(end).getString("title"))
                .put("person", people.getJSONObject(who).getString("title"));
    }
}
