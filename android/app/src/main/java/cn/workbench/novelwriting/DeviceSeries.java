package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceSeries {
    static final int SCHEMA_VERSION = 22;
    static final String[] SCHEMA = {
        "CREATE TABLE series_catalog (id TEXT PRIMARY KEY NOT NULL, record TEXT NOT NULL)",
        "CREATE TABLE shared_world_versions (id TEXT PRIMARY KEY NOT NULL, series_id TEXT NOT NULL REFERENCES series_catalog(id), record TEXT NOT NULL)",
        "CREATE TABLE work_series (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE, series_id TEXT REFERENCES series_catalog(id), pins TEXT NOT NULL)",
    };
    private static final String STALE = "系列或作品引用已变化，请重新打开后再编辑。";
    private static final String INVALID = "系列资料不完整或版本不受支持，作品保持原样。";
    private final SQLiteDatabase db;

    DeviceSeries(SQLiteDatabase db) { this.db = db; }

    private String text(String sql, String... args) {
        try { return DatabaseUtils.stringForQuery(db, sql, args); }
        catch (SQLiteDoneException missing) { return null; }
    }

    private JSONObject read(String table, String id) throws Exception {
        String record = text("SELECT record FROM " + table + " WHERE id=?", id);
        return record == null ? null : new JSONObject(record);
    }

    private JSONArray records(String sql, String... args) throws Exception {
        JSONArray records = new JSONArray();
        try (Cursor rows = db.rawQuery(sql, args)) {
            while (rows.moveToNext()) records.put(new JSONObject(rows.getString(0)));
        }
        return records;
    }

    JSONObject snapshot(String workId) throws Exception {
        String series = text("SELECT COALESCE(series_id,'') FROM work_series WHERE work_id=?", workId);
        if (series == null) return null;
        JSONObject info = series.isEmpty() ? null : read("series_catalog", series);
        JSONArray pins = new JSONArray(text("SELECT pins FROM work_series WHERE work_id=?", workId));
        for (int i = 0; i < pins.length(); i++) {
            JSONObject pin = pins.getJSONObject(i);
            JSONObject version = read("shared_world_versions", pin.getString("versionId"));
            if (version != null) {
                checkVersion(series, pin, version);
                pin.put("fixed", version);
            }
        }
        return new JSONObject().put("info", info == null ? JSONObject.NULL : info).put("pins", pins);
    }

    JSONObject state(String workId, String title) throws Exception {
        JSONObject snapshot = snapshot(workId);
        JSONObject info = snapshot == null ? null : snapshot.optJSONObject("info");
        JSONArray members = new JSONArray();
        JSONArray versions = new JSONArray();
        if (info != null) {
            String id = info.getString("id");
            versions = records("SELECT record FROM shared_world_versions WHERE series_id=? ORDER BY id", id);
            try (Cursor rows = db.rawQuery("SELECT w.id,w.title FROM works w JOIN work_series s ON s.work_id=w.id " +
                    "WHERE s.series_id=? ORDER BY w.title,w.id", new String[]{id})) {
                while (rows.moveToNext()) {
                    String member = rows.getString(0);
                    members.put(new JSONObject().put("id", member).put("title", rows.getString(1))
                            .put("pins", new JSONArray(text("SELECT pins FROM work_series WHERE work_id=?", member))));
                }
            }
        }
        return new JSONObject().put("work", new JSONObject().put("id", workId).put("title", title))
                .put("snapshot", snapshot).put("members", members).put("versions", versions)
                .put("catalog", records("SELECT record FROM series_catalog ORDER BY id"));
    }

    void checkExpected(String workId, JSONObject expected) throws Exception {
        JSONObject current = snapshot(workId);
        if (current == null ? expected != null : expected == null || !current.toString().equals(expected.toString())) {
            throw new DeviceBackups.Feedback(STALE);
        }
    }

    private void checkVersion(String seriesId, JSONObject pin, JSONObject version) throws Exception {
        JSONObject entry = version.getJSONObject("entry");
        if (!version.getString("seriesId").equals(seriesId) || !version.getString("id").equals(pin.getString("versionId")) ||
                !entry.getString("id").equals(pin.getString("entryId")) || !entry.getString("name").equals(pin.getString("name")) ||
                version.getLong("number") != pin.getLong("number") || !version.getString("digest").equals(pin.getString("digest"))) {
            throw new DeviceBackups.Feedback(INVALID);
        }
    }

    private void putVersion(JSONObject version) throws Exception {
        String id = version.getString("id");
        JSONObject current = read("shared_world_versions", id);
        if (current != null && !current.toString().equals(version.toString())) {
            throw new DeviceBackups.Feedback("同一共享固定版存在不同内容，请核对副本。");
        }
        if (current == null) db.execSQL("INSERT INTO shared_world_versions VALUES (?,?,?)",
                new Object[]{id, version.getString("seriesId"), version.toString()});
    }

    void recover(String workId, JSONObject version) throws Exception {
        JSONObject snapshot = snapshot(workId);
        if (snapshot != null && !snapshot.isNull("info")) {
            JSONArray pins = snapshot.getJSONArray("pins");
            for (int i = 0; i < pins.length(); i++) {
                JSONObject pin = pins.getJSONObject(i);
                if (!pin.getString("versionId").equals(version.getString("id"))) continue;
                checkVersion(snapshot.getJSONObject("info").getString("id"), pin, version);
                putVersion(version);
                return;
            }
        }
        throw new DeviceBackups.Feedback(STALE);
    }

    void apply(String workId, JSONObject snapshot, JSONObject published) throws Exception {
        JSONObject info = snapshot.optJSONObject("info");
        String id = info == null ? null : info.getString("id");
        JSONArray pins = snapshot.getJSONArray("pins");
        if (info != null) {
            JSONObject current = read("series_catalog", id);
            long revision = info.getLong("revision");
            if (current == null || revision > current.getLong("revision") || revision == current.getLong("revision") &&
                    info.getString("editId").compareTo(current.getString("editId")) > 0) {
                db.execSQL("INSERT INTO series_catalog VALUES (?,?) ON CONFLICT (id) DO UPDATE SET record=excluded.record",
                        new Object[]{id, info.toString()});
            }
            if (published != null) {
                if (!id.equals(published.getString("seriesId"))) throw new DeviceBackups.Feedback(INVALID);
                putVersion(published);
            }
        } else if (pins.length() > 0 || published != null) {
            throw new DeviceBackups.Feedback(INVALID);
        }
        JSONArray stored = new JSONArray();
        for (int i = 0; i < pins.length(); i++) {
            JSONObject pin = pins.getJSONObject(i);
            JSONObject version = pin.optJSONObject("fixed");
            if (version != null) {
                checkVersion(id, pin, version);
                putVersion(version);
            }
            stored.put(new JSONObject().put("entryId", pin.getString("entryId")).put("versionId", pin.getString("versionId"))
                    .put("number", pin.getLong("number")).put("name", pin.getString("name")).put("digest", pin.getString("digest"))
                    .put("override", pin.get("override")));
        }
        db.execSQL("INSERT INTO work_series VALUES (?,?,?) ON CONFLICT (work_id) DO UPDATE SET series_id=excluded.series_id,pins=excluded.pins",
                new Object[]{workId, id, stored.toString()});
    }
}
