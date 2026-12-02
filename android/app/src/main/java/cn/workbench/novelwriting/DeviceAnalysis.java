package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteDoneException;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceAnalysis {
    static final int MAX_RUNNING = 3;
    private static final String CHANGED = "当前章或已保存版本发生变化，请重新分析。";
    private final DeviceLibrary library;
    private final DeviceModel model;
    private final DeviceAnalysisProvider provider;
    private final ExecutorService storage;
    private final ExecutorService network;
    private final Runnable changed;
    private final Set<String> active = new HashSet<>();
    private final Set<String> failedWrites = new HashSet<>();
    private volatile boolean stopping;
    private boolean opened;
    private Prepared prepared;
    private final DeviceKnowledge knowledge;

    private record Owner(String work, String chapter, String generation, long revision) {}
    private record Prepared(String id, Owner owner, DeviceLibrary.AnalysisChapter chapter, String digest,
            DeviceModel.Settings settings, JSONArray people) {}
    private record Batch(String id, String generation, long revision, String digest, long createdAt, String model,
            String status, String failure) {}

    DeviceAnalysis(DeviceLibrary library, DeviceModel model, DeviceAnalysisProvider provider,
            ExecutorService storage, ExecutorService network, Runnable changed) {
        this.library = library;
        this.model = model;
        this.provider = provider;
        this.storage = storage;
        this.network = network;
        this.changed = changed;
        this.knowledge = new DeviceKnowledge(library, model, provider, storage, changed);
    }

    static void createSchema(SQLiteDatabase db) {
        // 不与作品表做级联。恢复书库后，旧批次仍可读，世代不同则始终过期。
        db.execSQL("CREATE TABLE analysis_batches (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, "
                + "chapter_id TEXT NOT NULL, generation TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, "
                + "created_at INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, failure TEXT, result TEXT)");
        db.execSQL("CREATE INDEX analysis_batches_chapter ON analysis_batches(work_id,chapter_id)");
    }

    void markedStatus(String work, String chapter, String status) throws Exception { knowledge.markedStatus(work, chapter, status); }

    JSONObject execute(String operation, JSONObject args) throws Exception {
        if (stopping) throw problem("写作台已关闭，请重新打开后再分析。");
        if (operation != null && operation.startsWith("knowledge")) return knowledge.execute(operation, args);
        if ("modelSettings".equals(operation)) return model.summary();
        if ("modelCatalog".equals(operation)) return model.catalog();
        if ("modelChange".equals(operation)) return model.change(args);
        if ("saveModel".equals(operation)) {
            JSONObject saved = model.save(args);
            prepared = null;
            knowledge.invalidatePreview();
            return saved;
        }
        if ("cancel".equals(operation)) {
            if (prepared != null && prepared.id.equals(args.getString("id"))) prepared = null;
            return null;
        }
        if (!opened) {
            db().execSQL("UPDATE analysis_batches SET status='interrupted' WHERE status='running'");
            opened = true;
        }
        if ("start".equals(operation)) return start(args.getString("id"));
        if ("prepare".equals(operation)) prepared = null;
        return library.transaction(() -> {
            library.requireCurrent(args);
            Owner owner = new Owner(args.getString("workId"), args.getString("chapterId"),
                    args.getString("generation"), args.optLong("revision", -1));
            DeviceLibrary.AnalysisChapter chapter = library.analysisChapter(owner.work, owner.chapter);
            return switch (operation) {
                case "prepare" -> prepare(owner, chapter);
                case "list" -> list(owner, chapter);
                case "review", "decide" -> candidate(operation, owner, chapter, args);
                default -> throw new IllegalArgumentException();
            };
        });
    }

    private SQLiteDatabase db() { return library.getWritableDatabase(); }
    private DeviceCharacters characters() { return new DeviceCharacters(db()); }
    private static DeviceBackups.Feedback problem(String message) { return new DeviceBackups.Feedback(message); }

    private static void requireSaved(Owner owner, DeviceLibrary.AnalysisChapter chapter) throws Exception {
        if (chapter.revision() != owner.revision || chapter.hasDraft()) throw problem(CHANGED);
    }

    private JSONObject prepare(Owner owner, DeviceLibrary.AnalysisChapter chapter) throws Exception {
        requireSaved(owner, chapter);
        if (!DeviceAnalysisProvider.validText(chapter.body(), Integer.MAX_VALUE)) throw problem("请先写下本章正文。");
        DeviceModel.Settings settings = model.read();
        if (settings == null) return null;
        JSONArray people = scopedPeople(owner, chapter.body());
        String id = UUID.randomUUID().toString();
        prepared = new Prepared(id, owner, chapter, DeviceCharacters.hash(chapter.body()), settings, people);
        return new JSONObject()
                .put("id", id).put("bookTitle", chapter.workTitle()).put("chapterTitle", chapter.chapterTitle())
                .put("revision", chapter.revision()).put("endpoint", settings.endpoint().toString())
                .put("model", settings.model()).put("characterCount", people.length());
    }

    private JSONArray scopedPeople(Owner owner, String body) throws Exception {
        return characters().analysisPeople(owner.work, body);
    }

    private JSONObject start(String id) throws Exception {
        Prepared send = prepared;
        if (send == null || !send.id.equals(id)) throw problem("这次发送确认已失效，请重新分析。");
        prepared = null;
        Owner owner = send.owner;
        DeviceModel.Settings settings = model.read();
        if (!send.settings.equals(settings)) throw problem("模型设置已变化，请重新确认发送范围。");
        library.transaction(() -> {
            library.requireCurrent(new JSONObject().put("generation", owner.generation));
            DeviceLibrary.AnalysisChapter chapter = library.analysisChapter(owner.work, owner.chapter);
            requireSaved(owner, chapter);
            if (!send.digest.equals(DeviceCharacters.hash(chapter.body())) || !send.chapter.workTitle().equals(chapter.workTitle())
                    || !send.chapter.chapterTitle().equals(chapter.chapterTitle())
                    || !send.people.toString().equals(scopedPeople(owner, chapter.body()).toString())) throw problem(CHANGED);
            try (Cursor rows = db().rawQuery("SELECT id FROM analysis_batches WHERE work_id=? AND chapter_id=? "
                    + "AND generation=? AND revision=? AND digest=? AND status='running'",
                    new String[]{owner.work, owner.chapter, owner.generation, Long.toString(owner.revision), send.digest})) {
                while (rows.moveToNext()) if (active.contains(rows.getString(0))) {
                    throw problem("这一版正文正在分析，可在分析结果查看进度。");
                }
            }
            if (active.size() >= MAX_RUNNING) throw problem("还有章节正在分析，请等一章完成后重新确认。");
            db().execSQL("INSERT INTO analysis_batches VALUES (?,?,?,?,?,?,?,?,'running',NULL,NULL)",
                    new Object[]{id, owner.work, owner.chapter, owner.generation, owner.revision, send.digest,
                            System.currentTimeMillis(), settings.model()});
            return null;
        });
        active.add(id);
        if (!stopping) {
            network.execute(() -> {
                DeviceAnalysisProvider.Outcome result = provider.request(settings, send.chapter.body(), send.people);
                enqueueCompletion(id, result);
            });
        }
        return null;
    }

    private synchronized void enqueueCompletion(String id, DeviceAnalysisProvider.Outcome result) {
        if (!stopping) storage.execute(() -> finish(id, result));
    }

    synchronized void stopAcceptingResults() {
        // 与回包入队互斥，先关入口，再关闭本 Activity 的存储执行器。
        stopping = true;
        knowledge.stopAcceptingResults();
    }

    void interruptOnStorageThread() {
        // 已发出的请求可以结束。旧 Activity 的回包已无法入队。
        knowledge.interruptOnStorageThread();
        network.shutdown();
        if (active.isEmpty()) return;
        try {
            library.transaction(() -> {
                for (String id : active) {
                    db().execSQL("UPDATE analysis_batches SET status='interrupted' WHERE id=? AND status='running'",
                            new Object[]{id});
                }
                return null;
            });
        } catch (Exception unavailable) {
            // 下次打开分析时会恢复仍标为运行中的批次。
        }
    }

    private void finish(String id, DeviceAnalysisProvider.Outcome outcome) {
        if (stopping) return;
        active.remove(id);
        try {
            JSONObject result = outcome.result();
            db().execSQL("UPDATE analysis_batches SET status=?,failure=?,result=? WHERE id=? AND status='running'",
                    new Object[]{result == null ? "failed" : "complete", outcome.failure(),
                            result == null ? null : result.toString(), id});
        } catch (Exception unavailable) {
            failedWrites.add(id);
        }
        if (!stopping) changed.run();
    }

    private JSONObject result(String id) throws Exception {
        try {
            return new JSONObject(DatabaseUtils.stringForQuery(db(), "SELECT result FROM analysis_batches WHERE id=?", new String[]{id}));
        } catch (SQLiteDoneException missing) {
            throw problem("找不到这次分析的结果。");
        }
    }

    private JSONObject list(Owner owner, DeviceLibrary.AnalysisChapter chapter) throws Exception {
        JSONArray batches = new JSONArray();
        String digest = DeviceCharacters.hash(chapter.body());
        try (Cursor rows = db().rawQuery("SELECT id,generation,revision,digest,created_at,model,status,failure "
                + "FROM analysis_batches WHERE work_id=? AND chapter_id=? ORDER BY rowid DESC", new String[]{owner.work, owner.chapter})) {
            while (rows.moveToNext()) {
                Batch batch = new Batch(rows.getString(0), rows.getString(1), rows.getLong(2), rows.getString(3),
                        rows.getLong(4), rows.getString(5), rows.getString(6), rows.getString(7));
                boolean stale = !batch.generation.equals(owner.generation) || batch.revision != chapter.revision()
                        || !batch.digest.equals(digest) || chapter.hasDraft();
                String status = failedWrites.contains(batch.id) ? "failed" : batch.status;
                JSONObject value = "complete".equals(status) ? result(batch.id) : new JSONObject();
                batches.put(value.put("id", batch.id).put("revision", batch.revision).put("createdAt", batch.createdAt)
                        .put("model", batch.model).put("status", status).put("stale", stale)
                        .put("failure", failedWrites.contains(batch.id) ? "local" : batch.failure));
            }
        }
        return new JSONObject().put("batches", batches);
    }

    private JSONObject candidate(String operation, Owner owner, DeviceLibrary.AnalysisChapter chapter, JSONObject args) throws Exception {
        requireSaved(owner, chapter);
        String id = args.getString("batchId");
        String digest = DeviceCharacters.hash(chapter.body());
        try (Cursor row = db().rawQuery("SELECT generation,revision,digest FROM analysis_batches WHERE id=? AND work_id=? "
                + "AND chapter_id=? AND status='complete'", new String[]{id, owner.work, owner.chapter})) {
            if (!row.moveToFirst()) throw problem("找不到本章的已完成分析。");
            if (!owner.generation.equals(row.getString(0)) || chapter.revision() != row.getLong(1) || !digest.equals(row.getString(2)))
                throw problem(CHANGED);
        }
        JSONObject result = result(id);
        JSONObject item = result.getJSONArray("candidates").optJSONObject(args.getInt("candidateIndex"));
        if (item == null) throw problem("找不到这条候选。");
        String quote = item.getString("quote");
        if ("review".equals(operation)) {
            return new JSONObject().put("people", characters().people(owner.work, false))
                    .put("positions", positions(chapter.body(), quote));
        }
        String previous = item.optString("disposition");
        String action = args.getString("action");
        if (!"accept".equals(action) && !"ignore".equals(action)) throw new IllegalArgumentException();
        String warning = null;
        if ("accept".equals(action)) {
            if (previous.isEmpty()) warning = library.protectEdit();
            characters().acceptAnalysis(owner.work, owner.chapter, chapter, digest, args, quote, !previous.isEmpty());
        }
        if (!previous.isEmpty()) return new JSONObject().put("disposition", previous);
        String disposition = "accept".equals(action) ? "accepted" : "ignored";
        item.put("disposition", disposition);
        db().execSQL("UPDATE analysis_batches SET result=? WHERE id=?", new Object[]{result.toString(), id});
        return new JSONObject().put("disposition", disposition).put("warning", warning);
    }

    static JSONArray positions(String body, String quote) throws Exception {
        JSONArray positions = new JSONArray();
        int cursor = 0, line = 1, column = 1;
        for (int start = body.indexOf(quote); start >= 0; start = body.indexOf(quote, start + 1)) {
            int end = start + quote.length();
            if (!DeviceCharacters.boundary(body, start) || !DeviceCharacters.boundary(body, end)) continue;
            while (cursor < start) {
                int code = body.codePointAt(cursor);
                if (code == '\n') { line++; column = 1; }
                else column++;
                cursor += Character.charCount(code);
            }
            int left = Math.max(0, start - 32), right = Math.min(body.length(), end + 32);
            positions.put(new JSONObject().put("start", start).put("end", end).put("line", line).put("column", column)
                    .put("before", body.substring(DeviceCharacters.boundary(body, left) ? left : left + 1, start))
                    .put("after", body.substring(end, DeviceCharacters.boundary(body, right) ? right : right - 1)));
        }
        return positions;
    }
}
