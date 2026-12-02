package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceCharacters {
    static final String[] SCHEMA = {
        "CREATE TABLE characters (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), name TEXT NOT NULL, aliases TEXT NOT NULL, notes TEXT NOT NULL, details TEXT)",
        "CREATE INDEX characters_work ON characters(work_id)",
        "CREATE TABLE character_occurrences (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id), "
                + "character_id TEXT REFERENCES characters(id), chapter_id TEXT REFERENCES chapters(id), kind TEXT, source TEXT, evidence TEXT, "
                + "local_revision INTEGER, local_start INTEGER, local_end INTEGER, "
                + "CHECK ((character_id IS NULL) = (evidence IS NULL) AND (chapter_id IS NULL) = (evidence IS NULL) "
                + "AND (kind IS NULL) = (evidence IS NULL) AND (source IS NULL) = (evidence IS NULL)), "
                + "CHECK (kind IN ('mention','appearance') AND source IN ('manual','analysis')), "
                + "CHECK ((local_revision IS NULL) = (local_start IS NULL) AND (local_start IS NULL) = (local_end IS NULL) "
                + "AND (evidence IS NOT NULL OR local_revision IS NULL)))",
        "CREATE INDEX character_occurrences_work ON character_occurrences(work_id)",
        "CREATE INDEX character_occurrences_person ON character_occurrences(character_id)",
        "CREATE INDEX character_occurrences_chapter ON character_occurrences(chapter_id)"
    };

    private static final String OWNER = "SELECT v.work_id FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE c.id=?";
    private static final String SCOPE_ERROR = "远端人物或记录 ID 与其他作品冲突。已暂停同步，本机稿保持原样。";
    private final SQLiteDatabase db;

    record Selection(long revision, int start, int end) {}
    record Chapter(String body, long revision, String digest) {}
    private record OrderedOccurrence(String id, int volume, int chapter, long start, long end, JSONObject value) {}
    private record LocalOccurrence(String id, int start, int end, boolean original) {}
    private record SavedOccurrence(String id, String work, String chapter, int start, int end) {}

    static final class ChapterSources {
        private final String work;
        private final Map<String, Set<String>> bodies = new HashMap<>();
        private final Map<String, Map<String, String>> digests = new HashMap<>();
        private DeviceChapterFlow.RetainedSources retained;

        ChapterSources(String work) { this.work = work; }

        void useRetained(JSONObject snapshot) throws Exception {
            if (work.equals(snapshot.getString("id"))) retained = new DeviceChapterFlow.RetainedSources(snapshot);
        }

        void add(String chapter, String body) {
            bodies.computeIfAbsent(chapter, ignored -> new HashSet<>()).add(body);
        }

        void add(JSONObject snapshot) {
            if (snapshot == null || !work.equals(snapshot.optString("id"))) return;
            JSONArray volumes = snapshot.optJSONArray("volumes");
            if (volumes == null) return;
            for (int v = 0; v < volumes.length(); v++) {
                JSONObject volume = volumes.optJSONObject(v);
                JSONArray chapters = volume == null ? null : volume.optJSONArray("chapters");
                if (chapters == null) continue;
                for (int c = 0; c < chapters.length(); c++) {
                    JSONObject chapter = chapters.optJSONObject(c);
                    if (chapter != null && chapter.opt("body") instanceof String body) {
                        add(chapter.optString("id"), body);
                    }
                }
            }
        }

        void addStored(String value) {
            if (value == null) return;
            try { add(new JSONObject(value)); }
            catch (org.json.JSONException invalid) {
                // 无法核对的共同稿不能用作出处原版。
            }
        }

        String find(String chapter, String digest) throws Exception {
            Map<String, String> versions = digests.get(chapter);
            if (versions == null) {
                versions = new HashMap<>();
                Set<String> available = bodies.get(chapter);
                if (available != null) for (String body : available) versions.put(hash(body), body);
                digests.put(chapter, versions);
            }
            return versions.get(digest);
        }
    }

    DeviceCharacters(SQLiteDatabase db) { this.db = db; }

    private Cursor query(String sql, String... args) { return db.rawQuery(sql, args); }

    private String text(String sql, String... args) {
        try { return DatabaseUtils.stringForQuery(db, sql, args); }
        catch (SQLiteDoneException missing) { return null; }
    }

    private void run(String sql, Object... args) { db.execSQL(sql, args); }

    private JSONObject profile(String id, String name) throws Exception {
        String details = text("SELECT details FROM characters WHERE id=?", id);
        return new JSONObject().put("id", id).put("name", name)
                .put("aliases", new JSONArray(text("SELECT aliases FROM characters WHERE id=?", id)))
                .put("notes", text("SELECT notes FROM characters WHERE id=?", id))
                .put("details", details == null ? null : new JSONObject(details));
    }

    private String person(String work, String id) throws Exception {
        String name = text("SELECT name FROM characters WHERE work_id=? AND id=?", work, id);
        if (name == null) throw new DeviceBackups.Feedback("人物不属于当前作品。");
        return name;
    }

    JSONArray people(String work, boolean snapshot) throws Exception {
        JSONArray result = new JSONArray();
        try (Cursor rows = query("SELECT id,name FROM characters WHERE work_id=? ORDER BY " + (snapshot ? "id" : "name,id"), work)) {
            while (rows.moveToNext()) result.put(profile(rows.getString(0), rows.getString(1)));
        }
        return result;
    }

    JSONArray analysisPeople(String work, String body) throws Exception {
        JSONArray selected = new JSONArray();
        try (Cursor rows = query("SELECT id,name FROM characters WHERE work_id=? ORDER BY id", work)) {
            while (rows.moveToNext()) {
                String name = rows.getString(1);
                JSONArray aliases = new JSONArray(text("SELECT aliases FROM characters WHERE id=?", rows.getString(0)));
                boolean used = !name.isEmpty() && body.contains(name);
                for (int n = 0; n < aliases.length() && !used; n++) {
                    String alias = aliases.getString(n);
                    used = !alias.isEmpty() && body.contains(alias);
                }
                if (used) selected.put(new JSONObject().put("name", name).put("aliases", aliases));
            }
        }
        return selected;
    }

    private JSONObject evidence(String id) throws Exception {
        String value = text("SELECT evidence FROM character_occurrences WHERE id=?", id);
        return value == null ? null : new JSONObject(value);
    }

    JSONObject card(String work, String id) throws Exception {
        JSONObject card = profile(id, person(work, id));
        if (!card.has("details")) card.put("details", new JSONObject());
        ArrayList<OrderedOccurrence> ordered = new ArrayList<>();
        try (Cursor rows = query("SELECT o.id,o.kind,c.id,c.title,c.revision,o.local_revision,o.local_start,o.local_end,v.ordinal,c.ordinal "
                + "FROM character_occurrences o JOIN chapters c ON c.id=o.chapter_id JOIN volumes v ON v.id=c.volume_id "
                + "WHERE o.work_id=? AND o.character_id=? AND v.work_id=?", work, id, work)) {
            while (rows.moveToNext()) {
                String recordId = rows.getString(0);
                String chapterId = rows.getString(2);
                JSONObject source = evidence(recordId);
                Object location = rows.isNull(5) || rows.getLong(4) != rows.getLong(5) ? JSONObject.NULL
                        : new JSONObject().put("chapterId", chapterId).put("revision", rows.getLong(5))
                            .put("start", rows.getInt(6)).put("end", rows.getInt(7));
                JSONObject item = new JSONObject().put("id", recordId).put("kind", rows.getString(1))
                        .put("chapterId", chapterId).put("chapterTitle", rows.getString(3)).put("quote", source.getString("quote"))
                        .put("before", source.getString("before")).put("after", source.getString("after")).put("location", location);
                String digest = source.optString("bodyHash");
                long sourceStart = source.optLong("start", -1);
                if ("appearance".equals(rows.getString(1)) && chapterId.equals(source.optString("chapterId"))
                        && digest.matches("[0-9a-f]{64}") && sourceStart >= 0)
                    item.put("originalOrder", new JSONObject().put("bodyHash", digest).put("start", sourceStart));
                ordered.add(new OrderedOccurrence(recordId, rows.getInt(8), rows.getInt(9),
                        rows.isNull(6) ? source.getLong("start") : rows.getInt(6),
                        rows.isNull(7) ? source.getLong("end") : rows.getInt(7), item));
            }
        }
        ordered.sort(Comparator.comparingInt(OrderedOccurrence::volume).thenComparingInt(OrderedOccurrence::chapter)
                .thenComparingLong(OrderedOccurrence::start).thenComparingLong(OrderedOccurrence::end).thenComparing(OrderedOccurrence::id));
        JSONArray records = new JSONArray();
        for (OrderedOccurrence item : ordered) records.put(item.value);
        return card.put("occurrences", records);
    }

    private void writePerson(String work, String id, JSONObject profile, boolean exists) throws Exception {
        String name = profile.getString("name");
        String aliases = profile.getJSONArray("aliases").toString();
        String notes = profile.getString("notes");
        JSONObject details = profile.optJSONObject("details");
        String fields = details == null ? null : details.toString();
        if (exists) run("UPDATE characters SET name=?,aliases=?,notes=?,details=COALESCE(?,details) WHERE work_id=? AND id=?",
                name, aliases, notes, fields, work, id);
        else run("INSERT INTO characters VALUES (?,?,?,?,?,?)", id, work, name, aliases, notes, fields);
    }

    String save(String work, JSONObject input) throws Exception {
        String id = input.optString("id", "");
        boolean exists = !id.isEmpty();
        if (exists) person(work, id);
        else id = UUID.randomUUID().toString();
        writePerson(work, id, input, exists);
        return id;
    }

    Chapter chapter(String id) throws Exception {
        String body = text("SELECT body FROM chapters WHERE id=?", id);
        long revision = DatabaseUtils.longForQuery(db, "SELECT revision FROM chapters WHERE id=?", new String[]{id});
        return new Chapter(body, revision, hash(body));
    }

    static String hash(String body) throws Exception {
        byte[] bytes = MessageDigest.getInstance("SHA-256").digest(body.getBytes(StandardCharsets.UTF_8));
        char[] digits = "0123456789abcdef".toCharArray();
        StringBuilder digest = new StringBuilder(64);
        for (byte b : bytes) digest.append(digits[(b & 0xff) >>> 4]).append(digits[b & 15]);
        return digest.toString();
    }

    static boolean boundary(String body, int offset) {
        return offset >= 0 && offset <= body.length()
                && (offset == 0 || offset == body.length()
                    || !Character.isHighSurrogate(body.charAt(offset - 1)) || !Character.isLowSurrogate(body.charAt(offset)));
    }

    static JSONObject capture(String chapterId, String body, Selection at, String digest) throws Exception {
        int left = Math.max(0, at.start - 32);
        int right = Math.min(body.length(), at.end + 32);
        String quote = body.substring(at.start, at.end);
        return new JSONObject().put("chapterId", chapterId).put("start", at.start).put("end", at.end)
                .put("quote", quote).put("before", body.substring(boundary(body, left) ? left : left + 1, at.start))
                .put("after", body.substring(at.end, boundary(body, right) ? right : right - 1)).put("bodyHash", digest)
                .put("unique", digest != null && uniqueOffset(body, quote) == at.start);
    }

    static Selection select(Chapter chapter, JSONObject input) throws Exception {
        if (chapter.revision != input.getLong("revision")) {
            throw new DeviceBackups.Feedback("章节正文已更新，请重读后重新选择原句。");
        }
        int start = input.getInt("start");
        int end = input.getInt("end");
        if (start >= end || !boundary(chapter.body, start) || !boundary(chapter.body, end)
                || chapter.body.substring(start, end).trim().isEmpty()) {
            throw new DeviceBackups.Feedback("请选择完整且非空的原文。");
        }
        return new Selection(chapter.revision, start, end);
    }

    static boolean atContext(String body, int offset, String quote, String before, String after) {
        int end = offset + quote.length();
        return before.length() <= offset && body.startsWith(before, offset - before.length())
                && body.startsWith(after, end);
    }

    static int uniqueOffset(String body, String quote) {
        int found = -1;
        for (int start = body.indexOf(quote); start >= 0; start = body.indexOf(quote, start + 1)) {
            if (!boundary(body, start) || !boundary(body, start + quote.length())) continue;
            if (found >= 0) return -1;
            found = start;
        }
        return found;
    }

    static Selection receive(Chapter chapter, JSONObject evidence, ChapterSources originals) throws Exception {
        String body = chapter.body;
        String quote = evidence.getString("quote");
        String before = evidence.getString("before");
        String after = evidence.getString("after");
        if (evidence.isNull("bodyHash") || evidence.optBoolean("pending")) return null;
        String digest = evidence.getString("bodyHash");
        boolean exact = chapter.digest.equals(digest);
        if (!exact && (!evidence.getBoolean("unique") || originals == null)) return null;
        String chapterId = evidence.getString("chapterId");
        String previous = exact ? body : originals.find(chapterId, digest);
        if (evidence.getLong("end") > Integer.MAX_VALUE) return null;
        int start = evidence.getInt("start");
        int end = evidence.getInt("end");
        if (start < 0 || end - start != quote.length()) return null;
        int located = -1;
        if (previous != null && end <= previous.length() && boundary(previous, start) && boundary(previous, end) &&
                previous.startsWith(quote, start) && atContext(previous, start, quote, before, after)) {
            located = exact ? start : CharacterAnchor.project(previous, body, start, end);
        }
        if (located < 0 && !exact && originals.retained != null) {
            located = originals.retained.project(chapterId, digest, quote, before, after, start, end, body);
        }
        return located < 0 ? null : new Selection(chapter.revision, located, located + quote.length());
    }

    private void writeRecord(String id, String work, String person, String chapter, String kind, String source, JSONObject evidence,
            Selection at) {
        run("INSERT OR REPLACE INTO character_occurrences VALUES (?,?,?,?,?,?,?,?,?,?)",
                id, work, person, chapter, kind, source, evidence == null ? null : evidence.toString(),
                at == null ? null : at.revision, at == null ? null : at.start, at == null ? null : at.end);
    }

    void change(String work, JSONObject request) throws Exception {
        String action = request.getString("action");
        if (action.equals("register")) {
            String person = request.getString("characterId");
            person(work, person);
            String kind = request.getString("kind");
            JSONObject input = request.getJSONObject("selection");
            String chapterId = input.getString("chapterId");
            if (!work.equals(text(OWNER, chapterId))) throw new DeviceBackups.Feedback("出处章节不属于当前作品。");
            Chapter chapter = chapter(chapterId);
            Selection at = select(chapter, input);
            register(work, person, chapterId, kind, chapter, at, "manual");
            return;
        }
        String id = request.getString("id");
        String chapterId = text("SELECT chapter_id FROM character_occurrences WHERE id=? AND work_id=?", id, work);
        if (chapterId == null) throw new DeviceBackups.Feedback("人物记录不属于当前作品。");
        switch (action) {
            case "correct" -> {
                String characterId = request.getString("characterId");
                person(work, characterId);
                run("UPDATE character_occurrences SET character_id=?,kind=? WHERE id=?", characterId, request.getString("kind"), id);
            }
            case "remove" -> writeRecord(id, work, null, null, null, null, null, null);
            case "reselect" -> {
                JSONObject input = request.getJSONObject("selection");
                if (!chapterId.equals(input.getString("chapterId"))) throw new DeviceBackups.Feedback("请在原出处章节重选。");
                Chapter chapter = chapter(chapterId);
                Selection at = select(chapter, input);
                run("UPDATE character_occurrences SET evidence=?,local_revision=?,local_start=?,local_end=? WHERE id=?",
                        capture(chapterId, chapter.body, at, chapter.digest).toString(), at.revision, at.start, at.end, id);
            }
            default -> throw new IllegalArgumentException("未知人物记录操作");
        }
    }

    private void register(String work, String person, String chapterId, String kind,
            Chapter chapter, Selection at, String source) throws Exception {
        String existing = text("SELECT id FROM character_occurrences WHERE work_id=? AND character_id=? AND chapter_id=? "
                + "AND kind=? AND local_revision=? AND local_start=? AND local_end=? LIMIT 1", work, person, chapterId,
                kind, Long.toString(at.revision), Integer.toString(at.start), Integer.toString(at.end));
        if (existing == null) writeRecord(UUID.randomUUID().toString(), work, person, chapterId, kind, source,
                capture(chapterId, chapter.body, at, chapter.digest), at);
    }

    void acceptAnalysis(String work, String chapterId, DeviceLibrary.AnalysisChapter saved, String digest,
            JSONObject decision, String quote, boolean alreadyDecided) throws Exception {
        Chapter chapter = new Chapter(saved.body(), saved.revision(), digest);
        for (String edge : new String[]{"start", "end"}) {
            if (!(decision.opt(edge) instanceof Number value) || value.doubleValue() != value.intValue())
                throw new DeviceBackups.Feedback("请选择完整且非空的原文。");
        }
        Selection at = select(chapter, decision);
        if (!chapter.body.substring(at.start, at.end).equals(quote))
            throw new DeviceBackups.Feedback("所选文字与候选原句不一致，请重新选择出处。");
        if (alreadyDecided) return;
        String kind = decision.optString("kind");
        JSONObject target = decision.getJSONObject("target");
        String name = label(target.getString("name").trim());
        String alias = decision.optString("alias").trim();
        if (!alias.isEmpty()) label(alias);
        if (!DeviceAnalysisProvider.kind(kind)) throw new DeviceBackups.Feedback("请选择提及或出场。");
        String id;
        JSONArray aliases;
        if (target.has("id")) {
            id = target.getString("id");
            if (!name.equals(person(work, id))) throw new DeviceBackups.Feedback("所选人物已更名，请重新核对归属。");
            aliases = new JSONArray(text("SELECT aliases FROM characters WHERE id=?", id));
        } else {
            aliases = new JSONArray();
            id = save(work, new JSONObject().put("name", name).put("aliases", aliases).put("notes", ""));
        }
        if (!alias.isEmpty() && !alias.equals(name)) {
            boolean duplicate = false;
            for (int i = 0; i < aliases.length(); i++) duplicate |= alias.equals(aliases.getString(i));
            if (!duplicate) run("UPDATE characters SET aliases=? WHERE id=?", aliases.put(alias).toString(), id);
        }
        register(work, id, chapterId, kind, chapter, at, "analysis");
    }

    private static String label(String value) throws Exception {
        if (!DeviceAnalysisProvider.validText(value, 160) || value.contains("\n") || value.contains("\r"))
            throw new DeviceBackups.Feedback("请输入有效的人物本名或称呼。");
        return value;
    }

    void revised(String chapterId, String previous, String body, long revision) throws Exception {
        Chapter revised = new Chapter(body, revision + 1, hash(body));
        ArrayList<LocalOccurrence> anchors = new ArrayList<>();
        try (Cursor rows = query("SELECT id,local_start,local_end,json_extract(evidence, '$.bodyHash')=? "
                + "FROM character_occurrences WHERE chapter_id=? AND (local_revision=? "
                + "OR (local_revision IS NULL AND json_extract(evidence, '$.bodyHash')=?))",
                revised.digest, chapterId, Long.toString(revision), revised.digest)) {
            while (rows.moveToNext()) anchors.add(new LocalOccurrence(rows.getString(0), rows.getInt(1), rows.getInt(2), rows.getInt(3) == 1));
        }
        for (LocalOccurrence old : anchors) {
            Selection at;
            if (old.original) {
                // 待定位记录只在作者确认的完整正文回归时自动恢复。
                at = receive(revised, evidence(old.id), null);
            } else {
                int start = CharacterAnchor.project(previous, body, old.start, old.end);
                at = start < 0 ? null : new Selection(revised.revision, start, start + old.end - old.start);
            }
            run("UPDATE character_occurrences SET local_revision=?,local_start=?,local_end=? WHERE id=?",
                    at == null ? null : at.revision, at == null ? null : at.start, at == null ? null : at.end, old.id);
        }
    }

    void revalidatePreviousLocations() throws Exception {
        ArrayList<SavedOccurrence> rows = new ArrayList<>();
        try (Cursor found = query("SELECT o.id,o.work_id,o.chapter_id,o.local_start,o.local_end FROM character_occurrences o "
                + "JOIN chapters c ON c.id=o.chapter_id WHERE c.revision=o.local_revision ORDER BY o.work_id,o.chapter_id")) {
            while (found.moveToNext()) rows.add(new SavedOccurrence(found.getString(0), found.getString(1), found.getString(2),
                    found.getInt(3), found.getInt(4)));
        }
        ChapterSources originals = null;
        String work = "", chapterId = "";
        Chapter chapter = null;
        for (SavedOccurrence row : rows) {
            if (!row.work.equals(work)) {
                work = row.work;
                originals = new ChapterSources(work);
                try (Cursor bindings = query("SELECT destination FROM bindings WHERE work_id=? AND base IS NOT NULL", work)) {
                    while (bindings.moveToNext()) originals.addStored(text("SELECT base FROM bindings WHERE work_id=? AND destination=?",
                            work, bindings.getString(0)));
                }
            }
            if (!row.chapter.equals(chapterId)) {
                chapterId = row.chapter;
                chapter = chapter(chapterId);
            }
            Selection verified = receive(chapter, evidence(row.id), originals);
            if (verified != null && verified.start == row.start && verified.end == row.end) continue;
            // 旧候选的错误位置失效，作者确认过的摘录仍保存在证据列。
            run("UPDATE character_occurrences SET local_revision=NULL,local_start=NULL,local_end=NULL WHERE id=?", row.id);
        }
    }

    JSONObject snapshot(String work) throws Exception {
        JSONArray people = people(work, true);
        JSONArray occurrences = new JSONArray();
        try (Cursor rows = query("SELECT id,character_id,kind,source FROM character_occurrences WHERE work_id=? ORDER BY id", work)) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                JSONObject item = new JSONObject().put("id", id);
                if (rows.isNull(1)) item.put("deleted", true);
                else item.put("characterId", rows.getString(1)).put("kind", rows.getString(2)).put("source", rows.getString(3))
                        .put("evidence", evidence(id));
                occurrences.put(item);
            }
        }
        return people.length() + occurrences.length() == 0 ? null : new JSONObject().put("people", people).put("occurrences", occurrences);
    }

    void apply(String work, JSONObject incoming, ChapterSources originals) throws Exception {
        JSONArray people = incoming.getJSONArray("people");
        for (int i = 0; i < people.length(); i++) {
            JSONObject profile = people.getJSONObject(i);
            String id = profile.getString("id");
            String owner = text("SELECT work_id FROM characters WHERE id=?", id);
            if (owner != null && !work.equals(owner)) throw new DeviceBackups.Feedback(SCOPE_ERROR);
            if (owner == null || !profile.toString().equals(profile(id, text("SELECT name FROM characters WHERE id=?", id)).toString())) {
                writePerson(work, id, profile, owner != null);
            }
        }
        Map<String, Chapter> chapters = new HashMap<>();
        JSONArray records = incoming.getJSONArray("occurrences");
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            String id = record.getString("id");
            String owner = text("SELECT work_id FROM character_occurrences WHERE id=?", id);
            if (owner != null && !work.equals(owner)) throw new DeviceBackups.Feedback(SCOPE_ERROR);
            JSONObject previous = owner == null ? null : evidence(id);
            if (record.optBoolean("deleted")) {
                if (owner == null || previous != null) writeRecord(id, work, null, null, null, null, null, null);
                continue;
            }
            String characterId = record.getString("characterId");
            person(work, characterId);
            String kind = record.getString("kind");
            String source = record.getString("source");
            JSONObject evidence = record.getJSONObject("evidence");
            String chapterId = evidence.getString("chapterId");
            if (!work.equals(text(OWNER, chapterId))) throw new DeviceBackups.Feedback("出处章节不属于当前作品。");
            if (previous != null && previous.toString().equals(evidence.toString())) {
                run("UPDATE character_occurrences SET character_id=?,kind=?,source=? WHERE id=? AND "
                        + "(character_id<>? OR kind<>? OR source<>?)", characterId, kind, source, id, characterId, kind, source);
                continue;
            }
            Chapter chapter = chapters.get(chapterId);
            if (chapter == null) {
                chapter = chapter(chapterId);
                chapters.put(chapterId, chapter);
            }
            writeRecord(id, work, characterId, chapterId, kind, source, evidence, receive(chapter, evidence, originals));
        }
    }
}
