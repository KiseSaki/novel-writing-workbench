package cn.workbench.novelwriting;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceWritingTools {
    private static final String[] LEVELS = {"chapter", "volume", "work"};
    private final DeviceLibrary library;
    private final DeviceModel model;
    private Session session;

    private static final class Session {
        final JSONObject scope, catalog;
        Prepared prepared;
        JSONArray options;
        StyleSession style;
        boolean running, used;

        Session(JSONObject scope, JSONObject catalog) {
            this.scope = scope;
            this.catalog = catalog;
        }
    }

    private record Prepared(String token, JSONObject request, JSONObject input, DeviceModel.Settings settings) {}
    record Job(String id, String task, JSONObject input, DeviceModel.Settings settings) {}
    private static final class StyleSession {
        final JSONObject previous;
        StylePrepared prepared;
        JSONObject candidate;
        boolean running;

        StyleSession(JSONObject previous) { this.previous = previous; }
    }
    private record StylePrepared(String token, JSONArray chapters, JSONArray people, JSONObject input, DeviceModel.Settings settings) {}
    record StyleJob(String id, String token, JSONObject input, JSONArray samples, DeviceModel.Settings settings) {}

    DeviceWritingTools(DeviceLibrary library, DeviceModel model) {
        this.library = library;
        this.model = model;
    }

    static DeviceBackups.Feedback stale() { return feedback("正文、选区或资料已变化，请回到正文重新打开 AI 创作。"); }

    private static String direction(String task) {
        return switch (task) {
            case "brainstorm" -> "给出不同的剧情走向，并写出各自的可落笔片段。";
            case "unblock" -> "用作者所选的已有线索提出带硬条件的解卡走向。";
            case "outline" -> "依据选定设定生成可分步实施的大纲。";
            case "reverse" -> "从提供的正文反推事件和转折，按原文顺序整理大纲。";
            case "continue" -> "紧接原段续写，保持视角、时态和已有事实。";
            case "expand" -> "扩写原段的动作、感官和因果，保留情节。";
            case "polish" -> "润色原段，保持原意、叙事视角和作者语气。";
            case "dialogue" -> "以资料中指定的人物视角写可落笔的对话。人物掌握的事实仅限所列知情内容，部分知情不得补全，未列事实不得猜成已知。";
            case "roleplay" -> "只扮演指定人物，用第一人称试演一回合对白。依据作者给定语气与该人物在目标章已掌握的内容回应，不代说其他人物的话，不补全部分知情，不假定知道其余事实。";
            case "scene" -> "写出可落笔的场景，明确目标、阻力和转折。";
            default -> null;
        };
    }

    private static String levelName(String level) {
        return switch (level) { case "chapter" -> "章纲"; case "volume" -> "卷纲"; case "work" -> "总纲"; default -> null; };
    }

    private static boolean blank(String text) { return DeviceAnalysisProvider.trimText(text).isEmpty(); }

    private static DeviceBackups.Feedback feedback(String message) { return new DeviceBackups.Feedback(message); }

    static boolean sameOutline(JSONObject current, JSONObject previous) throws Exception {
        return current.getLong("revision") == previous.getLong("revision") &&
                current.getString("body").equals(previous.getString("body"));
    }

    private static String fragment(String text, int start, int end) throws Exception {
        if (start < 0 || end < start || end > text.length()
                || start < text.length() && Character.isLowSurrogate(text.charAt(start))
                || end < text.length() && Character.isLowSurrogate(text.charAt(end))) throw stale();
        String part = text.substring(start, end);
        if (part.indexOf(0) >= 0 || !StandardCharsets.UTF_8.newEncoder().canEncode(part)) throw stale();
        return part;
    }

    private static int offset(JSONObject input, String key) throws Exception {
        Object value = input.get(key);
        if (!(value instanceof Number number) || number.doubleValue() != number.intValue() || number.intValue() < 0)
            throw stale();
        return number.intValue();
    }

    private static String text(JSONObject input, String key) throws Exception {
        Object value = input.get(key);
        if (value instanceof String string) return string;
        throw stale();
    }

    private Session owned(String id) throws Exception {
        if (session == null || !session.catalog.getString("id").equals(id)) throw stale();
        return session;
    }

    JSONObject execute(String operation, JSONObject args) throws Exception {
        if ("cancel".equals(operation)) {
            if (session != null && session.catalog.getString("id").equals(args.getString("id"))) session = null;
            return null;
        }
        return library.transaction(() -> switch (operation) {
            case "open" -> open(args);
            case "prepare" -> prepare(args);
            case "apply" -> apply(args);
            case "styleState" -> styleState(args);
            case "stylePrepare" -> stylePrepare(args);
            case "styleSave" -> styleSave(args);
            default -> throw new IllegalArgumentException();
        });
    }

    private JSONObject open(JSONObject scope) throws Exception {
        JSONObject saved = library.writingChapter(scope);
        String chapterTitle = saved.getString("title"), body = saved.getString("body");
        String original = fragment(body, offset(scope, "start"), offset(scope, "end"));
        JSONObject outlines = saved.getJSONObject("outlines");
        JSONObject settings = model.summary("writing");
        JSONObject service = settings.getBoolean("hasKey") ? settings : null;
        String work = scope.getString("workId");
        JSONObject catalog = new JSONObject().put("id", UUID.randomUUID().toString()).put("chapterTitle", chapterTitle)
                .put("original", original).put("materials", materials(scope, chapterTitle, outlines))
                .put("outlines", outlines).put("service", service == null ? JSONObject.NULL : service)
                .put("roleplayReady", model.summary("roleplay").getBoolean("hasKey")).put("styleReady", model.summary("style").getBoolean("hasKey"))
                .put("perspectiveOptions", new DeviceSecrets(library.getWritableDatabase()).catalog(work))
                .put("styleVoices", DeviceStyleProfiles.voices(styles().read(work)));
        session = new Session(scope, catalog);
        return catalog;
    }

    private static void append(StringBuilder builder, String value) {
        if (value.isEmpty()) return;
        if (builder.length() != 0) builder.append('\n');
        builder.append(value);
    }

    private static void add(JSONArray materials, String id, String label, String text) throws Exception {
        if (!blank(text)) materials.put(new JSONObject().put("id", id).put("label", label).put("text", text));
    }

    private void profiles(JSONArray materials, JSONArray records, boolean person) throws Exception {
        for (int index = 0; index < records.length(); index++) {
            JSONObject record = records.getJSONObject(index);
            String name = record.getString("name");
            StringBuilder values = new StringBuilder(name);
            JSONArray aliases = record.getJSONArray("aliases");
            for (int alias = 0; alias < aliases.length(); alias++) append(values, aliases.getString(alias));
            append(values, record.optString(person ? "notes" : "description"));
            JSONObject details = person ? record.optJSONObject("details") : null;
            if (details != null) {
                var keys = details.keys();
                while (keys.hasNext()) append(values, details.getString(keys.next()));
            }
            add(materials, (person ? "person:" : "world:") + record.getString("id"), (person ? "人物 · " : "设定 · ") + name, values.toString());
        }
    }

    private JSONArray materials(JSONObject scope, String chapterTitle, JSONObject outlines) throws Exception {
        String workId = scope.getString("workId"), id = scope.getString("chapterId"), body = scope.getString("body");
        var db = library.getWritableDatabase();
        JSONArray result = new JSONArray();
        profiles(result, new DeviceCharacters(db).people(workId, false), true);
        profiles(result, new DeviceWorld(db).entries(workId, false), false);
        var saved = new DeviceLibrary.AnalysisChapter("", chapterTitle, scope.getLong("revision"), body, false);
        JSONArray summaries = new DeviceSummaries(db).list(id, saved, DeviceCharacters.hash(body));
        for (int i = 0; i < summaries.length(); i++) {
            JSONObject summary = summaries.getJSONObject(i);
            if (!summary.getBoolean("stale"))
                add(result, "summary:" + summary.getString("id"), "确认摘要 · " + chapterTitle, summary.getString("text"));
        }
        for (String level : LEVELS)
            add(result, "outline:" + level, levelName(level), outlines.getJSONObject(level).getString("body"));
        return result;
    }

    private static Map<String, JSONObject> indexed(JSONArray items) throws Exception {
        Map<String, JSONObject> result = new HashMap<>();
        for (int index = 0; index < items.length(); index++) {
            JSONObject item = items.getJSONObject(index);
            result.put(item.getString("id"), item);
        }
        return result;
    }

    private JSONObject input(Session current, JSONObject request) throws Exception {
        JSONObject saved = library.writingChapter(current.scope);
        String task = text(request, "task"), instruction = text(request, "instruction");
        if (request.has("stylePeople") && !task.equals("continue") && !task.equals("polish")) throw stale();
        JSONArray selected = request.getJSONArray("materials"), requested = request.getJSONArray("sources");
        if (direction(task) == null || instruction.length() > 2_000 || instruction.indexOf(0) >= 0
                || !StandardCharsets.UTF_8.newEncoder().canEncode(instruction) || selected.length() > 32 || requested.length() > 12)
            throw feedback("请缩小资料范围，或将创作要求控制在 2000 字以内。");
        JSONObject constraints = null;
        if (task.equals("unblock")) constraints = constraints(request.optJSONObject("constraints"));
        else if (request.has("constraints")) throw stale();
        if ("dialogue".equals(task) || "roleplay".equals(task)) {
            JSONObject view = request.optJSONObject("perspective");
            if (view == null || selected.length() != 0 || requested.length() != 0)
                throw feedback("请为对话辅助选择本书的目标章和视角人物。");
            JSONArray confirmed = new JSONArray();
            JSONObject perspective = new DeviceSecrets(library.getWritableDatabase())
                    .perspective(current.scope.getString("workId"), view, confirmed);
            JSONObject input = new JSONObject().put("task", task).put("instruction", instruction).put("original", "")
                    .put("materials", confirmed).put("sources", new JSONArray()).put("perspective", perspective);
            if (input.toString().length() > 30_000) throw feedback("已确认的知情内容超出发送上限，请缩短知情记录。");
            return input;
        }
        if (!request.isNull("perspective")) throw stale();
        Set<String> seen = new HashSet<>();
        var earlier = indexed(current.catalog.getJSONArray("materials"));
        var latest = indexed(materials(current.scope, saved.getString("title"), saved.getJSONObject("outlines")));
        JSONArray materials = new JSONArray(), sources = new JSONArray();
        for (int index = 0; index < selected.length(); index++) {
            String id = selected.getString(index);
            JSONObject first = earlier.get(id), now = latest.get(id);
            if (!seen.add(id) || first == null || now == null || !first.toString().equals(now.toString())) throw stale();
            materials.put(new JSONObject().put("label", first.getString("label")).put("text", first.getString("text")));
        }
        for (int index = 0; index < requested.length(); index++) {
            JSONObject source = requested.getJSONObject(index);
            var found = library.analysisChapter(current.scope.getString("workId"), source.getString("chapterId"));
            String quote = text(source, "quote");
            if (found.revision() != source.getLong("revision") || blank(quote)
                    || !fragment(found.body(), offset(source, "start"), offset(source, "end")).equals(quote)) throw stale();
            sources.put(new JSONObject().put("label", found.chapterTitle()).put("text", quote));
        }
        String original = current.catalog.getString("original");
        boolean needsText = task.equals("reverse") || task.equals("continue") || task.equals("expand") || task.equals("polish");
        if (blank(original) && sources.length() == 0 && needsText)
            throw feedback("这项任务需要正文选段。请从正文选择一段，或通过全书检索加入原句。");
        if (task.equals("outline") && blank(instruction) && materials.length() == 0)
            throw feedback("请选择用于生纲的设定资料，或填写创作要求。");
        if (constraints == null && blank(original) && blank(instruction) && materials.length() == 0 && sources.length() == 0)
            throw feedback("请选择原文或资料，也可以填写创作要求。");
        JSONObject input = new JSONObject().put("task", task).put("instruction", instruction).put("original", original)
                .put("materials", materials).put("sources", sources).put("constraints", constraints);
        if (request.has("stylePeople")) {
            String work = current.scope.getString("workId");
            input.put("style", DeviceStyleProfiles.materials(styles().read(work), stylePeople(work), request.getJSONArray("stylePeople")));
        }
        if (input.toString().length() > 30_000) throw feedback("发送范围超过上限，请缩短选段或减少资料。");
        return input;
    }

    private static JSONObject constraints(JSONObject request) throws Exception {
        var invalid = feedback("请填写至少一项硬条件。每类最多 8 条，每条不超过 200 字。");
        if (request == null) throw invalid;
        JSONObject result = new JSONObject();
        int count = 0;
        for (String kind : new String[]{"required", "forbidden"}) {
            JSONArray raw = request.optJSONArray(kind), lines = new JSONArray();
            if (raw == null || raw.length() > 8) throw invalid;
            Set<String> seen = new HashSet<>();
            for (int i = 0; i < raw.length(); i++) {
                if (!(raw.get(i) instanceof String text) || text.indexOf('\r') >= 0 || text.indexOf('\n') >= 0) throw invalid;
                String line = DeviceAnalysisProvider.trimText(text);
                if (!DeviceAnalysisProvider.validText(line, 200) || !seen.add(line)) throw invalid;
                lines.put(line);
            }
            count += lines.length();
            result.put(kind, lines);
        }
        if (count == 0) throw invalid;
        return result;
    }

    private JSONObject prepare(JSONObject request) throws Exception {
        Session current = owned(request.getString("id"));
        if (current.running || current.used) throw stale();
        current.prepared = null;
        JSONObject input = input(current, request);
        DeviceModel.Settings settings = model.read("roleplay".equals(input.getString("task")) ? "roleplay" : "writing");
        if (settings == null) throw feedback("请先在模型设置中填写 HTTPS 服务和本机密钥。");
        String token = UUID.randomUUID().toString();
        JSONObject preview = new JSONObject(input.toString()).put("token", token)
                .put("endpoint", settings.endpoint().toString()).put("model", settings.model());
        current.options = null;
        current.prepared = new Prepared(token, request, input, settings);
        return preview;
    }

    Job begin(JSONObject args) throws Exception {
        return library.transaction(() -> {
            String id = args.getString("id");
            Session current = owned(id);
            Prepared prepared = current.prepared;
            if (current.running || prepared == null || !prepared.token.equals(args.getString("token"))) throw stale();
            current.prepared = null;
            JSONObject input = input(current, prepared.request);
            DeviceModel.Settings settings = model.read("roleplay".equals(input.getString("task")) ? "roleplay" : "writing");
            if (!prepared.input.toString().equals(input.toString()) || !prepared.settings.equals(settings)) throw stale();
            current.running = true;
            return new Job(id, input.getString("task"), input, settings);
        });
    }

    DeviceAnalysisProvider.Outcome generate(Job job, DeviceAnalysisProvider provider) {
        return provider.requestWriting(job.settings, job.input, direction(job.task));
    }

    JSONObject finish(Job job, DeviceAnalysisProvider.Outcome outcome) throws Exception {
        Session current = owned(job.id);
        current.running = false;
        if (outcome.failure() != null) throw feedback(outcome.failure().equals("structure")
                ? "模型没有返回可读的候选。可以重新预览发送。"
                : "未能收到模型回复。可以继续写作，稍后重新预览发送。");
        current.options = outcome.result().getJSONArray("options");
        return outcome.result();
    }

    private DeviceStyleProfiles styles() { return new DeviceStyleProfiles(library.getWritableDatabase()); }

    private Map<String, String> stylePeople(String work) throws Exception {
        return DeviceStyleProfiles.people(new DeviceSecrets(library.getWritableDatabase()).catalog(work).getJSONArray("people"));
    }

    private Session styleOwner(JSONObject args) throws Exception {
        Session current = owned(args.getString("id"));
        library.writingChapter(current.scope);
        return current;
    }

    private JSONObject styleState(JSONObject args) throws Exception {
        Session current = styleOwner(args);
        String work = current.scope.getString("workId");
        DeviceStyleProfiles profiles = styles();
        JSONObject previous = profiles.read(work), state = profiles.state(library, work, previous);
        if (current.style != null && current.style.running) throw DeviceStyleProfiles.stale();
        current.style = new StyleSession(previous);
        return state;
    }

    private JSONObject stylePrepare(JSONObject args) throws Exception {
        Session current = styleOwner(args);
        StyleSession style = current.style;
        if (style == null || style.running) throw DeviceStyleProfiles.stale();
        style.prepared = null;
        style.candidate = null;
        String work = current.scope.getString("workId");
        JSONArray chapters = args.getJSONArray("chapters"), people = args.getJSONArray("people");
        JSONObject input = DeviceStyleProfiles.input(library, work, chapters, people, stylePeople(work));
        DeviceModel.Settings settings = model.read("style");
        if (settings == null) throw feedback("请先在模型设置中填写 HTTPS 服务和本机密钥。");
        String token = UUID.randomUUID().toString();
        JSONObject preview = new JSONObject(input.toString()).put("token", token)
                .put("endpoint", settings.endpoint().toString()).put("model", settings.model());
        style.prepared = new StylePrepared(token, chapters, people, input, settings);
        return preview;
    }

    StyleJob beginStyle(JSONObject args) throws Exception {
        return library.transaction(() -> {
            Session current = styleOwner(args);
            StyleSession style = current.style;
            StylePrepared prepared = style == null ? null : style.prepared;
            if (prepared == null || style.running || !prepared.token.equals(args.getString("token"))) throw DeviceStyleProfiles.stale();
            style.prepared = null;
            String work = current.scope.getString("workId");
            JSONObject input = DeviceStyleProfiles.input(library, work, prepared.chapters, prepared.people, stylePeople(work));
            DeviceModel.Settings settings = model.read("style");
            if (!prepared.input.toString().equals(input.toString()) || !prepared.settings.equals(settings)) throw DeviceStyleProfiles.stale();
            JSONArray samples = DeviceStyleProfiles.sources(input);
            style.running = true;
            return new StyleJob(args.getString("id"), prepared.token, input, samples, settings);
        });
    }

    JSONObject finishStyle(StyleJob job, DeviceAnalysisProvider.Outcome outcome) throws Exception {
        StyleSession style = owned(job.id).style;
        style.running = false;
        if (outcome.failure() != null) throw feedback(outcome.failure().equals("structure")
                ? "模型没有返回有效的文风候选。可以重新预览发送。" : "未能收到模型回复。可以稍后重新预览发送。");
        style.candidate = new JSONObject().put("token", job.token).put("samples", job.samples).put("draft", outcome.result());
        return style.candidate;
    }

    private JSONObject styleSave(JSONObject args) throws Exception {
        Session current = styleOwner(args);
        StyleSession style = current.style;
        String work = current.scope.getString("workId");
        DeviceStyleProfiles profiles = styles();
        JSONObject previous = profiles.read(work);
        if (style == null || style.running || !String.valueOf(style.previous).equals(String.valueOf(previous))) throw DeviceStyleProfiles.stale();
        JSONObject candidate = args.has("token") ? style.candidate : null;
        if (args.has("token") ? candidate == null || !candidate.getString("token").equals(args.getString("token")) : previous == null)
            throw DeviceStyleProfiles.stale();
        JSONObject draft = DeviceStyleProfiles.draft(args.getJSONObject("draft"), stylePeople(work).keySet(), null);
        JSONObject next = DeviceStyleProfiles.confirm(draft, previous, candidate);
        JSONObject result = profiles.state(library, work, next);
        String warning = library.protectEdit();
        profiles.put(work, next);
        return new JSONObject().put("value", result).put("dailyBackupWarning", warning);
    }

    JSONObject writeStyle(JSONObject args) throws Exception {
        JSONObject result = execute("styleSave", args);
        // 事务提交后才替换编辑基准，写入失败可重试。
        owned(args.getString("id")).style = new StyleSession(result.getJSONObject("value").getJSONObject("profile"));
        return result;
    }

    private JSONObject apply(JSONObject args) throws Exception {
        Session current = owned(args.getString("id"));
        if (current.running || current.used) throw stale();
        JSONObject saved = library.writingChapter(current.scope), previous = current.catalog.getJSONObject("outlines");
        JSONObject choice = args.getJSONObject("choice");
        String destination = text(args, "destination"), content;
        boolean generated = choice.has("option");
        if (generated) {
            if (current.options == null) throw stale();
            content = current.options.getJSONObject(offset(choice, "option")).getString("text");
        } else {
            String source = text(choice, "level");
            JSONObject selected = saved.getJSONObject("outlines").getJSONObject(source);
            if (!sameOutline(selected, previous.getJSONObject(source))) throw stale();
            content = selected.getString("body");
        }
        String selected = fragment(content, offset(choice, "start"), offset(choice, "end"));
        if (blank(selected)) throw feedback("请先选择要采用的候选片段。");
        if (destination.equals("insert") || destination.equals("replace")) {
            int end = offset(current.scope, "end"), start = destination.equals("insert") ? end : offset(current.scope, "start");
            if (start == end && destination.equals("replace")) throw feedback("请先从正文选择要替换的选区。");
            JSONObject result = library.adoptWriting(current.scope, start, end, selected);
            String original = saved.getString("body"), changed = original.substring(0, start) + selected + original.substring(end);
            return new JSONObject().put("value", new JSONObject().put("type", "chapter").put("body", changed)
                    .put("start", start).put("end", start + selected.length()).put("revision", result.getLong("revision")))
                    .put("dailyBackupWarning", result.opt("dailyBackupWarning"));
        }
        if (!generated || levelName(destination) == null) throw stale();
        JSONObject result = library.adoptWritingOutline(current.scope, destination, previous.getJSONObject(destination), selected);
        return new JSONObject().put("value", new JSONObject().put("type", "outline").put("level", destination)
                .put("outline", new JSONObject().put("body", result.getString("body")).put("revision", result.getLong("revision"))))
                .put("dailyBackupWarning", result.opt("dailyBackupWarning"));
    }

    JSONObject write(JSONObject args) throws Exception {
        JSONObject result = execute("apply", args);
        // 仅在事务成功返回后消费会话，保存失败可以安全重试。
        owned(args.getString("id")).used = true;
        return result;
    }
}
