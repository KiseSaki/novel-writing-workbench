package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceSummaries {
    static final int SCHEMA_VERSION = 9;
    static final String[] SCHEMA = {
        "CREATE TABLE chapter_summaries (id TEXT PRIMARY KEY NOT NULL, chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE, revision INTEGER NOT NULL CHECK (revision >= 0), text TEXT NOT NULL, evidence TEXT NOT NULL)",
        "CREATE INDEX chapter_summaries_chapter ON chapter_summaries(chapter_id)"
    };
    private final SQLiteDatabase db;

    DeviceSummaries(SQLiteDatabase db) { this.db = db; }

    private static JSONObject record(Cursor row) throws Exception {
        return new JSONObject().put("id", row.getString(0)).put("revision", row.getLong(1))
                .put("text", row.getString(2)).put("evidence", new JSONObject(row.getString(3)));
    }

    JSONArray snapshot(String work) throws Exception {
        return snapshot(work, null, Collections.emptyList());
    }

    JSONArray snapshot(String work, String question, List<String> terms) throws Exception {
        var args = new ArrayList<String>();
        args.add(work);
        StringBuilder filter = new StringBuilder();
        String order = "s.id";
        if (question != null) {
            args.add(question);
            filter.append(" AND (instr(?, '《' || c.title || '》') > 0");
            for (String term : terms) {
                filter.append(" OR c.title = ? OR instr(s.text, ?) > 0 OR instr(json_extract(s.evidence, '$.quote'), ?) > 0");
                args.add(term);
                args.add(term);
                args.add(term);
            }
            filter.append(')');
            order = "v.ordinal,c.ordinal,s.id";
        }
        JSONArray records = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT s.id,s.revision,s.text,s.evidence FROM chapter_summaries s "
                + "JOIN chapters c ON c.id=s.chapter_id JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=?"
                + filter + " ORDER BY " + order, args.toArray(new String[0]))) {
            while (rows.moveToNext()) records.put(record(rows));
        }
        return records;
    }

    JSONArray list(String id, DeviceLibrary.AnalysisChapter saved, String digest) throws Exception {
        JSONArray records = new JSONArray();
        var chapter = new DeviceCharacters.Chapter(saved.body(), saved.revision(), digest);
        try (Cursor rows = db.rawQuery("SELECT id,revision,text,evidence FROM chapter_summaries "
                + "WHERE chapter_id=? ORDER BY rowid DESC", new String[]{id})) {
            while (rows.moveToNext()) {
                JSONObject record = record(rows);
                JSONObject evidence = record.getJSONObject("evidence");
                boolean stale = !digest.equals(evidence.getString("bodyHash"));
                var at = stale ? null : DeviceCharacters.receive(chapter, evidence, null);
                JSONObject location = at == null ? null : new JSONObject().put("chapterId", id).put("revision", at.revision())
                        .put("start", at.start()).put("end", at.end());
                records.put(new JSONObject().put("id", record.getString("id")).put("text", record.getString("text"))
                        .put("chapterId", id).put("chapterTitle", saved.chapterTitle()).put("stale", stale)
                        .put("quote", evidence.getString("quote")).put("before", evidence.getString("before"))
                        .put("after", evidence.getString("after")).put("location", location == null ? JSONObject.NULL : location));
            }
        }
        return records;
    }

    void put(JSONObject record, String work) throws Exception {
        String id = record.getString("id");
        JSONObject evidence = record.getJSONObject("evidence");
        String chapter = evidence.getString("chapterId");
        try (Cursor row = db.rawQuery("SELECT c.id FROM chapters c JOIN volumes v ON v.id=c.volume_id "
                + "WHERE c.id=? AND v.work_id=?", new String[]{chapter, work})) {
            if (!row.moveToFirst()) throw new DeviceBackups.Feedback("摘要出处不属于当前作品。");
        }
        boolean exists;
        try (Cursor existing = db.rawQuery("SELECT v.work_id FROM chapter_summaries s JOIN chapters c ON c.id=s.chapter_id "
                + "JOIN volumes v ON v.id=c.volume_id WHERE s.id=?", new String[]{id})) {
            exists = existing.moveToFirst();
            if (exists && !work.equals(existing.getString(0)))
                throw new DeviceBackups.Feedback("章节摘要 ID 与其他作品冲突。");
        }
        if (exists) db.execSQL("UPDATE chapter_summaries SET chapter_id=?,revision=?,text=?,evidence=? WHERE id=?",
                new Object[]{chapter, record.getLong("revision"), record.getString("text"), evidence.toString(), id});
        else db.execSQL("INSERT INTO chapter_summaries VALUES (?,?,?,?,?)",
                new Object[]{id, chapter, record.getLong("revision"), record.getString("text"), evidence.toString()});
    }
}
