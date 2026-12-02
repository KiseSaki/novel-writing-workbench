package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceReviewDecisions {
    static final int SCHEMA_VERSION = 17;
    static final String[] SCHEMA = {
        "CREATE TABLE review_decisions (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, " +
                "id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id,id))"
    };
    private static final Set<String> RULES = Set.of("holder", "quantity", "life", "state", "place", "time", "rule", "knowledge");
    private static final Set<String> EDITORIAL = Set.of("pacing", "payoff", "repetition", "motivation");
    private static final Set<String> ACTIONS = Set.of("explanation", "foreshadowing", "reference", "manuscript");
    private final SQLiteDatabase db;

    DeviceReviewDecisions(SQLiteDatabase db) { this.db = db; }

    JSONArray records(String work) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT record FROM review_decisions WHERE work_id=? ORDER BY id", new String[]{work})) {
            while (rows.moveToNext()) result.put(snapshot(new JSONObject(rows.getString(0))));
        }
        return result;
    }

    private static JSONObject snapshot(JSONObject stored) throws Exception {
        // 同步预览与回执使用相同的字段顺序，已有处置按读取顺序转换即可。
        JSONArray sources = stored.getJSONArray("sources"), ordered = new JSONArray();
        for (int i = 0; i < sources.length(); i++) {
            ordered.put(fields(sources.getJSONObject(i), "chapterId", "start", "end", "quote", "before", "after", "bodyHash", "unique"));
        }
        return fields(stored, "id", "category", "targetId", "reason", "sources", "gap", "action", "note").put("sources", ordered);
    }

    private static JSONObject fields(JSONObject value, String... keys) throws Exception {
        JSONObject ordered = new JSONObject();
        for (String key : keys) if (value.has(key)) ordered.put(key, value.get(key));
        return ordered;
    }

    private static DeviceBackups.Feedback invalid() {
        return new DeviceBackups.Feedback("审查范围或处置无效，请重新打开作品审查。");
    }

    private static String text(JSONObject row, String key, int limit, boolean empty) throws Exception {
        if (!(row.opt(key) instanceof String value) || (!empty && DeviceAnalysisProvider.trimText(value).isEmpty()) ||
                value.length() > limit || value.indexOf(0) >= 0 || value.contains("\r") ||
                !StandardCharsets.UTF_8.newEncoder().canEncode(value)) throw invalid();
        return value;
    }

    private Set<String> chapters(String work) throws Exception {
        var chapters = new HashSet<String>();
        JSONArray directory = new DevicePlot(db).chapters(work);
        for (int i = 0; i < directory.length(); i++) chapters.add(directory.getJSONObject(i).getString("id"));
        return chapters;
    }

    private static void validate(JSONObject row, Set<String> chapters) throws Exception {
        String category = text(row, "category", 20, false), target = text(row, "targetId", 36, false);
        JSONArray sources = row.getJSONArray("sources");
        boolean gap = row.has("gap"), rule = RULES.contains(category);
        if (!text(row, "id", 64, false).matches("[a-f0-9]{64}") || !chapters.contains(target) ||
                !ACTIONS.contains(text(row, "action", 20, false)) || sources.length() > 2 ||
                row.length() != (gap ? 8 : 7) || (rule ? sources.length() != 2 || gap : !EDITORIAL.contains(category)) ||
                sources.length() == 0 && !gap) throw invalid();
        text(row, "reason", 1500, false);
        text(row, "note", 4000, false);
        if (gap) text(row, "gap", 1000, false);
        boolean hasTarget = false;
        var positions = new HashSet<String>();
        for (int i = 0; i < sources.length(); i++) {
            JSONObject source = sources.getJSONObject(i);
            String chapter = text(source, "chapterId", 36, false), quote = text(source, "quote", 4000, false);
            long start = source.getLong("start"), end = source.getLong("end");
            if (!chapters.contains(chapter) || source.length() != 8 || !(source.opt("start") instanceof Number) ||
                    !(source.opt("end") instanceof Number) || start < 0 || end > 9_007_199_254_740_991L ||
                    source.getDouble("start") != start || source.getDouble("end") != end || end - start != quote.length() ||
                    !positions.add(chapter + ":" + start + ":" + end) ||
                    !text(source, "bodyHash", 64, false).matches("[a-f0-9]{64}") || !(source.opt("unique") instanceof Boolean)) throw invalid();
            text(source, "before", 32, true);
            text(source, "after", 32, true);
            hasTarget |= chapter.equals(target);
        }
        if (sources.length() > 0 && !hasTarget) throw invalid();
    }

    void save(String work, JSONObject write) throws Exception {
        JSONObject decision = write.getJSONObject("decision");
        validate(decision, chapters(work));
        try (Cursor row = db.rawQuery("SELECT record FROM review_decisions WHERE work_id=? AND id=?",
                new String[]{work, decision.getString("id")})) {
            boolean exists = row.moveToFirst();
            boolean unchanged = !exists && write.has("expected") && write.isNull("expected");
            if (exists && !write.isNull("expected")) {
                JSONObject current = new JSONObject(row.getString(0));
                JSONArray expected = new JSONArray(write.getString("expected"));
                unchanged = expected.length() == 2 && current.getString("action").equals(expected.getString(0)) &&
                        current.getString("note").equals(expected.getString(1));
            }
            if (!unchanged) throw new DeviceBackups.Feedback("这项处置已变化。请重新审查后再保存。");
        }
        put(work, decision);
    }

    void apply(String work, JSONArray records) throws Exception {
        Set<String> chapters = chapters(work), ids = new HashSet<>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject decision = records.getJSONObject(i);
            validate(decision, chapters);
            if (!ids.add(decision.getString("id"))) throw invalid();
            put(work, decision);
        }
    }

    private void put(String work, JSONObject decision) throws Exception {
        db.execSQL("INSERT OR REPLACE INTO review_decisions VALUES (?,?,?)",
                new Object[]{work, decision.getString("id"), decision.toString()});
    }
}
