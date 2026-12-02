package cn.workbench.novelwriting;

import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import android.database.sqlite.SQLiteStatement;
import org.json.JSONArray;

final class DeviceStorySandbox {
    static final int SCHEMA_VERSION = 19;
    static final String SCHEMA = "CREATE TABLE story_sandboxes (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)";

    static JSONArray read(SQLiteDatabase db, String work) throws Exception {
        // 分支祖先包含长篇正文，直接读取字符串以避开 CursorWindow 行大小限制。
        try (SQLiteStatement statement = db.compileStatement("SELECT record FROM story_sandboxes WHERE work_id=?")) {
            statement.bindString(1, work);
            return new JSONArray(statement.simpleQueryForString());
        } catch (SQLiteDoneException empty) {
            return null;
        }
    }

    static void put(SQLiteDatabase db, String work, JSONArray records) {
        db.execSQL("INSERT OR REPLACE INTO story_sandboxes (work_id,record) VALUES (?,?)", new Object[] {work, records.toString()});
    }
}
