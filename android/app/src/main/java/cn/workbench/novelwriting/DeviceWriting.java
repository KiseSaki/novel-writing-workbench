package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceWriting {
    static final int SCHEMA_VERSION = 12;
    static final String CONFLICT = "同一写作记录 ID 对应不同作品、日期或字数。已暂停同步，保留两端稿件。";
    static final String[] SCHEMA = {
        "CREATE TABLE writing_goals (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id), "
                + "daily_words INTEGER CHECK (daily_words IS NULL OR (typeof(daily_words)='integer' AND daily_words BETWEEN 1 AND 9007199254740991)), "
                + "finish_words INTEGER CHECK (finish_words IS NULL OR (typeof(finish_words)='integer' AND finish_words BETWEEN 1 AND 9007199254740991)))",
        "CREATE TABLE writing_records (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), "
                + "writing_date TEXT NOT NULL CHECK (writing_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'), "
                + "words INTEGER NOT NULL CHECK (typeof(words)='integer' AND words>0))",
        "CREATE INDEX writing_records_work_date ON writing_records(work_id, writing_date)"
    };

    private final SQLiteDatabase db;

    DeviceWriting(SQLiteDatabase db) { this.db = db; }

    static String localDate(Date date) {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(date);
    }

    static int countWords(String body) {
        int words = 0;
        for (int offset = 0; offset < body.length();) {
            int point = body.codePointAt(offset);
            offset += Character.charCount(point);
            // 按共享 TypeScript 的 ECMAScript 空白集合计数，保留其他 Unicode 码点。
            if ((point >= 0x09 && point <= 0x0d) || point == 0x20 || point == 0xa0 || point == 0x1680
                    || (point >= 0x2000 && point <= 0x200a) || point == 0x2028 || point == 0x2029
                    || point == 0x202f || point == 0x205f || point == 0x3000 || point == 0xfeff) continue;
            words++;
        }
        return words;
    }

    private static JSONObject goals(Object daily, Object finish) throws Exception {
        return new JSONObject().put("dailyWords", daily).put("finishWords", finish);
    }

    JSONObject storedGoals(String workId) throws Exception {
        try (Cursor row = db.rawQuery("SELECT daily_words, finish_words FROM writing_goals WHERE work_id=?", new String[]{workId})) {
            if (!row.moveToFirst()) return null;
            return goals(row.isNull(0) ? JSONObject.NULL : row.getLong(0), row.isNull(1) ? JSONObject.NULL : row.getLong(1));
        }
    }

    JSONObject overviewGoals(String workId) throws Exception {
        JSONObject saved = storedGoals(workId);
        return saved == null ? goals(JSONObject.NULL, JSONObject.NULL) : saved;
    }

    private static Long goal(JSONObject goals, String key) throws Exception {
        Object value = goals.get(key);
        if (value == JSONObject.NULL) return null;
        if (value instanceof Number n && n.longValue() > 0 && n.longValue() <= 9007199254740991L
                && n.doubleValue() == n.longValue()) return n.longValue();
        throw new DeviceBackups.Feedback("请为每项目标填写正整数字数，或留空清除。");
    }

    void saveGoals(String workId, JSONObject value) throws Exception {
        db.execSQL("INSERT OR REPLACE INTO writing_goals (work_id, daily_words, finish_words) VALUES (?, ?, ?)",
                new Object[]{workId, goal(value, "dailyWords"), goal(value, "finishWords")});
    }

    void record(String chapterId, Date date, int words) {
        if (words <= 0) return;
        db.execSQL("INSERT INTO writing_records SELECT ?, v.work_id, ?, ? "
                + "FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=?",
                new Object[]{UUID.randomUUID().toString(), localDate(date), words, chapterId});
    }

    JSONArray days(String workId) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT writing_date, SUM(words) FROM writing_records WHERE work_id=? "
                + "GROUP BY writing_date ORDER BY writing_date", new String[]{workId})) {
            while (rows.moveToNext()) result.put(new JSONObject().put("date", rows.getString(0)).put("words", rows.getLong(1)));
        }
        return result;
    }

    JSONObject snapshot(String workId) throws Exception {
        JSONObject goals = storedGoals(workId);
        JSONArray records = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT id, writing_date, words FROM writing_records WHERE work_id=? ORDER BY id",
                new String[]{workId})) {
            while (rows.moveToNext()) records.put(new JSONObject().put("id", rows.getString(0))
                    .put("date", rows.getString(1)).put("words", rows.getLong(2)));
        }
        return goals == null && records.length() == 0 ? null : new JSONObject().put("goals", goals).put("records", records);
    }

    boolean hasConflict(String workId, JSONArray records) throws Exception {
        if (records == null) return false;
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            try (Cursor row = db.rawQuery("SELECT work_id, writing_date, words FROM writing_records WHERE id=?",
                    new String[]{record.getString("id")})) {
                if (row.moveToFirst() && (!workId.equals(row.getString(0)) || !record.getString("date").equals(row.getString(1))
                        || record.getLong("words") != row.getLong(2))) return true;
            }
        }
        return false;
    }

    void apply(String workId, JSONObject snapshot) throws Exception {
        JSONArray records = snapshot.getJSONArray("records");
        if (hasConflict(workId, records)) throw new DeviceBackups.Feedback(CONFLICT);
        if (snapshot.has("goals")) saveGoals(workId, snapshot.getJSONObject("goals"));
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            db.execSQL("INSERT OR IGNORE INTO writing_records VALUES (?, ?, ?, ?)",
                    new Object[]{record.getString("id"), workId, record.getString("date"), record.getLong("words")});
        }
    }
}
