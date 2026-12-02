package cn.workbench.novelwriting;

import android.database.Cursor;
import android.database.DatabaseUtils;
import android.database.sqlite.SQLiteDatabase;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceKnowledge {
    private static final String CHANGED = "章节、已保存版本或发送范围有变化，请重新核对。";
    private static final String INTERRUPTED = "分析已中断。核对余下章节后可继续。";
    private final DeviceLibrary library;
    private final DeviceModel model;
    private final DeviceAnalysisProvider provider;
    private final ExecutorService storage;
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private final Runnable changed;
    private final Set<String> failed = new HashSet<>();
    private volatile boolean stopping;
    private boolean opened;
    private Prepared prepared;
    private Run active;
    private String inFlight;

    private record Owner(String work, String chapter, String generation) {
        JSONObject generationArgs() throws Exception { return new JSONObject().put("generation", generation); }
    }
    private record Task(String id, String title, long revision, String digest, boolean done) {
        JSONObject preview() throws Exception { return new JSONObject().put("id", id).put("title", title).put("revision", revision); }
        JSONObject stored() throws Exception { return preview().put("digest", digest).put("done", done); }
    }
    private record Queue(String id, String status, List<Task> tasks, String message) {}
    private record Prepared(String id, Owner owner, String book, long revision, String mode, String first, String last,
                            String queueId, DeviceModel.Settings settings, List<Task> tasks, String purpose, boolean workflow, JSONObject template) {}
    private record Run(Prepared send, String queueId) {}

    DeviceKnowledge(DeviceLibrary library, DeviceModel model, DeviceAnalysisProvider provider, ExecutorService storage, Runnable changed) {
        this.library = library;
        this.model = model;
        this.provider = provider;
        this.storage = storage;
        this.changed = changed;
    }

    static void createSchema(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE knowledge_batches (id TEXT PRIMARY KEY NOT NULL, work_id TEXT NOT NULL, chapter_id TEXT NOT NULL, "
                + "generation TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, result TEXT)");
        db.execSQL("CREATE INDEX knowledge_batches_chapter ON knowledge_batches(work_id,chapter_id)");
        db.execSQL("CREATE TABLE knowledge_queues (work_id TEXT NOT NULL, generation TEXT NOT NULL, id TEXT NOT NULL, "
                + "status TEXT NOT NULL, tasks TEXT NOT NULL, message TEXT, PRIMARY KEY(work_id,generation))");
    }

    static void createAutoSchema(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE knowledge_auto_consent (work_id TEXT NOT NULL, generation TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(work_id,generation))");
        db.execSQL("CREATE TABLE knowledge_auto_pending (work_id TEXT NOT NULL, generation TEXT NOT NULL, chapter_id TEXT NOT NULL, task TEXT NOT NULL, PRIMARY KEY(work_id,generation,chapter_id))");
    }

    void invalidatePreview() { prepared = null; }

    JSONObject execute(String op, JSONObject args) throws Exception {
        if (stopping) throw problem("写作台已关闭，请重新打开后再分析。");
        if (op.equals("knowledgeCancel")) {
            if (prepared != null && prepared.id.equals(args.getString("id"))) prepared = null;
            return null;
        }
        ensureOpened();
        if (op.equals("knowledgeStart")) return start(args.getString("id"));
        if (op.equals("knowledgeRetryAutomation")) {
            library.requireCurrent(args);
            retryAutomation(new Owner(args.getString("workId"), args.getString("pendingChapterId"), args.getString("generation")));
            return null;
        }
        if (op.equals("knowledgePrepare")) prepared = null;
        return library.transaction(() -> {
            library.requireCurrent(args);
            Owner owner = new Owner(args.getString("workId"), args.getString("chapterId"), args.getString("generation"));
            var chapter = library.analysisChapter(owner.work, owner.chapter);
            return switch (op) {
                case "knowledgeState" -> state(owner, chapter);
                case "knowledgeSetAutomation" -> { setAutomation(owner, args.optJSONObject("consent")); yield null; }
                case "knowledgePrepare" -> prepare(owner, chapter, args);
                case "knowledgePause" -> {
                    pause(owner, args.getString("queueId"), "已暂停。正在处理的一章结束后可核对进度。");
                    yield null;
                }
                case "knowledgeReview", "knowledgeDecide" -> candidate(op, owner, chapter, args);
                case "knowledgeConfirmGroup" -> confirmGroup(owner, chapter, args);
                default -> throw new IllegalArgumentException();
            };
        });
    }

    private SQLiteDatabase db() { return library.getWritableDatabase(); }
    private static DeviceBackups.Feedback problem(String message) { return new DeviceBackups.Feedback(message); }

    private void requireSaved(Owner owner, DeviceLibrary.AnalysisChapter chapter, long revision) throws Exception {
        if (chapter.revision() != revision || chapter.hasDraft() || !library.currentAnalysisChapter(owner.chapter)) throw problem(CHANGED);
    }

    private JSONArray directory(Owner owner) throws Exception {
        JSONArray chapters = new JSONArray();
        try (Cursor rows = db().rawQuery("SELECT c.id,c.title,v.title,length(trim(c.body,char(9,10,13,32,12288))) > 0 "
                + "AND NOT EXISTS(SELECT 1 FROM drafts d WHERE d.chapter_id=c.id) FROM chapters c "
                + "JOIN volumes v ON v.id=c.volume_id WHERE v.work_id=? ORDER BY v.ordinal,c.ordinal", new String[]{owner.work})) {
            while (rows.moveToNext()) chapters.put(new JSONObject().put("id", rows.getString(0)).put("title", rows.getString(1))
                    .put("volume", rows.getString(2)).put("eligible", rows.getInt(3) != 0));
        }
        return chapters;
    }

    private Task task(Owner owner, String id) throws Exception {
        var chapter = library.analysisChapter(owner.work, id);
        if (chapter.hasDraft() || !DeviceAnalysisProvider.validText(chapter.body(), Integer.MAX_VALUE))
            throw problem("「" + chapter.chapterTitle() + "」没有可用的已保存正文，请处理草稿或调整范围。");
        return new Task(id, chapter.chapterTitle(), chapter.revision(), DeviceCharacters.hash(chapter.body()), false);
    }

    private List<Task> range(Owner owner, String first, String last) throws Exception {
        JSONArray directory = directory(owner);
        List<Task> tasks = new ArrayList<>();
        boolean started = false;
        for (int i = 0; i < directory.length(); i++) {
            String id = directory.getJSONObject(i).getString("id");
            if (id.equals(first)) started = true;
            if (!started) continue;
            if (tasks.size() == 50) throw problem("每批最多 50 章，请缩小范围。");
            tasks.add(task(owner, id));
            if (id.equals(last)) return tasks;
        }
        throw problem("请选择有效的起止章节。");
    }

    private Queue queue(Owner owner) throws Exception {
        try (Cursor row = db().rawQuery("SELECT id,status,tasks,message FROM knowledge_queues WHERE work_id=? AND generation=?",
                new String[]{owner.work, owner.generation})) {
            if (!row.moveToFirst()) return null;
            List<Task> tasks = new ArrayList<>();
            JSONArray items = new JSONArray(row.getString(2));
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.getJSONObject(i);
                tasks.add(new Task(item.getString("id"), item.getString("title"), item.getLong("revision"),
                        item.getString("digest"), item.getBoolean("done")));
            }
            return new Queue(row.getString(0), row.getString(1), tasks, row.getString(3));
        }
    }

    private static String serialize(List<Task> tasks) throws Exception {
        JSONArray items = new JSONArray();
        for (Task task : tasks) items.put(task.stored());
        return items.toString();
    }

    private void ensureOpened() throws Exception {
        if (opened) return;
        library.transaction(() -> {
            db().execSQL("UPDATE knowledge_batches SET status='interrupted' WHERE status='running'");
            db().execSQL("UPDATE knowledge_queues SET status='paused',message=? WHERE status='running'", new Object[]{INTERRUPTED});
            return null;
        });
        opened = true;
    }

    private boolean allowed(Owner owner, JSONObject connection) throws Exception {
        if (connection == null || !connection.optBoolean("hasKey")) return false;
        try (Cursor row = db().rawQuery("SELECT 1 FROM knowledge_auto_consent WHERE work_id=? AND generation=? AND endpoint=? AND model=?",
                new String[]{owner.work, owner.generation, connection.getString("endpoint"), connection.getString("model")})) {
            return row.moveToFirst();
        }
    }

    private void setAutomation(Owner owner, JSONObject consent) throws Exception {
        if (consent == null) {
            db().execSQL("DELETE FROM knowledge_auto_consent WHERE work_id=? AND generation=?", new Object[]{owner.work, owner.generation});
            db().execSQL("DELETE FROM knowledge_auto_pending WHERE work_id=? AND generation=?", new Object[]{owner.work, owner.generation});
            return;
        }
        var settings = model.read("knowledge");
        if (settings == null || !settings.endpoint().toString().equals(consent.getString("endpoint"))
                || !settings.model().equals(consent.getString("model"))) throw problem(CHANGED);
        db().execSQL("INSERT OR REPLACE INTO knowledge_auto_consent VALUES (?,?,?,?)",
                new Object[]{owner.work, owner.generation, settings.endpoint().toString(), settings.model()});
    }

    private JSONObject automation(Owner owner) throws Exception {
        JSONObject connection = model.summary();
        JSONArray pending = new JSONArray();
        try (Cursor rows = db().rawQuery("SELECT task FROM knowledge_auto_pending WHERE work_id=? AND generation=? ORDER BY rowid",
                new String[]{owner.work, owner.generation})) {
            while (rows.moveToNext()) {
                JSONObject row = new JSONObject(rows.getString(0));
                pending.put(new JSONObject().put("id", row.getString("id")).put("title", row.getString("title")).put("revision", row.getLong("revision")));
            }
        }
        boolean enabled = allowed(owner, connection);
        connection.remove("hasKey");
        return new JSONObject().put("enabled", enabled).put("connection", connection.optString("endpoint").isEmpty() ? null : connection).put("pending", pending);
    }

    void markedStatus(String work, String id, String status) throws Exception {
        ensureOpened();
        Owner owner = new Owner(work, id, library.generation());
        if (!status.equals("done")) {
            db().execSQL("DELETE FROM knowledge_auto_pending WHERE work_id=? AND generation=? AND chapter_id=?", new Object[]{work, owner.generation, id});
            return;
        }
        boolean queued = library.transaction(() -> {
            if (!allowed(owner, model.summary()) || DeviceAnalysisProvider.trimText(library.analysisChapter(work, id).body()).isEmpty()) return false;
            Task task = task(owner, id);
            db().execSQL("INSERT OR REPLACE INTO knowledge_auto_pending VALUES (?,?,?,?)",
                    new Object[]{work, owner.generation, id, task.stored().toString()});
            return true;
        });
        if (queued && active == null) retryAutomation(owner);
    }

    private void retryAutomation(Owner owner) throws Exception {
        Run run = library.transaction(() -> {
            var chapter = library.analysisChapter(owner.work, owner.chapter);
            DeviceModel.Settings settings = model.read("knowledge");
            if (settings == null || !allowed(owner, settings.summary())) return null;
            if (active != null) throw problem("分析正在处理一章，请等待请求结束。");
            Task task = task(owner, owner.chapter);
            try (Cursor row = db().rawQuery("SELECT task FROM knowledge_auto_pending WHERE work_id=? AND generation=? AND chapter_id=?",
                    new String[]{owner.work, owner.generation, owner.chapter})) {
                if (!row.moveToFirst()) return null;
                JSONObject saved = new JSONObject(row.getString(0));
                if (saved.getLong("revision") != task.revision || !saved.getString("digest").equals(task.digest)
                        || !saved.getString("title").equals(task.title))
                    throw problem("待处理版本已变化。请重新标记完章或从本章手动分析。");
            }
            if (chapter.hasDraft()) throw problem("请先保存本章草稿。");
            return new Run(new Prepared(UUID.randomUUID().toString(), owner, chapter.workTitle(), task.revision, "auto",
                    null, null, null, settings, Collections.singletonList(task), "knowledge", false, null), null);
        });
        if (run == null) return;
        active = run;
        launch(run, 0);
    }

    private boolean completed(Owner owner, Task task, String modelName) {
        try (Cursor row = db().rawQuery("SELECT 1 FROM knowledge_batches WHERE work_id=? AND generation=? AND chapter_id=? "
                + "AND revision=? AND digest=? AND model=? AND status='complete' AND COALESCE(json_extract(result,'$.workflow'),0)=0",
                new String[]{owner.work, owner.generation, task.id, Long.toString(task.revision), task.digest, modelName})) {
            return row.moveToFirst();
        }
    }

    private JSONObject state(Owner owner, DeviceLibrary.AnalysisChapter chapter) throws Exception {
        String digest = DeviceCharacters.hash(chapter.body());
        JSONArray batches = new JSONArray();
        try (Cursor rows = db().rawQuery("SELECT id,generation,revision,digest,model,status FROM knowledge_batches "
                + "WHERE work_id=? AND chapter_id=? ORDER BY rowid DESC", new String[]{owner.work, owner.chapter})) {
            while (rows.moveToNext()) {
                String id = rows.getString(0);
                String status = failed.contains(id) ? "failed" : rows.getString(5);
                JSONObject batch = status.equals("complete") ? result(id) : new JSONObject();
                boolean stale = !owner.generation.equals(rows.getString(1)) || rows.getLong(2) != chapter.revision()
                        || !digest.equals(rows.getString(3)) || chapter.hasDraft();
                batches.put(batch.put("id", id).put("revision", rows.getLong(2)).put("model", rows.getString(4))
                        .put("status", status).put("stale", stale));
            }
        }
        JSONObject reply = new JSONObject().put("chapters", directory(owner)).put("batches", batches).put("running", active != null)
                .put("automation", automation(owner)).put("summaries", new DeviceSummaries(db()).list(owner.chapter, chapter, digest));
        Queue queue = queue(owner);
        if (queue != null) {
            JSONArray chapters = new JSONArray();
            for (Task task : queue.tasks) chapters.put(new JSONObject().put("id", task.id).put("title", task.title).put("done", task.done));
            boolean failedWrite = failed.contains(queue.id);
            reply.put("queue", new JSONObject().put("id", queue.id).put("status", failedWrite ? "paused" : queue.status)
                    .put("message", failedWrite ? "无法写入本机进度，请重开后核对余下章节。" : queue.message).put("chapters", chapters));
        }
        return reply;
    }

    private JSONObject prepare(Owner owner, DeviceLibrary.AnalysisChapter chapter, JSONObject args) throws Exception {
        long revision = args.getLong("revision");
        requireSaved(owner, chapter, revision);
        JSONObject workflow = args.optJSONObject("workflow");
        if (workflow != null && !"single".equals(args.getString("mode"))) throw DeviceWorkflows.invalid();
        String purpose = workflow == null ? "knowledge" : DeviceWorkflows.role(workflow);
        JSONObject template = workflow == null || !workflow.has("template") ? null : DeviceWorkflows.material(workflow.getJSONObject("template"));
        DeviceModel.Settings settings = model.read(purpose);
        if (settings == null) return null;
        if (active != null) throw problem("分析正在处理一章，请等待请求结束。");
        Queue queue = queue(owner);
        List<Task> tasks;
        String mode = args.getString("mode"), first = null, last = null, queueId = null;
        switch (mode) {
            case "range" -> {
                if (queue != null && !queue.status.equals("complete")) throw problem("本作还有未完成的批次，请先继续该批次。");
                first = args.getString("first");
                last = args.getString("last");
                tasks = range(owner, first, last);
            }
            case "resume" -> {
                queueId = args.getString("queueId");
                if (queue == null || !queue.id.equals(queueId) || !queue.status.equals("paused")) throw problem(CHANGED);
                tasks = new ArrayList<>();
                for (Task task : queue.tasks) if (!task.done) tasks.add(task(owner, task.id));
            }
            case "single" -> {
                if (queue != null && queue.status.equals("paused")) for (Task task : queue.tasks) {
                    if (task.id.equals(owner.chapter)) throw problem("本章属于未完成批次，请从批次入口继续。");
                }
                tasks = Collections.singletonList(task(owner, owner.chapter));
            }
            default -> throw new IllegalArgumentException();
        }
        if (tasks.isEmpty()) throw problem("该批次没有余下章节。");
        String id = UUID.randomUUID().toString();
        prepared = new Prepared(id, owner, chapter.workTitle(), revision, mode, first, last, queueId, settings, tasks, purpose, workflow != null, template);
        JSONArray chapters = new JSONArray();
        for (Task task : tasks) chapters.put(task.preview());
        return new JSONObject().put("id", id).put("bookTitle", chapter.workTitle()).put("chapters", chapters)
                .put("endpoint", settings.endpoint().toString()).put("model", settings.model());
    }

    private JSONObject start(String id) throws Exception {
        Prepared send = prepared;
        if (send == null || !send.id.equals(id)) throw problem("这次发送确认已失效。");
        prepared = null;
        Owner owner = send.owner;
        Run run = library.transaction(() -> {
            library.requireCurrent(owner.generationArgs());
            var current = library.analysisChapter(owner.work, owner.chapter);
            requireSaved(owner, current, send.revision);
            if (active != null || !send.settings.equals(model.read(send.purpose)) || !send.book.equals(current.workTitle())) throw problem(CHANGED);
            for (Task task : send.tasks) if (!task.equals(task(owner, task.id))) throw problem(CHANGED);
            String queueId = send.queueId;
            Queue queue = queue(owner);
            if (send.mode.equals("range")) {
                if (!send.tasks.equals(range(owner, send.first, send.last)) || queue != null && !queue.status.equals("complete")) throw problem(CHANGED);
                queueId = id;
                db().execSQL("INSERT OR REPLACE INTO knowledge_queues VALUES (?,?,?,'running',?,NULL)",
                        new Object[]{owner.work, owner.generation, id, serialize(send.tasks)});
            } else if (send.mode.equals("resume")) {
                if (queue == null || !queue.id.equals(queueId) || !queue.status.equals("paused")) throw problem(CHANGED);
                Map<String, Task> replacements = new HashMap<>();
                for (Task task : send.tasks) replacements.put(task.id, task);
                List<Task> tasks = new ArrayList<>();
                for (Task task : queue.tasks) {
                    Task updated = task.done ? task : replacements.get(task.id);
                    if (updated == null) throw problem(CHANGED);
                    tasks.add(updated);
                }
                db().execSQL("UPDATE knowledge_queues SET status='running',tasks=?,message=NULL WHERE id=?", new Object[]{serialize(tasks), queueId});
            }
            return new Run(send, queueId);
        });
        active = run;
        launch(run, 0);
        return null;
    }

    private void pause(Owner owner, String queueId, String notice) {
        db().execSQL("UPDATE knowledge_queues SET status='paused',message=? WHERE work_id=? AND generation=? AND id=? AND status='running'",
                new Object[]{notice, owner.work, owner.generation, queueId});
    }

    private record Dispatch(String body, boolean reused) {}

    private void launch(Run run, int index) {
        if (stopping || index == run.send.tasks.size()) { active = null; return; }
        Owner owner = run.send.owner;
        Task task = run.send.tasks.get(index);
        String batchId = run.send.workflow ? run.send.id : UUID.randomUUID().toString();
        try {
            Dispatch dispatch = library.transaction(() -> {
                library.requireCurrent(owner.generationArgs());
                if (run.queueId != null) {
                    Queue queue = queue(owner);
                    if (queue == null || !queue.id.equals(run.queueId) || !queue.status.equals("running")) return null;
                }
                var chapter = library.analysisChapter(owner.work, task.id);
                if (!run.send.settings.equals(model.read(run.send.purpose)) || !run.send.book.equals(chapter.workTitle()) ||
                        !task.title.equals(chapter.chapterTitle()) || task.revision != chapter.revision() || chapter.hasDraft()
                        || !task.digest.equals(DeviceCharacters.hash(chapter.body()))
                        || (run.send.mode.equals("auto") ? !allowed(owner, run.send.settings.summary())
                        : run.queueId == null && !library.currentAnalysisChapter(task.id))) throw problem(CHANGED);
                if (!run.send.workflow && completed(owner, task, run.send.settings.model())) {
                    advance(run, task, true);
                    return new Dispatch(null, true);
                }
                db().execSQL("INSERT INTO knowledge_batches VALUES (?,?,?,?,?,?,?,'running',NULL)",
                        new Object[]{batchId, owner.work, task.id, owner.generation, task.revision, task.digest, run.send.settings.model()});
                return new Dispatch(chapter.body(), false);
            });
            if (dispatch == null) { active = null; return; }
            if (dispatch.reused()) { launch(run, index + 1); changed.run(); return; }
            inFlight = batchId;
            network.execute(() -> {
                if (!stopping) enqueue(run, index, batchId, provider.requestKnowledge(run.send.settings, dispatch.body(), run.send.template));
            });
        } catch (Exception error) {
            fail(run, batchId, error instanceof DeviceBackups.Feedback ? error.getMessage() : "无法处理当前章，请核对本机书库。");
        }
    }

    private synchronized void enqueue(Run run, int index, String id, DeviceAnalysisProvider.Outcome outcome) {
        if (!stopping) storage.execute(() -> finish(run, index, id, outcome));
    }

    synchronized void stopAcceptingResults() { stopping = true; }

    void interruptOnStorageThread() {
        network.shutdown();
        if (active == null) return;
        try {
            library.transaction(() -> {
                if (inFlight != null) db().execSQL("UPDATE knowledge_batches SET status='interrupted' WHERE id=? AND status='running'",
                        new Object[]{inFlight});
                if (active.queueId != null) pause(active.send.owner, active.queueId, INTERRUPTED);
                return null;
            });
        } catch (Exception unavailable) {
            // 重开后根据落盘状态重新核对剩余章节。
        }
    }

    private void fail(Run run, String id, String notice) {
        failed.add(id);
        active = null;
        inFlight = null;
        if (run.queueId != null) {
            try { pause(run.send.owner, run.queueId, notice); }
            catch (Exception unavailable) { failed.add(run.queueId); }
        }
        if (!stopping) changed.run();
    }

    private void advance(Run run, Task finished, boolean success) throws Exception {
        Owner owner = run.send.owner;
        if (success && !run.send.workflow) db().execSQL("DELETE FROM knowledge_auto_pending WHERE work_id=? AND generation=? AND chapter_id=? "
                + "AND json_extract(task,'$.revision')=? AND json_extract(task,'$.digest')=?",
                new Object[]{owner.work, owner.generation, finished.id, finished.revision, finished.digest});
        if (run.queueId == null) return;
        if (!success) {
            pause(owner, run.queueId, "当前章分析失败，核对余下章节后可重试。");
            return;
        }
        Queue queue = queue(owner);
        if (queue == null || !queue.id.equals(run.queueId)) return;
        List<Task> tasks = new ArrayList<>();
        boolean complete = true;
        for (Task task : queue.tasks) {
            Task next = task.id.equals(finished.id) ? new Task(task.id, task.title, task.revision, task.digest, true) : task;
            tasks.add(next);
            complete &= next.done;
        }
        db().execSQL("UPDATE knowledge_queues SET tasks=?,status=?,message=? WHERE id=?",
                new Object[]{serialize(tasks), complete ? "complete" : queue.status, complete ? null : queue.message, queue.id});
    }

    private void finish(Run run, int index, String id, DeviceAnalysisProvider.Outcome outcome) {
        if (stopping || active != run || !id.equals(inFlight)) return;
        try {
            library.transaction(() -> {
                JSONObject result = outcome.result();
                if (result != null && run.send.workflow) result.put("workflow", true);
                db().execSQL("UPDATE knowledge_batches SET status=?,result=? WHERE id=? AND status='running'",
                        new Object[]{result == null ? "failed" : "complete", result == null ? null : result.toString(), id});
                advance(run, run.send.tasks.get(index), result != null);
                return null;
            });
            inFlight = null;
            if (outcome.result() == null) active = null;
            else launch(run, index + 1);
            changed.run();
        } catch (Exception unavailable) {
            fail(run, id, "无法保存本机结果，请核对余下章节。");
        }
    }

    private JSONObject result(String id) throws Exception {
        return new JSONObject(DatabaseUtils.stringForQuery(db(), "SELECT result FROM knowledge_batches WHERE id=?", new String[]{id}));
    }

    private JSONObject confirmGroup(Owner owner, DeviceLibrary.AnalysisChapter chapter, JSONObject args) throws Exception {
        JSONArray items = args.getJSONArray("decisions");
        if (items.length() == 0 || items.length() > 100) throw problem("请选择同一批次的不同候选。");
        Set<Integer> indices = new HashSet<>();
        List<JSONObject> decisions = new ArrayList<>();
        String batch = args.getString("batchId");
        long revision = args.getLong("revision");
        for (int i = 0; i < items.length(); i++) {
            JSONObject row = items.getJSONObject(i);
            if (!owner.work.equals(row.getString("workId")) || !owner.chapter.equals(row.getString("chapterId"))
                    || !owner.generation.equals(row.getString("generation")) || !batch.equals(row.getString("batchId"))
                    || revision != row.getLong("revision") || !row.getString("action").equals("accept")
                    || !indices.add(row.getInt("candidateIndex"))) throw problem("请选择同一批次的不同候选。");
            decisions.add(row);
        }
        decisions.sort((a, b) -> Boolean.compare(b.optString("kind").equals("event"), a.optString("kind").equals("event")));
        String warning = null;
        for (JSONObject decision : decisions) {
            JSONObject result = candidate("knowledgeDecide", owner, chapter, decision);
            if (!result.getString("disposition").equals("accepted")) throw problem("所选候选中已有被忽略的条目。");
            if (result.has("warning")) warning = result.getString("warning");
        }
        return new JSONObject().put("warning", warning);
    }

    private JSONObject candidate(String operation, Owner owner, DeviceLibrary.AnalysisChapter chapter, JSONObject args) throws Exception {
        requireSaved(owner, chapter, args.getLong("revision"));
        String id = args.getString("batchId"), digest = DeviceCharacters.hash(chapter.body());
        try (Cursor row = db().rawQuery("SELECT revision,digest FROM knowledge_batches WHERE id=? AND work_id=? AND chapter_id=? "
                + "AND generation=? AND status='complete'", new String[]{id, owner.work, owner.chapter, owner.generation})) {
            if (!row.moveToFirst() || row.getLong(0) != chapter.revision() || !digest.equals(row.getString(1))) throw problem(CHANGED);
        }
        JSONObject result = result(id);
        JSONObject item = result.getJSONArray("candidates").optJSONObject(args.getInt("candidateIndex"));
        if (item == null) throw problem("找不到这条候选。");
        DeviceCharacters people = new DeviceCharacters(db());
        DeviceWorld world = new DeviceWorld(db());
        DevicePlot plot = new DevicePlot(db());
        String quote = item.getString("quote");
        if (operation.equals("knowledgeReview")) return new JSONObject().put("positions", DeviceAnalysis.positions(chapter.body(), quote))
                .put("people", people.people(owner.work, false)).put("entries", world.entries(owner.work, false)).put("clues", plot.clues(owner.work));

        String action = args.getString("action"), previous = item.optString("disposition"), warning = null;
        if (!action.equals("accept") && !action.equals("ignore")) throw new IllegalArgumentException();
        if (!previous.isEmpty()) return new JSONObject().put("disposition", previous);
        if (action.equals("accept")) {
            String kind = args.getString("kind");
            if (!DeviceAnalysisProvider.knowledgeKind(kind) || !DeviceAnalysisProvider.knowledgeMode(kind).equals(DeviceAnalysisProvider.knowledgeMode(item.getString("kind"))))
                throw problem("请按候选类别确认。");
            String text = DeviceAnalysisProvider.trimText(args.getString("text").replace("\r\n", "\n").replace('\r', '\n'));
            if (!(kind.equals("summary") ? DeviceAnalysisProvider.validText(text, 4000) : DeviceAnalysisProvider.title(text)))
                throw problem("请输入有效的摘要或条目名称。");
            for (String edge : new String[]{"start", "end"}) {
                if (!(args.opt(edge) instanceof Number value) || value.doubleValue() != value.intValue())
                    throw problem("请选择完整且非空的原文。");
            }
            var at = DeviceCharacters.select(new DeviceCharacters.Chapter(chapter.body(), chapter.revision(), digest), args);
            if (!chapter.body().substring(at.start(), at.end()).equals(quote))
                throw problem("所选文字与候选原句不一致，请重新选择出处。");
            warning = library.protectEdit();
            String targetId = args.optString("targetId");
            JSONObject resolution = new JSONObject().put("kind", kind).put("text", text);
            switch (kind) {
                case "summary" -> new DeviceSummaries(db()).put(new JSONObject().put("id", UUID.randomUUID().toString())
                        .put("revision", chapter.revision()).put("text", text)
                        .put("evidence", DeviceCharacters.capture(owner.chapter, chapter.body(), at, digest)), owner.work);
                case "event", "clue" -> {
                    JSONObject record = plot.accept(owner.work, kind, text,
                            DeviceCharacters.capture(owner.chapter, chapter.body(), at, digest), targetId);
                    targetId = record.getString("id");
                    resolution.put("text", record.getString("name"));
                }
                case "personState", "itemState", "relationship", "question" -> {
                    JSONObject fact = new JSONObject(args.getJSONObject("fact").toString());
                    String field = fact.getString("field");
                    boolean correct = switch (kind) {
                        case "personState" -> field.matches("age|identity|rank|location|faction|affection|life");
                        case "itemState" -> field.matches("owner|holder|quantity|consumption");
                        default -> kind.equals(field);
                    };
                    if (!correct || !owner.chapter.equals(fact.getString("revealChapterId")))
                        throw problem("请选择候选所属的状态维度与揭示章。");
                    if (args.has("eventIndex")) {
                        JSONObject event = result.getJSONArray("candidates").optJSONObject(args.getInt("eventIndex"));
                        JSONObject linked = event == null ? null : event.optJSONObject("resolution");
                        if (linked == null || !linked.getString("kind").equals("event"))
                            throw problem("请同时确认所关联的事件。");
                        fact.put("eventId", linked.getString("targetId"));
                    }
                    targetId = UUID.randomUUID().toString();
                    fact.put("id", targetId).put("evidence", DeviceCharacters.capture(owner.chapter, chapter.body(), at, digest));
                    new DeviceContinuity(db()).put(owner.work, fact);
                }
                case "person" -> {
                    String alias = DeviceAnalysisProvider.trimText(args.optString("alias"));
                    if (!alias.isEmpty() && !DeviceAnalysisProvider.title(alias)) throw problem("请输入有效的人物别名。");
                    if (targetId.isEmpty()) targetId = people.save(owner.work,
                            new JSONObject().put("name", text).put("aliases", new JSONArray()).put("notes", ""));
                    JSONObject target = new JSONObject().put("name", text).put("id", targetId);
                    people.acceptAnalysis(owner.work, owner.chapter, chapter, digest, new JSONObject(args.toString())
                            .put("kind", "mention").put("target", target).put("alias", alias), quote, false);
                    if (!alias.isEmpty()) resolution.put("alias", alias);
                }
                default -> {
                    if (targetId.isEmpty()) {
                        targetId = UUID.randomUUID().toString();
                        world.saveEntry(owner.work, new JSONObject().put("id", targetId).put("name", text).put("kind", kind)
                                .put("aliases", new JSONArray()).put("description", ""));
                    } else {
                        JSONObject target = world.card(owner.work, targetId);
                        if (!text.equals(target.getString("name")) || !kind.equals(target.getString("kind")))
                            throw problem("设定名称或类别已变化，请重新核对归属。");
                    }
                    world.changeSource(owner.work, new JSONObject().put("action", "register").put("entryId", targetId)
                            .put("selection", new JSONObject(args.toString()).put("chapterId", owner.chapter)));
                }
            }
            if (!kind.equals("summary")) resolution.put("targetId", targetId);
            item.put("resolution", resolution);
        }
        String disposition = action.equals("accept") ? "accepted" : "ignored";
        item.put("disposition", disposition);
        db().execSQL("UPDATE knowledge_batches SET result=? WHERE id=?", new Object[]{result.toString(), id});
        return new JSONObject().put("disposition", disposition).put("warning", warning);
    }
}
