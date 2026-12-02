package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.HashMap;
import java.util.HashSet;

final class DeviceContinuity {
    static final int SCHEMA_VERSION = 15;
    static final String[] SCHEMA = {
        "CREATE TABLE continuity_facts (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)",
        "CREATE INDEX continuity_facts_by_work ON continuity_facts (work_id,id)"
    };
    private static final String OWNED_CHAPTER = "SELECT 1 FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=? AND v.work_id=?";
    private static final String OWNED_PERSON = "SELECT 1 FROM characters WHERE id=? AND work_id=?";
    private static final String OWNED_ENTRY = "SELECT 1 FROM world_entries WHERE id=? AND work_id=?";
    private static final String OWNED_SCENE = "SELECT 1 FROM scenes s JOIN chapters c ON c.id=s.chapter_id JOIN volumes v ON v.id=c.volume_id WHERE s.id=? AND v.work_id=? AND c.id=?";
    private static final String ITEMS = "owner|holder|quantity|consumption";
    private static final String PEOPLE = "age|identity|rank|location|faction|affection|life|relationship";
    private final SQLiteDatabase db;

    DeviceContinuity(SQLiteDatabase db) { this.db = db; }

    private static DeviceBackups.Feedback invalid() {
        return new DeviceBackups.Feedback("章节历史字段无效，或关联内容不属于当前作品。");
    }

    private static String id(JSONObject input, String key, boolean nullable) throws Exception {
        if (nullable && input.get(key) == JSONObject.NULL) return null;
        Object value = input.get(key);
        if (!(value instanceof String id) || !id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) throw invalid();
        return id;
    }

    private static boolean text(Object value, int max) {
        return value instanceof String text && text.length() <= max && text.indexOf('\0') == -1
                && text.indexOf('\r') == -1 && DeviceAnalysisProvider.validText(text, max);
    }

    private static boolean natural(Object value) {
        return value instanceof Number n && n.doubleValue() >= 0 && n.doubleValue() <= 9007199254740991L
                && n.doubleValue() == n.longValue();
    }

    private void verify(String sql, String... args) throws Exception {
        try (Cursor row = db.rawQuery(sql, args)) { if (!row.moveToFirst()) throw invalid(); }
    }

    void verifyEvent(String work, JSONObject links) throws Exception {
        if (links.length() != 5) throw invalid();
        String reveal = id(links, "revealChapterId", false);
        String place = id(links, "placeId", true), scene = id(links, "sceneId", true);
        verify(OWNED_CHAPTER, reveal, work);
        if (place != null) verify(OWNED_ENTRY + " AND kind='place'", place, work);
        if (scene != null) verify(OWNED_SCENE, scene, work, reveal);
        for (String field : new String[]{"personIds", "entryIds"}) {
            JSONArray ids = links.getJSONArray(field);
            HashSet<String> distinct = new HashSet<>();
            for (int i = 0; i < ids.length(); i++) {
                String target = ids.getString(i);
                if (!distinct.add(target)) throw invalid();
                verify(field.equals("personIds") ? OWNED_PERSON : OWNED_ENTRY, target, work);
            }
        }
    }

    JSONObject catalog(String work) throws Exception {
        JSONObject catalog = new JSONObject();
        for (String[] spec : new String[][]{
                {"people", "SELECT id,name FROM characters WHERE work_id=? ORDER BY name,id"},
                {"entries", "SELECT id,name,kind FROM world_entries WHERE work_id=? ORDER BY name,id", "kind"},
                {"scenes", "SELECT s.id,s.title,s.chapter_id FROM scenes s JOIN chapters c ON c.id=s.chapter_id JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal,s.ordinal", "chapterId"}}) {
            JSONArray items = new JSONArray();
            try (Cursor rows = db.rawQuery(spec[1], new String[]{work})) {
                while (rows.moveToNext()) {
                    JSONObject item = new JSONObject().put("id", rows.getString(0)).put("title", rows.getString(1));
                    if (spec.length == 3) item.put(spec[2], rows.getString(2));
                    items.put(item);
                }
            }
            catalog.put(spec[0], items);
        }
        return catalog;
    }

