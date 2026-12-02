package cn.workbench.novelwriting;

import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceWorkReview {
    static final String FAILURE = "AI 审稿未能完成。请检查模型连接，或缩小范围后重试。";
    private final DeviceLibrary library;
    private final DeviceModel model;
    private Session session;

    private static final class Session {
        final String token = UUID.randomUUID().toString();
        final String work;
        final String generation;
        final JSONObject scope;
        final JSONObject input;
        final DeviceModel.Settings settings;
        final String purpose;
        final JSONObject workflow;
        final JSONObject focus;
        DeviceAnalysisProvider.BookRequest request;

        Session(String work, String generation, JSONObject scope, JSONObject input, DeviceModel.Settings settings, String purpose,
                JSONObject workflow, JSONObject focus) {
            this.work = work;
            this.generation = generation;
            this.scope = scope;
            this.input = input;
            this.settings = settings;
            this.purpose = purpose;
            this.workflow = workflow;
            this.focus = focus;
        }
    }

    record Job(String token, DeviceAnalysisProvider.BookRequest request) {}

    DeviceWorkReview(DeviceLibrary library, DeviceModel model) {
        this.library = library;
        this.model = model;
    }

    static JSONObject status(String status) throws Exception { return new JSONObject().put("status", status); }

    JSONObject execute(String operation, JSONObject args) throws Exception {
        if ("cancel".equals(operation)) {
            cancel(args.getString("token"));
            return null;
        }
        if (!"prepare".equals(operation)) throw new IllegalArgumentException();
        library.requireCurrent(args);
        if (session != null) cancel(session.token);
        String work = args.getString("workId");
        JSONObject scope = args.getJSONObject("scope"), workflow = args.optJSONObject("workflow");
        JSONObject focus = args.has("focus") ? readFocus(args.getJSONObject("focus")) : null;
        if (scope.getString("kind").equals("range") != (focus != null) || workflow != null && focus != null) throw invalidScope();
        String purpose = workflow == null ? "review" : DeviceWorkflows.role(workflow);
        JSONObject input = capture(work, scope, workflow, focus);
        JSONArray chapters = input.getJSONArray("chapters");
        boolean hasText = false;
        for (int i = 0; i < chapters.length(); i++) {
            if (!DeviceAnalysisProvider.trimText(chapters.getJSONObject(i).getString("body")).isEmpty()) {
                hasText = true;
                break;
            }
        }
        if (!hasText) return status("empty");
        DeviceModel.Settings settings;
        try { settings = model.read(purpose); }
        catch (DeviceBackups.Feedback error) { if (workflow == null) throw error; return status("settings"); }
        if (settings == null) return status("settings");
        session = new Session(work, library.generation(), scope, input, settings, purpose, workflow, focus);
        return status("ready").put("token", session.token).put("endpoint", settings.endpoint().toString())
                .put("model", settings.model()).put("input", input);
    }

    private static JSONObject readFocus(JSONObject focus) throws Exception {
        String tone = focus.optString("tone"), dimension = focus.optString("dimension");
        String instruction = DeviceWorkflows.text(focus, "instruction", 1000);
        if (!Set.of("neutral", "encouraging", "direct").contains(tone) ||
                !Set.of("dialogue", "motivation", "pacing", "payoff", "repetition").contains(dimension) ||
                !instruction.isEmpty() && !DeviceAnalysisProvider.validText(instruction, 1000)) throw invalidScope();
        return new JSONObject().put("tone", tone).put("dimension", dimension).put("instruction", instruction);
    }

    private JSONObject capture(String work, JSONObject scope, JSONObject workflow, JSONObject focus) throws Exception {
        String kind = scope.getString("kind"), selected = scope.optString("id");
        if (focus != null) {
            String from = scope.getString("from"), to = scope.getString("to");
            JSONArray all = library.reviewInput(work, "work", "").getJSONArray("chapters"), range = new JSONArray();
            boolean inside = false;
            for (int i = 0; i < all.length(); i++) {
                JSONObject chapter = all.getJSONObject(i);
                String id = chapter.getString("id");
                inside |= id.equals(from);
                if (!inside) continue;
                range.put(chapter);
                if (id.equals(to)) return new JSONObject().put("chapters", range).put("focus", focus);
            }
            return new JSONObject().put("chapters", new JSONArray()).put("focus", focus);
        }
        if (!(kind.equals("chapter") || kind.equals("volume") || kind.equals("work"))) throw invalidScope();
        if (workflow != null) {
            if (!kind.equals("chapter")) throw invalidScope();
            var chapter = library.analysisChapter(work, selected);
            if (chapter.revision() != workflow.getLong("revision") || chapter.hasDraft() || !library.currentAnalysisChapter(selected))
                throw new DeviceBackups.Feedback("已保存正文有变化，请重新预览工作流。");
            JSONArray accepted = workflow.getJSONArray("accepted");
            if (accepted.length() > 100) throw DeviceWorkflows.invalid();
            for (int i = 0; i < accepted.length(); i++) {
                JSONObject item = accepted.getJSONObject(i);
                String quote = DeviceWorkflows.text(item, "quote", 8000);
                DeviceWorkflows.text(item, "text", 4000);
                if (item.length() != 2 || quote.isEmpty() || !chapter.body().contains(quote)) throw DeviceWorkflows.invalid();
            }
        }
        return library.reviewInput(work, kind, selected);
    }

    static DeviceBackups.Feedback invalidScope() {
        return new DeviceBackups.Feedback("审查范围失效，请重新打开作品审查。");
    }

    private boolean current(Session captured) throws Exception {
        return captured.generation.equals(library.generation()) && captured.settings.equals(model.read(captured.purpose)) &&
                captured.input.toString().equals(capture(captured.work, captured.scope, captured.workflow, captured.focus).toString());
    }

    Job begin(String token, DeviceAnalysisProvider provider) throws Exception {
        Session captured = session;
        if (captured == null || !captured.token.equals(token) || captured.request != null) return null;
        try {
            if (!current(captured)) {
                session = null;
                return null;
            }
            JSONObject input = captured.input;
            if (captured.workflow != null) {
                JSONObject template = captured.workflow.has("template") ?
                        DeviceWorkflows.material(captured.workflow.getJSONObject("template")) : null;
                input = new JSONObject(input.toString()).put("template", template).put("accepted", captured.workflow.getJSONArray("accepted"));
            }
            captured.request = provider.beginReview(captured.settings, input);
            return new Job(token, captured.request);
        } catch (Exception error) {
            session = null;
            throw error;
        }
    }

    JSONObject finish(Job job, DeviceAnalysisProvider.Outcome outcome) throws Exception {
        Session captured = session;
        if (captured == null || !captured.token.equals(job.token())) return status("stale");
        session = null;
        if (!current(captured)) return status("stale");
        if (outcome.result() != null) return status("ready").put("content", outcome.result().getString("content"));
        if ("structure".equals(outcome.failure())) return status("invalid");
        throw new DeviceBackups.Feedback(FAILURE);
    }

    private void cancel(String token) {
        if (session == null || !session.token.equals(token)) return;
        if (session.request != null) session.request.call.cancel();
        session = null;
    }
}
