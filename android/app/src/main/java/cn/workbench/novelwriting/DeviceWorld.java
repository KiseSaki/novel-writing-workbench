package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceWorld {
    static final int SCHEMA_VERSION = 8;
    static final String[] SCHEMA = {
        "CREATE TABLE world_entries (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), "
                + "kind TEXT NOT NULL, name TEXT NOT NULL, aliases TEXT NOT NULL, description TEXT NOT NULL)",
        "CREATE INDEX world_entries_work ON world_entries(work_id)",
        "CREATE TABLE world_references (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), "
                + "from_id TEXT REFERENCES world_entries(id), entry_id TEXT REFERENCES world_entries(id), "
                + "character_id TEXT REFERENCES characters(id), label TEXT, CHECK ((from_id IS NULL AND entry_id IS NULL "
                + "AND character_id IS NULL AND label IS NULL) OR (from_id IS NOT NULL AND label IS NOT NULL "
                + "AND (entry_id IS NULL) <> (character_id IS NULL) AND (entry_id IS NULL OR from_id <> entry_id))))",
        "CREATE INDEX world_references_work ON world_references(work_id)",
        "CREATE TABLE world_sources (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), "
                + "entry_id TEXT REFERENCES world_entries(id), chapter_id TEXT REFERENCES chapters(id), evidence TEXT, "
                + "local_revision INTEGER, local_start INTEGER, local_end INTEGER, "
                + "CHECK ((entry_id IS NULL) = (evidence IS NULL) AND (chapter_id IS NULL) = (evidence IS NULL)), "
                + "CHECK ((local_revision IS NULL) = (local_start IS NULL) AND (local_start IS NULL) = (local_end IS NULL) "
                + "AND (evidence IS NOT NULL OR local_revision IS NULL)))",
        "CREATE INDEX world_sources_work ON world_sources(work_id)",
        "CREATE INDEX world_sources_chapter ON world_sources(chapter_id)"
    };
    private static final String CHAPTER_OWNER = "SELECT v.work_id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=?";
    private final SQLiteDatabase db;
    private final DeviceCharacters anchors;

    DeviceWorld(SQLiteDatabase db) { this.db = db; this.anchors = new DeviceCharacters(db); }

    private Cursor query(String sql, String... args) { return db.rawQuery(sql, args); }
    private void run(String sql, Object... args) { db.execSQL(sql, args); }
    private String text(String sql, String... args) {
        try { return DatabaseUtils.stringForQuery(db, sql, args); }
        catch (SQLiteDoneException missing) { return null; }
    }

    private static String id(JSONObject form, String key) throws Exception {
        String id = form.getString(key);
        if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) throw new DeviceBackups.Feedback("无效的设定记录 ID。");
        return id;
    }

    private static String title(String value) throws Exception {
        if (!DeviceAnalysisProvider.validText(value, 160) || !value.equals(value.trim()) || value.matches("(?s).*[\\x00-\\x1f].*"))
            throw new DeviceBackups.Feedback("请输入有效的设定名称、别名或关系名称。");
        return value;
    }

    private void requireEndpoint(String work, String kind, String id) throws Exception {
        if (!kind.equals("entry") && !kind.equals("character")) throw new DeviceBackups.Feedback("无效的引用类型。");
        String table = kind.equals("entry") ? "world_entries" : "characters";
        if (!work.equals(text("SELECT work_id FROM " + table + " WHERE id=?", id)))
            throw new DeviceBackups.Feedback(kind.equals("entry") ? "设定不属于当前作品。" : "人物不属于当前作品。");
    }

    private boolean ownsRecord(String table, String work, String id) throws Exception {
        String owner = text("SELECT work_id FROM " + table + " WHERE id=?", id);
        if (owner != null && !work.equals(owner)) throw new DeviceBackups.Feedback("设定记录 ID 与其他作品冲突。");
        return owner != null;
    }

    private JSONObject entry(String id, String kind, String name) throws Exception {
        return new JSONObject().put("id", id).put("kind", kind).put("name", name)
                .put("aliases", new JSONArray(text("SELECT aliases FROM world_entries WHERE id=?", id)))
                .put("description", text("SELECT description FROM world_entries WHERE id=?", id));
    }

    JSONArray entries(String work, boolean snapshot) throws Exception {
        JSONArray items = new JSONArray();
        try (Cursor rows = query("SELECT id,kind,name FROM world_entries WHERE work_id=? ORDER BY " + (snapshot ? "id" : "name,id"), work)) {
            while (rows.moveToNext()) items.put(entry(rows.getString(0), rows.getString(1), rows.getString(2)));
        }
        return items;
    }

    void saveEntry(String work, JSONObject form) throws Exception {
        String id = id(form, "id");
        String kind = form.getString("kind");
        switch (kind) {
            case "place", "faction", "item", "technique", "rank", "culture", "history", "rule" -> {}
            default -> throw new DeviceBackups.Feedback("无效的设定类别。");
        }
        String name = title(form.getString("name"));
        JSONArray list = form.getJSONArray("aliases"), aliases = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < list.length(); i++) {
            String alias = title(list.getString(i));
            if (!alias.equals(name) && seen.add(alias)) aliases.put(alias);
        }
        String description = form.getString("description");
        for (int index = 0; index < description.length();) {
            int code = description.codePointAt(index);
            if (code == 0 || code >= 0xd800 && code <= 0xdfff) throw new DeviceBackups.Feedback("设定描述含有无效文字。");
            index += Character.charCount(code);
        }
        description = description.replace("\r\n", "\n").replace('\r', '\n');
        if (ownsRecord("world_entries", work, id)) run("UPDATE world_entries SET kind=?,name=?,aliases=?,description=? WHERE id=?",
                kind, name, aliases.toString(), description, id);
        else run("INSERT INTO world_entries VALUES (?,?,?,?,?,?)", id, work, kind, name, aliases.toString(), description);
    }

    JSONObject card(String work, String id) throws Exception {
        requireEndpoint(work, "entry", id);
        JSONObject card;
        try (Cursor row = query("SELECT kind,name FROM world_entries WHERE id=?", id)) {
            row.moveToFirst();
            card = entry(id, row.getString(0), row.getString(1));
        }
        JSONArray sources = new JSONArray();
        try (Cursor rows = query("SELECT s.id,c.id,c.title,c.revision,s.local_revision,s.local_start,s.local_end "
                + "FROM world_sources s JOIN chapters c ON c.id=s.chapter_id JOIN volumes v ON v.id=c.volume_id "
                + "WHERE s.work_id=? AND s.entry_id=? AND v.work_id=? ORDER BY v.ordinal,c.ordinal,"
                + "COALESCE(s.local_start,json_extract(s.evidence,'$.start')),COALESCE(s.local_end,json_extract(s.evidence,'$.end')),s.id", work, id, work)) {
            while (rows.moveToNext()) {
                String record = rows.getString(0), chapter = rows.getString(1);
                JSONObject evidence = evidence(record);
                Object location = rows.isNull(4) || rows.getLong(3) != rows.getLong(4) ? JSONObject.NULL
                        : new JSONObject().put("chapterId", chapter).put("revision", rows.getLong(4))
                            .put("start", rows.getInt(5)).put("end", rows.getInt(6));
                sources.put(new JSONObject().put("id", record).put("chapterId", chapter).put("chapterTitle", rows.getString(2))
                        .put("quote", evidence.getString("quote")).put("before", evidence.getString("before"))
                        .put("after", evidence.getString("after")).put("location", location));
            }
        }
        return card.put("sources", sources);
    }

    private static JSONObject endpoint(String entry, String character) throws Exception {
        return new JSONObject().put("kind", entry != null ? "entry" : "character").put("id", entry != null ? entry : character);
    }

    private static JSONObject reference(Cursor row) throws Exception {
        JSONObject value = new JSONObject().put("id", row.getString(0));
        return row.isNull(1) ? value.put("deleted", true) : value.put("fromId", row.getString(1))
                .put("to", endpoint(row.getString(2), row.getString(3))).put("label", row.getString(4));
    }

    JSONArray references(String work, JSONObject target) throws Exception {
        String kind = target.getString("kind"), id = id(target, "id");
        requireEndpoint(work, kind, id);
        String predicate = kind.equals("entry") ? "(from_id=? OR entry_id=?)" : "character_id=?";
        String[] args = kind.equals("entry") ? new String[]{work, id, id} : new String[]{work, id};
        JSONArray items = new JSONArray();
        try (Cursor rows = query("SELECT id,from_id,entry_id,character_id,label FROM world_references "
                + "WHERE work_id=? AND " + predicate + " ORDER BY label,id", args)) {
            while (rows.moveToNext()) {
                String from = rows.getString(1);
                boolean incoming = kind.equals("character") || !from.equals(id);
                boolean otherEntry = incoming || !rows.isNull(2);
                String other = incoming ? from : rows.getString(otherEntry ? 2 : 3);
                String table = otherEntry ? "world_entries" : "characters";
                String name = text("SELECT name FROM " + table + " WHERE work_id=? AND id=?", work, other);
                if (name != null) items.put(reference(rows).put("incoming", incoming).put("otherName", name)
                        .put("otherAliases", new JSONArray(text("SELECT aliases FROM " + table + " WHERE id=?", other))));
            }
        }
        return items;
    }

    private void writeReference(String work, String id, JSONObject value) throws Exception {
        boolean exists = ownsRecord("world_references", work, id);
        String from = null, toEntry = null, toPerson = null, label = null;
        if (value != null) {
            from = id(value, "fromId");
            JSONObject to = value.getJSONObject("to");
            String kind = to.getString("kind"), target = id(to, "id");
            requireEndpoint(work, "entry", from);
            requireEndpoint(work, kind, target);
            if (kind.equals("entry")) {
                if (from.equals(target)) throw new DeviceBackups.Feedback("条目不能引用自身。");
                toEntry = target;
            } else toPerson = target;
            label = title(value.getString("label"));
        }
        if (exists) run("UPDATE world_references SET from_id=?,entry_id=?,character_id=?,label=? WHERE id=?", from, toEntry, toPerson, label, id);
        else run("INSERT INTO world_references VALUES (?,?,?,?,?,?)", id, work, from, toEntry, toPerson, label);
    }

    void changeReference(String work, JSONObject form) throws Exception {
        switch (form.getString("action")) {
            case "save" -> {
                JSONObject reference = form.getJSONObject("reference");
                writeReference(work, id(reference, "id"), reference);
            }
            case "remove" -> {
                String id = id(form, "id");
                if (text("SELECT from_id FROM world_references WHERE work_id=? AND id=?", work, id) == null)
                    throw new DeviceBackups.Feedback("引用不属于当前作品。");
                writeReference(work, id, null);
            }
            default -> throw new IllegalArgumentException("未知设定引用操作");
        }
    }

    private JSONObject evidence(String id) throws Exception {
        String saved = text("SELECT evidence FROM world_sources WHERE id=?", id);
        return saved == null ? null : new JSONObject(saved);
    }

    private void writeSource(String work, String id, String entry, JSONObject evidence, DeviceCharacters.Selection at) throws Exception {
        boolean exists = ownsRecord("world_sources", work, id);
        String chapter = evidence == null ? null : evidence.getString("chapterId");
        String quote = evidence == null ? null : evidence.toString();
        Long revision = at == null ? null : at.revision();
        Integer start = at == null ? null : at.start(), end = at == null ? null : at.end();
        if (exists) run("UPDATE world_sources SET entry_id=?,chapter_id=?,evidence=?,local_revision=?,local_start=?,local_end=? WHERE id=?",
                entry, chapter, quote, revision, start, end, id);
        else run("INSERT INTO world_sources VALUES (?,?,?,?,?,?,?,?)", id, work, entry, chapter, quote, revision, start, end);
    }

    void changeSource(String work, JSONObject form) throws Exception {
        String entry = id(form, "entryId"), action = form.getString("action");
        requireEndpoint(work, "entry", entry);
        boolean register = action.equals("register");
        String id = register ? UUID.randomUUID().toString() : id(form, "id");
        String priorChapter = register ? null : text("SELECT chapter_id FROM world_sources WHERE work_id=? AND entry_id=? AND id=?", work, entry, id);
        if (!register && priorChapter == null) throw new DeviceBackups.Feedback("出处不属于当前设定。");
        if (action.equals("remove")) { writeSource(work, id, null, null, null); return; }
        if (!register && !action.equals("reselect")) throw new IllegalArgumentException("未知设定出处操作");
        JSONObject selection = form.getJSONObject("selection");
        String chapter = id(selection, "chapterId");
        if (priorChapter != null && !priorChapter.equals(chapter)) throw new DeviceBackups.Feedback("请在原出处章节重选。");
        if (!work.equals(text(CHAPTER_OWNER, chapter))) throw new DeviceBackups.Feedback("出处章节不属于当前作品。");
        for (String edge : new String[]{"start", "end"}) {
            if (!(selection.opt(edge) instanceof Number value) || value.doubleValue() != value.intValue())
                throw new DeviceBackups.Feedback("请选择完整且非空的原文。");
        }
        DeviceCharacters.Chapter saved = anchors.chapter(chapter);
        DeviceCharacters.Selection at = DeviceCharacters.select(saved, selection);
        if (register && text("SELECT id FROM world_sources WHERE work_id=? AND entry_id=? AND chapter_id=? AND "
                + "local_revision=? AND local_start=? AND local_end=? LIMIT 1", work, entry, chapter,
                Long.toString(at.revision()), Integer.toString(at.start()), Integer.toString(at.end())) != null) return;
        writeSource(work, id, entry, DeviceCharacters.capture(chapter, saved.body(), at, saved.digest()), at);
    }

    void revised(String chapterId, String previous, String body, long revision) throws Exception {
        ArrayList<String> ids = new ArrayList<>();
        try (Cursor rows = query("SELECT id FROM world_sources WHERE chapter_id=?", chapterId)) {
            while (rows.moveToNext()) ids.add(rows.getString(0));
        }
        if (ids.isEmpty()) return;
        DeviceCharacters.Chapter revised = new DeviceCharacters.Chapter(body, revision + 1, DeviceCharacters.hash(body));
        for (String id : ids) {
            JSONObject evidence = evidence(id);
            DeviceCharacters.Selection location = null;
            if (revised.digest().equals(evidence.optString("bodyHash"))) {
                // 仅在作者确认的整稿回归时，无需连续的本机选区即可恢复位置。
                location = DeviceCharacters.receive(revised, evidence, null);
            } else try (Cursor row = query("SELECT local_start,local_end FROM world_sources WHERE id=? AND local_revision=?", id, Long.toString(revision))) {
                if (row.moveToFirst()) {
                    int start = row.getInt(0), end = row.getInt(1);
                    String quote = evidence.getString("quote");
                    int projected = end - start == quote.length() && previous.startsWith(quote, start)
                            ? CharacterAnchor.project(previous, body, start, end) : -1;
                    if (projected >= 0) location = new DeviceCharacters.Selection(revised.revision(), projected, projected + end - start);
                }
            }
            run("UPDATE world_sources SET local_revision=?,local_start=?,local_end=? WHERE id=?",
                    location == null ? null : location.revision(), location == null ? null : location.start(), location == null ? null : location.end(), id);
        }
    }

    JSONObject snapshot(String work) throws Exception {
        JSONArray entries = entries(work, true), references = new JSONArray(), sources = new JSONArray();
        try (Cursor rows = query("SELECT id,from_id,entry_id,character_id,label FROM world_references WHERE work_id=? ORDER BY id", work)) {
            while (rows.moveToNext()) references.put(reference(rows));
        }
        try (Cursor rows = query("SELECT id,entry_id FROM world_sources WHERE work_id=? ORDER BY id", work)) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                JSONObject record = new JSONObject().put("id", id);
                sources.put(rows.isNull(1) ? record.put("deleted", true) : record.put("entryId", rows.getString(1)).put("evidence", evidence(id)));
            }
        }
        return entries.length() + sources.length() + references.length() == 0 ? null
                : new JSONObject().put("entries", entries).put("references", references).put("sources", sources);
    }

    void apply(String work, JSONObject incoming, DeviceCharacters.ChapterSources originals) throws Exception {
        JSONArray entries = incoming.getJSONArray("entries"), references = incoming.getJSONArray("references"), sources = incoming.getJSONArray("sources");
        for (int i = 0; i < entries.length(); i++) saveEntry(work, entries.getJSONObject(i));
        for (int i = 0; i < references.length(); i++) {
            JSONObject reference = references.getJSONObject(i);
            writeReference(work, id(reference, "id"), reference.optBoolean("deleted") ? null : reference);
        }
        HashMap<String, DeviceCharacters.Chapter> chapters = new HashMap<>();
        for (int i = 0; i < sources.length(); i++) {
            JSONObject source = sources.getJSONObject(i);
            String id = id(source, "id");
            if (source.optBoolean("deleted")) { writeSource(work, id, null, null, null); continue; }
            String entry = id(source, "entryId");
            requireEndpoint(work, "entry", entry);
            JSONObject evidence = source.getJSONObject("evidence");
            String chapterId = evidence.getString("chapterId");
            if (!work.equals(text(CHAPTER_OWNER, chapterId))) throw new DeviceBackups.Feedback("出处章节不属于当前作品。");
            if (entry.equals(text("SELECT entry_id FROM world_sources WHERE work_id=? AND id=?", work, id))
                    && evidence.toString().equals(evidence(id).toString())) continue;
            DeviceCharacters.Chapter chapter = chapters.get(chapterId);
            if (chapter == null) { chapter = anchors.chapter(chapterId); chapters.put(chapterId, chapter); }
            writeSource(work, id, entry, evidence, DeviceCharacters.receive(chapter, evidence, originals));
        }
    }
}
