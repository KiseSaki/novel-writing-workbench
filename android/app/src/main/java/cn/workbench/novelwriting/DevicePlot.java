package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDoneException;
import android.database.sqlite.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.HashSet;
import java.util.UUID;

final class DevicePlot {
    static final int SCHEMA_VERSION = 13;
    static final String[] SCHEMA = {
        "CREATE TABLE plot_records (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE, record TEXT NOT NULL)",
        "CREATE INDEX plot_records_by_work ON plot_records (work_id, id)"
    };

    private final SQLiteDatabase db;
    DevicePlot(SQLiteDatabase db) { this.db = db; }

    private Cursor query(String sql, String... args) { return db.rawQuery(sql, args); }

    JSONArray records(String work) throws Exception {
        JSONArray items = new JSONArray();
        try (Cursor rows = query("SELECT id FROM plot_records WHERE work_id=? ORDER BY id", work)) {
            while (rows.moveToNext()) items.put(find(work, rows.getString(0)));
        }
        return items;
    }

    JSONArray chapters(String work) throws Exception {
        JSONArray items = new JSONArray();
        try (Cursor rows = query("SELECT c.id,c.title,v.title FROM chapters c JOIN volumes v ON v.id=c.volume_id "
                + "WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal", work)) {
            while (rows.moveToNext()) items.put(new JSONObject().put("id", rows.getString(0))
                    .put("title", rows.getString(1)).put("volume", rows.getString(2)));
        }
        return items;
    }

    JSONArray clues(String work) throws Exception {
        JSONArray items = new JSONArray();
        JSONArray plot = records(work);
        for (int i = 0; i < plot.length(); i++) {
            JSONObject record = plot.getJSONObject(i);
            if (record.getString("kind").equals("clue"))
                items.put(new JSONObject().put("id", record.getString("id")).put("title", record.getString("name")));
        }
        return items;
    }

    private JSONObject find(String work, String id) throws Exception {
        try {
            return new JSONObject(DatabaseUtils.stringForQuery(db, "SELECT record FROM plot_records WHERE work_id=? AND id=?",
                    new String[]{work, id}));
        } catch (SQLiteDoneException missing) { return null; }
    }

    private boolean ownsChapter(String work, String id) {
        try (Cursor row = query("SELECT 1 FROM chapters c JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? AND c.id=?", work, id)) {
            return row.moveToFirst();
        }
    }

    private record SavedChapter(DeviceCharacters.Chapter body, String title) {}
    private SavedChapter chapter(String work, String id) throws Exception {
        if (!ownsChapter(work, id)) throw invalid();
        String title;
        long revision;
        try (Cursor row = query("SELECT title,revision FROM chapters WHERE id=?", id)) {
            row.moveToFirst();
            title = row.getString(0);
            revision = row.getLong(1);
        }
        String body = DatabaseUtils.stringForQuery(db, "SELECT body FROM chapters WHERE id=?", new String[]{id});
        return new SavedChapter(new DeviceCharacters.Chapter(body, revision, DeviceCharacters.hash(body)), title);
    }

    private static DeviceBackups.Feedback invalid() {
        return new DeviceBackups.Feedback("剧情资料字段无效，或关联内容不属于当前作品。");
    }

