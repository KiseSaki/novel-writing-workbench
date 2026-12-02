package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceWorkflows {
    static final int SCHEMA_VERSION = 20;
    static final String SCHEMA = "CREATE TABLE ai_workflows (work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, id TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (work_id,id))";

    private DeviceWorkflows() {}

    static JSONArray list(SQLiteDatabase db, String work) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = db.rawQuery("SELECT record FROM ai_workflows WHERE work_id=? ORDER BY id", new String[]{work})) {
            while (rows.moveToNext()) result.put(new JSONObject(rows.getString(0)));
        }
        return result;
    }

    static DeviceBackups.Feedback invalid() {
        return new DeviceBackups.Feedback("工作流或题材模板内容无效，请检查名称、步骤和材料。");
    }

    static JSONObject material(JSONObject value) throws Exception {
        if (value.length() != 3) throw invalid();
        return new JSONObject().put("terms", text(value, "terms", 4000)).put("structure", text(value, "structure", 4000))
                .put("prompt", text(value, "prompt", 4000));
    }

    static String text(JSONObject value, String name, int max) throws Exception {
        if (!(value.opt(name) instanceof String text) || text.length() > max || text.indexOf('\r') >= 0 || text.indexOf(0) >= 0
                || !java.nio.charset.StandardCharsets.UTF_8.newEncoder().canEncode(text)) throw invalid();
        return text;
    }

    static String role(JSONObject value) throws Exception {
        String role = value.getString("role");
        if (!role.equals("extract") && !role.equals("audit")) throw invalid();
        return role;
    }

    private static JSONObject normalize(JSONObject value) throws Exception {
        String id = value.getString("id"), kind = value.getString("kind"), title = text(value, "title", 160);
        if (!id.matches("[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}") || !(value.opt("archived") instanceof Boolean archived)
                || !DeviceAnalysisProvider.title(title) || !title.equals(DeviceAnalysisProvider.trimText(title))) throw invalid();
        JSONObject normalized = new JSONObject().put("id", id).put("kind", kind).put("title", title).put("archived", archived);
        if (kind.equals("template") && value.length() == 7) return normalized.put("terms", text(value, "terms", 4000))
                .put("structure", text(value, "structure", 4000)).put("prompt", text(value, "prompt", 4000));
        String input = value.optString("input");
        if (!kind.equals("workflow") || value.length() != 6 || !input.equals("chapter") && !input.equals("chapter-template")) throw invalid();
        JSONArray steps = value.getJSONArray("steps"), result = new JSONArray();
        if (steps.length() < 1 || steps.length() > 8) throw invalid();
        for (int i = 0; i < steps.length(); i++) {
            JSONObject step = steps.getJSONObject(i);
            String task = step.getString("task");
            if (task.equals("confirm")) {
                if (step.length() != 1 || i == 0 || !steps.getJSONObject(i - 1).getString("task").equals("extract")) throw invalid();
                result.put(new JSONObject().put("task", task));
            } else {
                if (step.length() != 2 || !task.equals("extract") && !task.equals("audit") ||
                        task.equals("extract") && (i == steps.length() - 1 || !steps.getJSONObject(i + 1).getString("task").equals("confirm")))
                    throw invalid();
                result.put(new JSONObject().put("task", task).put("role", role(step)));
            }
        }
        return normalized.put("input", input).put("steps", result);
    }

    static JSONObject save(SQLiteDatabase db, String work, JSONObject command) throws Exception {
        JSONObject record = normalize(command.getJSONObject("record"));
        String id = record.getString("id");
        String current = null;
        try (Cursor rows = db.rawQuery("SELECT record FROM ai_workflows WHERE work_id=? AND id=?", new String[]{work,id})) {
            if (rows.moveToFirst()) current = rows.getString(0);
        }
        String expected = command.isNull("expected") ? null : new JSONObject(command.getString("expected")).toString();
        if (!java.util.Objects.equals(current, expected) || current != null &&
                !new JSONObject(current).getString("kind").equals(record.getString("kind"))) {
            throw new DeviceBackups.Feedback("这项定义已变化，请重新打开后再编辑。");
        }
        put(db, work, record);
        return record;
    }

    static void apply(SQLiteDatabase db, String work, JSONArray records) throws Exception {
        for (int i = 0; i < records.length(); i++) put(db, work, normalize(records.getJSONObject(i)));
    }

    private static void put(SQLiteDatabase db, String work, JSONObject record) throws Exception {
        db.execSQL("INSERT OR REPLACE INTO ai_workflows VALUES (?,?,?)", new Object[]{work, record.getString("id"), record.toString()});
    }
}