    JSONArray records(String work) throws Exception {
        JSONArray facts = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT record FROM continuity_facts WHERE work_id=? ORDER BY id", new String[]{work})) {
            while (rows.moveToNext()) facts.put(new JSONObject(rows.getString(0)));
        }
        return facts;
    }

    JSONObject state(DeviceLibrary library, String work, String id) throws Exception {
        var target = library.analysisChapter(work, id);
        var chapters = new HashMap<String, DeviceLibrary.AnalysisChapter>();
        var bodies = new HashMap<String, DeviceCharacters.Chapter>();
        chapters.put(id, target);
        JSONArray facts = records(work), sources = new JSONArray();
        for (int i = 0; i < facts.length(); i++) {
            JSONObject fact = facts.getJSONObject(i), evidence = fact.optJSONObject("evidence");
            if (evidence == null) continue;
            String chapterId = evidence.getString("chapterId");
            var chapter = chapters.get(chapterId);
            if (chapter == null) {
                chapter = library.analysisChapter(work, chapterId);
                chapters.put(chapterId, chapter);
            }
            var body = bodies.get(chapterId);
            if (body == null) {
                body = new DeviceCharacters.Chapter(chapter.body(), chapter.revision(), DeviceCharacters.hash(chapter.body()));
                bodies.put(chapterId, body);
            }
            var at = body.digest().equals(evidence.getString("bodyHash")) ? DeviceCharacters.receive(body, evidence, null) : null;
            JSONObject location = at == null ? null : new JSONObject().put("chapterId", chapterId).put("revision", at.revision())
                    .put("start", at.start()).put("end", at.end());
            sources.put(new JSONObject().put("id", fact.getString("id")).put("chapterId", chapterId)
                    .put("chapterTitle", chapter.chapterTitle()).put("quote", evidence.getString("quote"))
                    .put("before", evidence.getString("before")).put("after", evidence.getString("after"))
                    .put("location", location == null ? JSONObject.NULL : location));
        }
        return catalog(work).put("chapters", new DevicePlot(db).chapters(work)).put("facts", facts)
                .put("sources", sources).put("summaries", new DeviceSummaries(db).list(id, target, DeviceCharacters.hash(target.body())));
    }

    void save(DeviceLibrary library, String work, JSONObject fact, JSONObject selection) throws Exception {
        String id = id(fact, "id", false);
        JSONObject evidence = null;
        if (selection != null) {
            String reveal = id(fact, "revealChapterId", false);
            if (!reveal.equals(selection.getString("chapterId"))) throw invalid();
            for (String field : new String[]{"start", "end", "revision"}) if (!natural(selection.get(field))) throw invalid();
            var chapter = library.analysisChapter(work, reveal);
            var body = new DeviceCharacters.Chapter(chapter.body(), chapter.revision(), DeviceCharacters.hash(chapter.body()));
            var at = DeviceCharacters.select(body, selection);
            if (DeviceAnalysisProvider.trimText(body.body().substring(at.start(), at.end())).isEmpty()) throw invalid();
            evidence = DeviceCharacters.capture(reveal, body.body(), at, body.digest());
        } else {
            try (Cursor row = db.rawQuery("SELECT record FROM continuity_facts WHERE id=? AND work_id=?", new String[]{id, work})) {
                if (row.moveToFirst()) evidence = new JSONObject(row.getString(0)).optJSONObject("evidence");
            }
        }
        put(work, fact.put("evidence", evidence == null ? JSONObject.NULL : evidence));
    }

    void replaceSynced(String work, JSONArray facts) throws Exception {
        JSONArray ids = new JSONArray();
        for (int i = 0; i < facts.length(); i++) {
            JSONObject fact = facts.getJSONObject(i);
            put(work, fact);
            ids.put(fact.getString("id"));
        }
        db.execSQL("DELETE FROM continuity_facts WHERE work_id=? AND id NOT IN (SELECT value FROM json_each(?))",
                new Object[]{work, ids.toString()});
    }

    void put(String work, JSONObject fact) throws Exception {
        String id = id(fact, "id", false), field = fact.getString("field");
        String subject = id(fact, "subjectId", true), related = id(fact, "relatedId", true);
        String effective = id(fact, "effectiveChapterId", false), reveal = id(fact, "revealChapterId", false);
        String event = id(fact, "eventId", true);
        Object value = fact.get("value"), relation = fact.get("relationType");
        JSONObject evidence = fact.optJSONObject("evidence");
        if (fact.length() != 11 || !natural(fact.get("order")) || evidence != null && !reveal.equals(evidence.getString("chapterId"))
                || evidence == null && fact.get("evidence") != JSONObject.NULL) throw invalid();
        verify(OWNED_CHAPTER, effective, work);
        verify(OWNED_CHAPTER, reveal, work);
        if (event != null) verify("SELECT 1 FROM plot_records WHERE id=? AND work_id=? AND json_extract(record,'$.kind')='event'", event, work);
        if (field.equals("relationship")) {
            if (related == null || related.equals(subject) || !text(relation, 160)) throw invalid();
            verify(OWNED_PERSON, related, work);
        } else if (related != null || relation != JSONObject.NULL) throw invalid();
        if (field.matches(ITEMS)) {
            if (subject == null) throw invalid();
            verify(OWNED_ENTRY + " AND kind='item'", subject, work);
            switch (field) {
                case "owner", "holder" -> { if (value != JSONObject.NULL) verify(OWNED_PERSON, id(fact, "value", false), work); }
                case "quantity" -> { if (value != JSONObject.NULL && !natural(value)) throw invalid(); }
                case "consumption" -> { if (!natural(value) || ((Number) value).longValue() == 0) throw invalid(); }
                default -> throw invalid();
            }
        } else if (field.matches(PEOPLE)) {
            if (subject == null || value != JSONObject.NULL && !text(value, 8000)) throw invalid();
            verify(OWNED_PERSON, subject, work);
        } else if (!field.equals("question") || subject != null || !text(value, 8000)) throw invalid();
        try (Cursor row = db.rawQuery("SELECT work_id FROM continuity_facts WHERE id=?", new String[]{id})) {
            if (row.moveToFirst() && !work.equals(row.getString(0))) throw invalid();
        }
        String json = fact.toString();
        db.execSQL("INSERT OR IGNORE INTO continuity_facts VALUES (?,?,?)", new Object[]{id, work, json});
        db.execSQL("UPDATE continuity_facts SET record=? WHERE id=? AND work_id=? AND record<>?", new Object[]{json, id, work, json});
    }
}