    static int snapshotVersion(JSONArray records) throws Exception {
        int version = 9;
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            if (record.has("links")) return 11;
            if (record.has("payoffEvidence")) version = 10;
        }
        return version;
    }

    private record Reference(String role, JSONObject source) {}

    private static List<Reference> evidence(JSONObject record) throws Exception {
        List<Reference> result = new ArrayList<>();
        JSONObject primary = record.optJSONObject("evidence");
        if (primary != null) result.add(new Reference(record.getString("kind").equals("clue") ? "setup" : "event", primary));
        JSONObject payoff = record.optJSONObject("payoffEvidence");
        if (payoff != null) result.add(new Reference("payoff", payoff));
        JSONArray related = record.optJSONArray("relatedEvidence");
        if (related != null) for (int i = 0; i < related.length(); i++) result.add(new Reference("related", related.getJSONObject(i)));
        return result;
    }

    private static DeviceCharacters.Selection verifiedAnchor(SavedChapter saved, JSONObject source) throws Exception {
        return saved.body.digest().equals(source.getString("bodyHash")) ? DeviceCharacters.receive(saved.body, source, null) : null;
    }

    private DeviceCharacters.Selection locateClue(String work, SavedChapter saved, JSONObject source) throws Exception {
        if (source.isNull("bodyHash") || source.optBoolean("pending")) return null;
        String digest = source.getString("bodyHash");
        if (saved.body.digest().equals(digest)) return DeviceCharacters.receive(saved.body, source, null);
        if (!source.optBoolean("unique")) return null;
        String chapterId = source.getString("chapterId"), body = saved.body.body();
        try (Cursor rows = query("SELECT json_extract(record,'$.start'),json_extract(record,'$.left'),json_extract(record,'$.after') "
                + "FROM chapter_flow WHERE work_id=? AND json_extract(record,'$.chapterId')=? AND json_extract(record,'$.kind')='save' "
                + "AND json_extract(record,'$.before')='' AND json_extract(record,'$.right')='' ORDER BY 1", work, chapterId)) {
            while (rows.moveToNext()) {
                long offset = rows.getLong(0);
                String left = rows.getString(1), added = rows.getString(2);
                if (added.isEmpty() || offset < left.length() || offset > body.length() ||
                        !body.startsWith(left, (int) offset - left.length()) || !body.startsWith(added, (int) offset)) continue;
                // 用已存的追加位置和全文摘要恢复原稿，保持原有的选区唯一性规则。
                String previous = body.substring(0, (int) offset);
                if (!DeviceCharacters.hash(previous).equals(digest)) continue;
                var originals = new DeviceCharacters.ChapterSources(work);
                originals.add(chapterId, previous);
                return DeviceCharacters.receive(saved.body, source, originals);
            }
        }
        return null;
    }

    JSONObject eventPositions(String work, JSONArray records) throws Exception {
        JSONObject positions = new JSONObject();
        HashMap<String, SavedChapter> chapters = new HashMap<>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject event = records.getJSONObject(i);
            JSONObject source = event.optJSONObject("evidence");
            if (!event.getString("kind").equals("event") || source == null) continue;
            JSONObject links = event.optJSONObject("links");
            String reveal = links == null ? event.optString("chapterId") : links.getString("revealChapterId");
            if (!source.getString("chapterId").equals(reveal)) continue;
            SavedChapter saved = chapters.get(reveal);
            if (saved == null) {
                saved = chapter(work, reveal);
                chapters.put(reveal, saved);
            }
            var at = verifiedAnchor(saved, source);
            if (at != null) positions.put(event.getString("id"), at.start());
        }
        return positions;
    }

    JSONArray sources(String work, String id) throws Exception {
        JSONObject record = find(work, id);
        if (record == null) throw invalid();
        boolean clue = record.getString("kind").equals("clue");
        List<Reference> references = evidence(record);
        JSONArray sources = new JSONArray();
        for (int i = 0; i < references.size(); i++) {
            Reference reference = references.get(i);
            JSONObject source = reference.source();
            String chapterId = source.getString("chapterId");
            SavedChapter saved = chapter(work, chapterId);
            var at = clue ? locateClue(work, saved, source) : verifiedAnchor(saved, source);
            JSONObject location = at == null ? null : new JSONObject().put("chapterId", chapterId)
                    .put("revision", at.revision()).put("start", at.start()).put("end", at.end());
            sources.put(new JSONObject().put("id", id + ":" + i).put("role", reference.role()).put("chapterId", chapterId).put("chapterTitle", saved.title)
                    .put("quote", source.getString("quote")).put("before", source.getString("before")).put("after", source.getString("after"))
                    .put("location", location == null ? JSONObject.NULL : location));
        }
        return sources;
    }

    private JSONObject capture(String work, JSONObject record, String field, JSONObject selection) throws Exception {
        String chapterId = selection.getString("chapterId");
        if (record.isNull(field) || !chapterId.equals(record.getString(field))) throw invalid();
        for (String edge : new String[]{"start", "end"}) {
            if (!(selection.opt(edge) instanceof Number value) || value.doubleValue() != value.intValue()) throw invalid();
        }
        var saved = chapter(work, chapterId).body;
        var at = DeviceCharacters.select(saved, selection);
        if (DeviceAnalysisProvider.trimText(saved.body().substring(at.start(), at.end())).isEmpty()) throw invalid();
        return DeviceCharacters.capture(chapterId, saved.body(), at, saved.digest());
    }

    void save(String work, JSONObject record, JSONObject selection, JSONObject payoffSelection) throws Exception {
        String kind = record.getString("kind");
        boolean clue = kind.equals("clue");
        if (!clue && payoffSelection != null) throw invalid();
        if (kind.equals("event") || clue) {
            JSONObject previous = find(work, record.getString("id"));
            String key = clue ? "setupChapterId" : "chapterId";
            JSONObject source = selection != null ? capture(work, record, key, selection) : previous == null ? null : previous.optJSONObject("evidence");
            record.put("evidence", source == null ? JSONObject.NULL : source);
            if (clue) {
                JSONArray related = previous == null ? null : previous.optJSONArray("relatedEvidence");
                record.put("relatedEvidence", related == null ? new JSONArray() : related);
                JSONObject payoff = payoffSelection != null ? capture(work, record, "payoffChapterId", payoffSelection) : null;
                if (payoffSelection == null && previous != null && record.optString("payoffChapterId").equals(previous.optString("payoffChapterId"))) {
                    payoff = previous.optJSONObject("payoffEvidence");
                }
                record.put("payoffEvidence", payoff);
            }
        } else if (selection != null) throw invalid();
        apply(work, new JSONArray().put(record));
    }

    JSONObject accept(String work, String kind, String name, JSONObject source, String targetId) throws Exception {
        String chapterId = source.getString("chapterId");
        if (!targetId.isEmpty()) {
            JSONObject previous = find(work, targetId);
            if (!kind.equals("clue") || previous == null || !kind.equals(previous.getString("kind"))) throw invalid();
            for (Reference reference : evidence(previous)) {
                if (reference.source().toString().equals(source.toString())) return previous;
            }
            previous.getJSONArray("relatedEvidence").put(source);
            apply(work, new JSONArray().put(previous));
            return previous;
        }
        JSONObject record = new JSONObject().put("id", UUID.randomUUID().toString()).put("name", name).put("kind", kind);
        if (kind.equals("event")) {
            record.put("state", "realized").put("storyTime", "").put("storyOrder", JSONObject.NULL).put("place", "")
                    .put("participants", "").put("account", "").put("result", "").put("impact", "").put("chapterId", chapterId)
                    .put("threadIds", new JSONArray()).put("evidence", source);
        } else if (kind.equals("clue")) {
            record.put("description", "").put("readerClue", "").put("authorAnswer", "").put("setupChapterId", chapterId)
                    .put("planChapterId", JSONObject.NULL).put("method", "").put("payoffChapterId", JSONObject.NULL).put("effect", "")
                    .put("impact", "").put("threadIds", new JSONArray()).put("eventIds", new JSONArray()).put("evidence", source)
                    .put("relatedEvidence", new JSONArray());
        } else throw invalid();
        apply(work, new JSONArray().put(record));
        return record;
    }

    void apply(String work, JSONArray records) throws Exception {
        HashMap<String, String> incoming = new HashMap<>();
        HashSet<String> existing = new HashSet<>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            String id = record.getString("id"), kind = record.getString("kind");
            if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}") || incoming.put(id, kind) != null
                    || !DeviceAnalysisProvider.title(record.getString("name"))) throw invalid();
            try (Cursor owner = query("SELECT work_id FROM plot_records WHERE id=?", id)) {
                if (owner.moveToFirst()) {
                    if (!work.equals(owner.getString(0)) || !kind.equals(find(work, id).getString("kind"))) throw invalid();
                    existing.add(id);
                }
            }
        }
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            String kind = record.getString("kind");
            switch (kind) {
                case "event" -> {
                    verifyChapter(work, record, "chapterId");
                    if (record.isNull("chapterId") && record.getString("state").equals("realized")) throw invalid();
                    verifySourceChapter(record, "chapterId", "evidence");
                    if (record.has("links")) new DeviceContinuity(db).verifyEvent(work, record.getJSONObject("links"));
                }
                case "clue" -> {
                    for (String field : new String[]{"setupChapterId", "planChapterId", "payoffChapterId"}) verifyChapter(work, record, field);
                    verifySourceChapter(record, "setupChapterId", "evidence");
                    verifySourceChapter(record, "payoffChapterId", "payoffEvidence");
                    JSONArray sources = record.getJSONArray("relatedEvidence");
                    for (int source = 0; source < sources.length(); source++) {
                        if (!ownsChapter(work, sources.getJSONObject(source).getString("chapterId"))) throw invalid();
                    }
                    verifyLinks(work, incoming, record.getJSONArray("eventIds"), "event");
                }
                case "question" -> verifyLinks(work, incoming, record.getJSONArray("eventIds"), "event");
                case "thread" -> { }
                default -> throw invalid();
            }
            if (!kind.equals("thread")) verifyLinks(work, incoming, record.getJSONArray("threadIds"), "thread");
            String id = record.getString("id");
            if (existing.contains(id)) db.execSQL("UPDATE plot_records SET record=? WHERE id=?", new Object[]{record.toString(), id});
            else db.execSQL("INSERT INTO plot_records VALUES (?,?,?)", new Object[]{id, work, record.toString()});
        }
    }

    private void verifyChapter(String work, JSONObject record, String key) throws Exception {
        if (!record.isNull(key) && !ownsChapter(work, record.getString(key))) throw invalid();
    }

    private static void verifySourceChapter(JSONObject record, String key, String sourceKey) throws Exception {
        JSONObject source = record.optJSONObject(sourceKey);
        if (source != null && (record.isNull(key) || !record.getString(key).equals(source.getString("chapterId")))) throw invalid();
    }

    private void verifyLinks(String work, HashMap<String, String> incoming, JSONArray ids, String kind) throws Exception {
        for (int i = 0; i < ids.length(); i++) {
            String id = ids.getString(i);
            if (kind.equals(incoming.get(id))) continue;
            JSONObject existing = find(work, id);
            if (existing == null || !kind.equals(existing.getString("kind"))) throw invalid();
        }
    }
}
