package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Objects;
import java.util.TreeSet;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DevicePlanning {
    static final int SCHEMA_VERSION = 11;
    static final String OTHER_OWNER = "同一灵感已归入本机另一部作品。已暂停同步，请先在灵感收集箱核对归属。";
    static final String[] SCHEMA = {
        "CREATE TABLE work_plans (work_id TEXT PRIMARY KEY NOT NULL REFERENCES works(id), pitch TEXT NOT NULL, genre TEXT NOT NULL, theme TEXT NOT NULL, synopsis TEXT NOT NULL, selling_points TEXT NOT NULL)",
        "CREATE TABLE ideas (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL CHECK(body<>''), work_id TEXT REFERENCES works(id), chapter_id TEXT REFERENCES chapters(id), character_id TEXT REFERENCES characters(id), created_at INTEGER NOT NULL, CHECK(work_id IS NOT NULL OR (chapter_id IS NULL AND character_id IS NULL)))",
        "CREATE INDEX ideas_work ON ideas(work_id, created_at)",
        "CREATE TABLE idea_departures (work_id TEXT NOT NULL REFERENCES works(id), idea_id TEXT NOT NULL, PRIMARY KEY(work_id, idea_id))",
        "CREATE TABLE scenes (id TEXT PRIMARY KEY NOT NULL, chapter_id TEXT NOT NULL REFERENCES chapters(id), title TEXT NOT NULL, place TEXT NOT NULL, viewpoint TEXT NOT NULL, goal TEXT NOT NULL, conflict TEXT NOT NULL, outcome TEXT NOT NULL, ordinal INTEGER NOT NULL)",
        "CREATE INDEX scenes_chapter ON scenes(chapter_id, ordinal)",
        "CREATE TABLE scene_characters (scene_id TEXT NOT NULL REFERENCES scenes(id), character_id TEXT NOT NULL REFERENCES characters(id), PRIMARY KEY(scene_id, character_id))",
        "CREATE TABLE scene_sources (scene_id TEXT PRIMARY KEY NOT NULL REFERENCES scenes(id), evidence TEXT NOT NULL, local_revision INTEGER, local_start INTEGER, local_end INTEGER, CHECK((local_revision IS NULL)=(local_start IS NULL) AND (local_start IS NULL)=(local_end IS NULL)))",
        "CREATE TABLE chapter_progress (chapter_id TEXT PRIMARY KEY NOT NULL REFERENCES chapters(id), status TEXT NOT NULL CHECK(status IN ('draft','revising','done')))"
    };
    private static final String[] PLAN = {"pitch", "genre", "theme", "synopsis", "sellingPoints"};
    private static final String[] SCENE = {"title", "place", "viewpoint", "goal", "conflict", "outcome"};
    private static final String OWNED = " FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=? AND v.work_id=?";
    private final SQLiteDatabase db;

    DevicePlanning(SQLiteDatabase db) { this.db = db; }

    private static Object nil(String value) { return value == null ? JSONObject.NULL : value; }
    private static String optional(JSONObject value, String key) { return value.isNull(key) ? null : value.optString(key); }
    private Cursor query(String sql, String... args) { return db.rawQuery(sql, args); }
    private void run(String sql, Object... args) { db.execSQL(sql, args); }
    private String text(String sql, String... args) {
        try (Cursor row = query(sql, args)) { return row.moveToFirst() ? row.getString(0) : null; }
    }

    private static String id(String value) {
        if (!UUID.fromString(value).toString().equals(value)) throw new IllegalArgumentException("资料 ID 无效。");
        return value;
    }

    private static String prose(JSONObject input, String key) throws Exception {
        String value = input.getString(key).replace("\r\n", "\n").replace('\r', '\n');
        for (int index = 0; index < value.length();) {
            int code = value.codePointAt(index);
            if (code == 0 || code >= 0xd800 && code <= 0xdfff) throw new DeviceBackups.Feedback("资料含有无效文字。");
            index += Character.charCount(code);
        }
        return value;
    }

    private void requireWork(String work) throws Exception {
        if (text("SELECT id FROM works WHERE id=?", work) == null) throw new DeviceBackups.Feedback("作品不存在。");
    }

    private void requirePerson(String work, String person) throws Exception {
        if (text("SELECT id FROM characters WHERE work_id=? AND id=?", work, person) == null)
            throw new DeviceBackups.Feedback("人物不属于当前作品。");
    }

    private DeviceCharacters.Chapter chapter(String work, String chapter) throws Exception {
        try (Cursor row = query("SELECT c.body,c.revision" + OWNED, chapter, work)) {
            if (!row.moveToFirst()) throw new DeviceBackups.Feedback("章节不属于当前作品。");
            return new DeviceCharacters.Chapter(row.getString(0), row.getLong(1), DeviceCharacters.hash(row.getString(0)));
        }
    }

    JSONObject ideas(String work) throws Exception {
        if (work != null) requireWork(work);
        JSONArray items = new JSONArray();
        String sql = "SELECT id,body,chapter_id,character_id FROM ideas WHERE work_id ";
        try (Cursor rows = work == null ? query(sql + "IS NULL ORDER BY created_at DESC,id") : query(sql + "=? ORDER BY created_at DESC,id", work)) {
            while (rows.moveToNext()) items.put(idea(rows).put("workId", nil(work)));
        }
        return new JSONObject().put("ideas", items);
    }

    private static JSONObject idea(Cursor row) throws Exception {
        return new JSONObject().put("id", row.getString(0)).put("body", row.getString(1))
                .put("chapterId", nil(row.getString(2))).put("characterId", nil(row.getString(3)));
    }

    void saveIdea(JSONObject value, String work, boolean fromSync) throws Exception {
        String id = id(value.getString("id")), body = prose(value, "body");
        if (!fromSync) body = DeviceAnalysisProvider.trimText(body);
        String chapter = optional(value, "chapterId"), person = optional(value, "characterId");
        if (body.isEmpty()) throw new DeviceBackups.Feedback("请写下灵感原记。");
        if (work != null) {
            requireWork(work);
            if (chapter != null && text("SELECT c.id" + OWNED, chapter, work) == null)
                throw new DeviceBackups.Feedback("章节不属于当前作品。");
            if (person != null) requirePerson(work, person);
        } else if (chapter != null || person != null) throw new DeviceBackups.Feedback("请先选择作品。");
        String previous = text("SELECT work_id FROM ideas WHERE id=?", id);
        if (previous != null && !previous.equals(work)) {
            if (fromSync) throw new DeviceBackups.Feedback(OTHER_OWNER);
            run("INSERT OR IGNORE INTO idea_departures VALUES (?,?)", previous, id);
        }
        if (work != null) run("DELETE FROM idea_departures WHERE work_id=? AND idea_id=?", work, id);
        run("INSERT OR IGNORE INTO ideas VALUES (?,?,?,?,?,?)",
                id, body, work, chapter, person, fromSync ? value.getLong("createdAt") : System.currentTimeMillis());
        run("UPDATE ideas SET body=?,work_id=?,chapter_id=?,character_id=? WHERE id=?", body, work, chapter, person, id);
        if (fromSync) run("UPDATE ideas SET created_at=? WHERE id=?", value.getLong("createdAt"), id);
    }

    JSONObject plan(String work, boolean defaults) throws Exception {
        if (defaults) requireWork(work);
        try (Cursor row = query("SELECT pitch,genre,theme,synopsis,selling_points FROM work_plans WHERE work_id=?", work)) {
            boolean saved = row.moveToFirst();
            if (!saved && !defaults) return null;
            JSONObject result = new JSONObject();
            for (int i = 0; i < PLAN.length; i++) result.put(PLAN[i], saved ? row.getString(i) : "");
            return result;
        }
    }

    void savePlan(String work, JSONObject value) throws Exception {
        requireWork(work);
        Object[] values = new Object[PLAN.length + 1];
        values[0] = work;
        for (int i = 0; i < PLAN.length; i++) values[i + 1] = prose(value, PLAN[i]);
        run("INSERT OR REPLACE INTO work_plans VALUES (?,?,?,?,?,?)", values);
    }

    JSONArray cards(String chapter, DeviceCharacters.Chapter body, boolean syncing) throws Exception {
        JSONArray cards = new JSONArray();
        try (Cursor rows = query("SELECT id,title,place,viewpoint,goal,conflict,outcome FROM scenes WHERE chapter_id=? ORDER BY ordinal,id", chapter)) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                JSONObject card = new JSONObject().put("id", id);
                if (syncing) card.put("chapterId", chapter);
                for (int i = 0; i < SCENE.length; i++) card.put(SCENE[i], rows.getString(i + 1));
                JSONArray people = new JSONArray();
                try (Cursor cast = query("SELECT character_id FROM scene_characters WHERE scene_id=? ORDER BY character_id", id)) {
                    while (cast.moveToNext()) people.put(cast.getString(0));
                }
                card.put("characterIds", people);
                Object source = JSONObject.NULL;
                try (Cursor row = query("SELECT evidence,local_revision,local_start,local_end FROM scene_sources WHERE scene_id=?", id)) {
                    if (row.moveToFirst()) {
                        JSONObject evidence = new JSONObject(row.getString(0));
                        if (syncing) source = evidence;
                        else {
                            String quote = evidence.getString("quote");
                            int start = row.getInt(2), end = row.getInt(3);
                            boolean located = !row.isNull(1) && row.getLong(1) == body.revision() && start >= 0 && end <= body.body().length()
                                    && end - start == quote.length() && body.body().startsWith(quote, start);
                            Object location = located ? new JSONObject().put("chapterId", chapter).put("revision", body.revision())
                                    .put("start", start).put("end", end) : JSONObject.NULL;
                            source = new JSONObject().put("quote", quote).put("location", location);
                        }
                    }
                }
                cards.put(card.put(syncing ? "evidence" : "source", source));
            }
        }
        return cards;
    }

    JSONArray scenes(String work, String chapter) throws Exception { return cards(chapter, chapter(work, chapter), false); }

    void saveScene(String work, String chapterId, JSONObject value, Integer ordinal) throws Exception {
        String id = id(value.getString("id"));
        DeviceCharacters.Chapter chapter = chapter(work, chapterId);
        String prior = text("SELECT chapter_id FROM scenes WHERE id=?", id);
        if (prior != null && !prior.equals(chapterId)) throw new DeviceBackups.Feedback("场景不属于当前章节。");
        Object[] values = new Object[SCENE.length + 3];
        values[0] = id;
        values[1] = chapterId;
        for (int i = 0; i < SCENE.length; i++) values[i + 2] = prose(value, SCENE[i]);
        String title = DeviceAnalysisProvider.trimText((String) values[2]);
        if (!DeviceAnalysisProvider.title(title)) throw new DeviceBackups.Feedback("请输入有效的场景标题。");
        values[2] = title;
        values[8] = ordinal == null ? text("SELECT COALESCE(MAX(ordinal)+1,0) FROM scenes WHERE chapter_id=?", chapterId) : ordinal;
        TreeSet<String> people = new TreeSet<>();
        JSONArray cast = value.getJSONArray("characterIds");
        for (int i = 0; i < cast.length(); i++) people.add(cast.getString(i));
        for (String person : people) requirePerson(work, person);
        JSONObject selection = value.optJSONObject("selection");
        if (selection != null && !chapterId.equals(selection.getString("chapterId")))
            throw new DeviceBackups.Feedback("请在场景所属章节选择正文。");
        DeviceCharacters.Selection at = selection == null ? null : DeviceCharacters.select(chapter, selection);
        run("INSERT OR IGNORE INTO scenes VALUES (?,?,?,?,?,?,?,?,?)", values);
        run("UPDATE scenes SET title=?,place=?,viewpoint=?,goal=?,conflict=?,outcome=?,ordinal=COALESCE(?,ordinal) WHERE id=?",
                values[2], values[3], values[4], values[5], values[6], values[7], ordinal, id);
        run("DELETE FROM scene_characters WHERE scene_id=?", id);
        for (String person : people) run("INSERT INTO scene_characters VALUES (?,?)", id, person);
        if (at != null) putSource(id, DeviceCharacters.capture(chapterId, chapter.body(), at, chapter.digest()), at);
    }

    void moveScene(String work, String chapterId, String id, int delta) throws Exception {
        chapter(work, chapterId);
        ArrayList<String> order = new ArrayList<>();
        try (Cursor rows = query("SELECT id FROM scenes WHERE chapter_id=? ORDER BY ordinal,id", chapterId)) {
            while (rows.moveToNext()) order.add(rows.getString(0));
        }
        int index = order.indexOf(id), target = index + delta;
        if (index < 0 || Math.abs(delta) != 1 || target < 0 || target >= order.size()) return;
        java.util.Collections.swap(order, index, target);
        for (int i = 0; i < order.size(); i++) run("UPDATE scenes SET ordinal=? WHERE id=?", i, order.get(i));
    }

    void status(String work, String chapter, String status) throws Exception {
        if (!("draft".equals(status) || "revising".equals(status) || "done".equals(status)) || text("SELECT c.id" + OWNED, chapter, work) == null)
            throw new DeviceBackups.Feedback("章节或写作状态无效。");
        run("INSERT OR REPLACE INTO chapter_progress VALUES (?,?)", chapter, status);
    }

    private void putSource(String id, JSONObject evidence, DeviceCharacters.Selection at) {
        run("INSERT OR REPLACE INTO scene_sources VALUES (?,?,?,?,?)", id, evidence.toString(),
                at == null ? null : at.revision(), at == null ? null : at.start(), at == null ? null : at.end());
    }

    void revised(String chapterId, String previous, String body, long revision) throws Exception {
        DeviceCharacters.Chapter revised = new DeviceCharacters.Chapter(body, revision + 1, DeviceCharacters.hash(body));
        try (Cursor rows = query("SELECT s.scene_id,s.evidence,s.local_revision,s.local_start,s.local_end FROM scene_sources s " +
                "JOIN scenes c ON c.id=s.scene_id WHERE c.chapter_id=?", chapterId)) {
            while (rows.moveToNext()) {
                JSONObject evidence = new JSONObject(rows.getString(1));
                DeviceCharacters.Selection at = null;
                if (revised.digest().equals(evidence.optString("bodyHash"))) at = DeviceCharacters.receive(revised, evidence, null);
                else if (!rows.isNull(2) && rows.getLong(2) == revision) {
                    int start = rows.getInt(3), end = rows.getInt(4);
                    int located = CharacterAnchor.project(previous, body, start, end);
                    if (located >= 0) at = new DeviceCharacters.Selection(revised.revision(), located, located + end - start);
                } else continue;
                putSource(rows.getString(0), evidence, at);
            }
        }
    }

    JSONObject snapshot(String work) throws Exception {
        JSONObject plan = plan(work, false);
        JSONArray ideas = new JSONArray(), scenes = new JSONArray(), progress = new JSONArray();
        try (Cursor rows = query("SELECT id,body,chapter_id,character_id,created_at FROM ideas WHERE work_id=? UNION ALL " +
                "SELECT idea_id,NULL,NULL,NULL,NULL FROM idea_departures WHERE work_id=? ORDER BY id", work, work)) {
            while (rows.moveToNext()) ideas.put(rows.isNull(1) ? new JSONObject().put("id", rows.getString(0)).put("deleted", true)
                    : idea(rows).put("createdAt", rows.getLong(4)));
        }
        try (Cursor rows = query("SELECT c.id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? " +
                "AND EXISTS (SELECT 1 FROM scenes s WHERE s.chapter_id=c.id) ORDER BY v.ordinal,c.ordinal", work)) {
            while (rows.moveToNext()) {
                JSONArray items = cards(rows.getString(0), null, true);
                for (int i = 0; i < items.length(); i++) scenes.put(items.get(i));
            }
        }
        try (Cursor rows = query("SELECT p.chapter_id,p.status FROM chapter_progress p JOIN chapters c ON c.id=p.chapter_id " +
                "JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? ORDER BY p.chapter_id", work)) {
            while (rows.moveToNext()) progress.put(new JSONObject().put("chapterId", rows.getString(0)).put("status", rows.getString(1)));
        }
        if (plan == null && ideas.length() == 0 && scenes.length() == 0 && progress.length() == 0) return null;
        return new JSONObject().put("plan", plan == null ? JSONObject.NULL : plan).put("ideas", ideas).put("scenes", scenes).put("progress", progress);
    }

    boolean hasOtherOwner(String work, JSONArray ids) throws Exception {
        for (int i = 0; i < ids.length(); i++) {
            if (text("SELECT id FROM ideas WHERE id=? AND work_id<>?", ids.getString(i), work) != null) return true;
        }
        return false;
    }

    void apply(String work, JSONObject planning, DeviceCharacters.ChapterSources originals) throws Exception {
        JSONObject plan = planning.optJSONObject("plan");
        if (plan != null) savePlan(work, plan);
        JSONArray ideas = planning.getJSONArray("ideas");
        for (int i = 0; i < ideas.length(); i++) {
            JSONObject idea = ideas.getJSONObject(i);
            if (idea.optBoolean("deleted")) {
                String id = idea.getString("id");
                run("DELETE FROM ideas WHERE id=? AND work_id=?", id, work);
                run("INSERT OR IGNORE INTO idea_departures VALUES (?,?)", work, id);
            } else saveIdea(idea, work, true);
        }
        JSONArray scenes = planning.getJSONArray("scenes");
        var ordinals = new LinkedHashMap<String, Integer>();
        for (int i = 0; i < scenes.length(); i++) {
            JSONObject scene = scenes.getJSONObject(i);
            String id = scene.getString("id"), chapterId = scene.getString("chapterId");
            Integer previous = ordinals.get(chapterId);
            int ordinal = previous == null ? 0 : previous;
            if (ordinal == 0) run("UPDATE scenes SET ordinal=ordinal+? WHERE chapter_id=?", scenes.length(), chapterId);
            ordinals.put(chapterId, ordinal + 1);
            run("UPDATE scenes SET chapter_id=?,ordinal=? WHERE id=? AND chapter_id<>? AND chapter_id IN ("
                    + "SELECT c.id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=?)",
                    chapterId, ordinal, id, chapterId, work);
            saveScene(work, chapterId, scene, ordinal);
            JSONObject evidence = scene.optJSONObject("evidence");
            if (evidence == null) run("DELETE FROM scene_sources WHERE scene_id=?", id);
            else {
                if (!chapterId.equals(evidence.getString("chapterId"))) throw new DeviceBackups.Feedback("原文不属于场景章节。");
                DeviceCharacters.Selection at = DeviceCharacters.receive(chapter(work, chapterId), evidence, originals);
                if (at != null || !Objects.equals(evidence.toString(), text("SELECT evidence FROM scene_sources WHERE scene_id=?", id)))
                    putSource(id, evidence, at);
            }
        }
        JSONArray progress = planning.getJSONArray("progress");
        for (int i = 0; i < progress.length(); i++) {
            JSONObject item = progress.getJSONObject(i);
            status(work, item.getString("chapterId"), item.getString("status"));
        }
    }
}
