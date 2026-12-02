package cn.workbench.novelwriting;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceBookQa {
    static final String FAILURE = "暂时无法完成本书问答。请重新核对发送范围后重试。";
    private static final int MAX_EVIDENCE = 20, MAX_QUOTE = 240;
    private static final String SENTENCE_END = "。！？!?；;\n", CLOSING_QUOTE = "”’」』）】》";
    private static final Pattern QUESTION_WORDS = Pattern.compile("请问|我想知道|本书(?:中|里)?|第一次|最开始|最早|最先|最初|首次|初次"
            + "|首见于?|初见于?|首现|初现|见于|见到|见诸|出场|登场|出现|提及|在哪里|在何处"
            + "|在?哪(?:一|个)?(?:章节?|卷|回|幕|里|处)|第几章|有什么关系|是什么|是多少|怎么样|怎样|什么时候|发生了什么|的|吗|呢");
    private static final Pattern RELATION_QUESTION = Pattern.compile("关系|关联|联系|有关|属于|持有|[和跟与]谁");
    private static final Pattern TERM = Pattern.compile("[\\p{L}\\p{N}]+");
    private final DeviceLibrary library;
    private final DeviceModel model;
    private Session session;

    private record Range(int start, int end) {}
    private record Passage(int order, JSONObject chapter, Range range, String formalId) {}
    private record Occurrence(int person, String kind, Range range) {}
    private record Relation(JSONObject record, String from, String to) {}
    private record Summary(String id, String text, Range range, String chapterId) {}
    private record Capture(JSONObject input, List<Passage> passages, DeviceBookQaFacts.Context facts, List<String> formalIds) {}
    private static final class Session {
        final String token, work, generation, question;
        final Capture context;
        final DeviceModel.Settings settings;
        DeviceAnalysisProvider.BookRequest request;
        final Set<String> accepted = new HashSet<>();

        Session(String token, String work, String generation, String question, Capture context, DeviceModel.Settings settings) {
            this.token = token;
            this.work = work;
            this.generation = generation;
            this.question = question;
            this.context = context;
            this.settings = settings;
        }
    }
    record Job(String token, DeviceAnalysisProvider.BookRequest request) {}

    DeviceBookQa(DeviceLibrary library, DeviceModel model) {
        this.library = library;
        this.model = model;
    }

    static JSONObject status(String status) throws Exception { return new JSONObject().put("status", status); }

    static JSONObject insufficient() throws Exception { return status("insufficient"); }

    private static boolean space(char value) {
        return Character.isWhitespace(value) || Character.isSpaceChar(value) || value == '\ufeff';
    }

    private static int boundary(String body, int offset, int direction) {
        return offset < body.length() && Character.isLowSurrogate(body.charAt(offset)) ? offset + direction : offset;
    }

    private static Range sentence(String body, int at, int length) {
        int start = at, end = at + length;
        int from = Math.max(0, at - 100), to = Math.min(body.length(), at + length + 120);
        while (start > from && SENTENCE_END.indexOf(body.charAt(start - 1)) < 0) start--;
        while (end < to && SENTENCE_END.indexOf(body.charAt(end - 1)) < 0) end++;
        while (end < to && CLOSING_QUOTE.indexOf(body.charAt(end)) >= 0) end++;
        while (start < at && space(body.charAt(start))) start++;
        while (end > at + length && space(body.charAt(end - 1))) end--;
        start = boundary(body, start, -1);
        return new Range(start, boundary(body, Math.min(end, start + MAX_QUOTE - 1), 1));
    }

    private static List<String> names(JSONObject person) throws Exception {
        var result = new ArrayList<String>();
        result.add(person.getString("name"));
        JSONArray aliases = person.getJSONArray("aliases");
        for (int i = 0; i < aliases.length(); i++) result.add(aliases.getString(i));
        return result;
    }

    private static boolean named(List<String> names, String question) {
        for (String name : names) if (!name.isEmpty() && question.contains(name)) return true;
        return false;
    }

    private static List<String> terms(List<String> all) {
        var result = new ArrayList<String>();
        for (String term : new LinkedHashSet<>(all)) {
            if (!term.isEmpty() && term.length() <= 100) result.add(term);
            if (result.size() == 30) break;
        }
        return result;
    }

    private static String rangeKey(int order, Range range) { return order + ":" + range.start + ":" + range.end; }

    private static void add(List<Passage> matches, Set<String> seen, Set<String> ranges, Passage passage) {
        String range = rangeKey(passage.order, passage.range);
        String key = passage.formalId == null ? range : passage.formalId;
        if (matches.size() >= MAX_EVIDENCE || !seen.add(key)) return;
        ranges.add(range);
        matches.add(passage);
    }

    private static Range location(JSONObject chapter, JSONObject record) throws Exception {
        JSONObject location = record.optJSONObject("location");
        if (location == null || chapter.getLong("revision") != location.getLong("revision")) return null;
        String body = chapter.getString("body"), quote = record.getString("quote");
        int start = location.getInt("start"), end = location.getInt("end");
        return start >= 0 && end <= body.length() && end - start == quote.length() && body.startsWith(quote, start)
                ? new Range(start, end) : null;
    }

    private static boolean canRead(JSONObject record) throws Exception {
        int length = record.getString("quote").length();
        return !record.isNull("location") && length > 0 && length <= MAX_QUOTE;
    }

    private static int recordNumber(List<JSONObject> cards, String id) throws Exception {
        for (int i = 0; i < cards.size(); i++) if (id.equals(cards.get(i).getString("id"))) return i + 1;
        return 0;
    }

    private static void addRelations(DeviceWorld world, String work, JSONObject focus, String kind, String question,
                                     boolean asksOne, LinkedHashMap<String, Relation> relations) throws Exception {
        var endpoint = new JSONObject().put("id", focus.getString("id")).put("kind", kind);
        JSONArray references = world.references(work, endpoint);
        for (int i = 0; i < references.length() && relations.size() < 12; i++) {
            JSONObject ref = references.getJSONObject(i);
            String other = ref.getString("otherName"), name = focus.getString("name");
            var names = new ArrayList<String>();
            names.add(other);
            JSONArray aliases = ref.getJSONArray("otherAliases");
            for (int j = 0; j < aliases.length(); j++) names.add(aliases.getString(j));
            if (!named(names, question) && !question.contains(ref.getString("label")) && !asksOne) continue;
            boolean incoming = ref.getBoolean("incoming");
            relations.put(ref.getString("id"), new Relation(ref, incoming ? other : name, incoming ? name : other));
        }
    }

    private List<Summary> summaries(DeviceSummaries store, String work, String question, List<String> terms) throws Exception {
        JSONArray candidates = store.snapshot(work, question, terms);
        var chapters = new HashMap<String, DeviceCharacters.Chapter>();
        var result = new ArrayList<Summary>();
        for (int i = 0; i < candidates.length() && result.size() < 6; i++) {
            JSONObject record = candidates.getJSONObject(i), evidence = record.getJSONObject("evidence");
            int length = evidence.getString("quote").length();
            if (length == 0 || length > MAX_QUOTE) continue;
            String id = evidence.getString("chapterId");
            var chapter = chapters.get(id);
            if (chapter == null) {
                JSONObject saved = library.bookSearchChapter(work, id);
                if (saved == null) continue;
                String body = saved.getString("body");
                chapter = new DeviceCharacters.Chapter(body, saved.getLong("revision"), DeviceCharacters.hash(body));
                chapters.put(id, chapter);
            }
            if (!chapter.digest().equals(evidence.getString("bodyHash"))) continue;
            var anchor = DeviceCharacters.receive(chapter, evidence, null);
            if (anchor != null) result.add(new Summary("summary:" + record.getString("id"),
                    record.getString("text"), new Range(anchor.start(), anchor.end()), id));
        }
        return result;
    }

    private Capture capture(String work, String question, String token) throws Exception {
        var factQuestion = DeviceBookQaFacts.question(question);
        boolean checkFirst = factQuestion != null && factQuestion.kind() == DeviceBookQaFacts.Kind.FIRST;
        boolean checkAge = factQuestion != null && factQuestion.kind() == DeviceBookQaFacts.Kind.AGE;
        var characters = new DeviceCharacters(library.getWritableDatabase());
        var world = new DeviceWorld(library.getWritableDatabase());
        JSONArray profiles = characters.people(work, false);
        var selected = new ArrayList<JSONObject>();
        JSONObject firstProfile = null;
        int firstSubjects = 0, namedPeople = 0;
        for (int i = 0; i < profiles.length(); i++) {
            JSONObject profile = profiles.getJSONObject(i);
            List<String> profileNames = names(profile);
            if (!named(profileNames, question)) continue;
            namedPeople++;
            if (selected.size() < 6) selected.add(profile);
            if (checkFirst && DeviceBookQaFacts.firstSubject(profileNames, question, false) != null) {
                firstSubjects++;
                firstProfile = profile;
            }
        }
        var words = TERM.matcher(QUESTION_WORDS.matcher(question).replaceAll(" "));
        var rawKeywords = new ArrayList<String>();
        while (words.find()) rawKeywords.add(words.group());
        List<String> keywords = terms(rawKeywords);
        JSONArray entries = world.entries(work, false);
        var namedEntries = new ArrayList<JSONObject>();
        JSONObject firstItem = null;
        String itemSubject = null;
        int firstItems = 0;
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.getJSONObject(i);
            List<String> entryNames = names(entry);
            if (!named(entryNames, question)) continue;
            namedEntries.add(entry);
            if (!checkFirst || !entry.getString("kind").equals("item")) continue;
            String subject = DeviceBookQaFacts.firstSubject(entryNames, question, true);
            if (subject != null) {
                firstItems++;
                firstItem = entry;
                itemSubject = subject;
            }
        }
        // 主体必须在完整档案中唯一，避免受发送人数上限影响。
        if (firstSubjects != 1 || firstItems != 0) firstProfile = null;
        if (firstItems != 1 || firstSubjects != 0) firstItem = null;
        if (firstProfile != null && !selected.contains(firstProfile)) selected.set(selected.size() - 1, firstProfile);
        var relations = new LinkedHashMap<String, Relation>();
        boolean asksOne = namedPeople + namedEntries.size() == 1 && RELATION_QUESTION.matcher(question).find();
        for (int i = 0; i < Math.min(6, namedEntries.size()) && relations.size() < 12; i++)
            addRelations(world, work, namedEntries.get(i), "entry", question, asksOne, relations);
        for (JSONObject profile : selected) {
            if (relations.size() >= 12) break;
            addRelations(world, work, profile, "character", question, asksOne, relations);
        }
        var relatedEntries = new HashSet<String>();
        for (Relation link : relations.values()) {
            relatedEntries.add(link.record.getString("fromId"));
            JSONObject to = link.record.getJSONObject("to");
            if (to.getString("kind").equals("entry")) relatedEntries.add(to.getString("id"));
        }
        var worldEntries = new ArrayList<>(namedEntries.subList(0, Math.min(6, namedEntries.size())));
        for (int i = 0; i < entries.length() && worldEntries.size() < 6; i++) {
            JSONObject entry = entries.getJSONObject(i);
            if (worldEntries.contains(entry)) continue;
            String description = entry.getString("description");
            if (relatedEntries.contains(entry.getString("id")) || keywords.stream().anyMatch(term -> term.length() >= 2 && description.contains(term)))
                worldEntries.add(entry);
        }
        if (firstItem != null && !worldEntries.contains(firstItem)) worldEntries.set(worldEntries.size() - 1, firstItem);
        var worldCards = new ArrayList<JSONObject>();
        var worldSources = new ArrayList<List<JSONObject>>();
        JSONArray firstWorldSources = new JSONArray();
        Set<String> occurrenceChapters = new LinkedHashSet<>();
        for (JSONObject entry : worldEntries) {
            JSONObject card = world.card(work, entry.getString("id"));
            worldCards.add(card);
            JSONArray sources = card.getJSONArray("sources");
            if (entry == firstItem) firstWorldSources = sources;
            var eligible = new ArrayList<JSONObject>();
            for (int i = 0; i < sources.length() && eligible.size() < 6; i++) {
                JSONObject source = sources.getJSONObject(i);
                if (canRead(source)) {
                    eligible.add(source);
                    occurrenceChapters.add(source.getString("chapterId"));
                }
            }
            worldSources.add(eligible);
        }
        int firstPerson = -1;
        boolean ageSubjectFound = false;
        var cards = new ArrayList<JSONObject>();
        for (JSONObject profile : selected) {
            if (profile == firstProfile) firstPerson = cards.size();
            if (checkAge && DeviceBookQaFacts.matchesSubject(profile, factQuestion.subject())) ageSubjectFound = true;
            cards.add(characters.card(work, profile.getString("id")));
        }
        JSONObject firstAppearance = null;
        var records = new ArrayList<List<JSONObject>>();
        for (int person = 0; person < cards.size(); person++) {
            JSONArray occurrences = cards.get(person).getJSONArray("occurrences");
            var eligible = new ArrayList<JSONObject>();
            for (int i = 0; i < occurrences.length(); i++) {
                if (eligible.size() >= 6 && (person != firstPerson || firstAppearance != null)) break;
                JSONObject record = occurrences.getJSONObject(i);
                // 找到书中最早的正式出场记录，即使它的原句已经失位。
                boolean first = person == firstPerson && firstAppearance == null && record.getString("kind").equals("appearance");
                if (first) firstAppearance = record;
                if ((eligible.size() < 6 || first) && canRead(record)) {
                    eligible.add(record);
                    occurrenceChapters.add(record.getString("chapterId"));
                }
            }
            records.add(eligible);
        }
        var entityTerms = new ArrayList<String>();
        for (JSONObject card : cards) entityTerms.addAll(names(card));
        for (JSONObject entry : namedEntries) entityTerms.addAll(names(entry));
        List<String> terms = checkAge && factQuestion.subject() != null && !ageSubjectFound ?
                Collections.singletonList(factQuestion.subject()) : entityTerms.isEmpty() ? keywords : terms(entityTerms);
        var summaryTerms = new ArrayList<>(terms);
        for (String keyword : keywords) if (keyword.length() >= 2) summaryTerms.add(keyword);
        var summaries = summaries(new DeviceSummaries(library.getWritableDatabase()), work, question, terms(summaryTerms));
        for (Summary summary : summaries) occurrenceChapters.add(summary.chapterId);
        JSONArray chapters = library.bookQaChapters(work, terms, occurrenceChapters);
        var order = new HashMap<String, Integer>();
        for (int i = 0; i < chapters.length(); i++) order.put(chapters.getJSONObject(i).getString("chapterId"), i);

        var reserved = new HashMap<Integer, List<Occurrence>>();
        Passage firstProof = null;
        for (int person = 0; person < cards.size(); person++) {
            for (JSONObject record : records.get(person)) {
                Integer index = order.get(record.getString("chapterId"));
                if (index == null) continue;
                JSONObject chapter = chapters.getJSONObject(index);
                Range range = location(chapter, record);
                if (range != null) {
                    List<Occurrence> found = reserved.get(index);
                    if (found == null) {
                        found = new ArrayList<>();
                        reserved.put(index, found);
                    }
                    found.add(new Occurrence(person, record.getString("kind"), range));
                    if (record == firstAppearance) firstProof = new Passage(index, chapter, range, null);
                }
            }
        }
        var matches = new ArrayList<Passage>();
        var formalWorld = new ArrayList<Passage>();
        for (List<JSONObject> sources : worldSources) {
            for (JSONObject source : sources) {
                Integer index = order.get(source.getString("chapterId"));
                if (index == null) continue;
                JSONObject chapter = chapters.getJSONObject(index);
                Range range = location(chapter, source);
                if (range != null) formalWorld.add(new Passage(index, chapter, range, "world:" + source.getString("id")));
            }
        }
        Passage firstWorld = null;
        if (firstWorldSources.length() > 0) {
            JSONObject earliest = firstWorldSources.getJSONObject(0);
            String chapterId = earliest.getString("chapterId"), formalId = "world:" + earliest.getString("id");
            Integer index = order.get(chapterId);
            boolean reliable = index != null;
            // 最早一章内如仍有失位的正式记录，无法确认这一章当前的原文先后。
            for (int i = 0; i < firstWorldSources.length() && reliable; i++) {
                JSONObject source = firstWorldSources.getJSONObject(i);
                if (chapterId.equals(source.getString("chapterId")) && location(chapters.getJSONObject(index), source) == null)
                    reliable = false;
            }
            if (reliable) for (Passage passage : formalWorld) if (formalId.equals(passage.formalId)) firstWorld = passage;
        }
        Set<String> seen = new HashSet<>(), ranges = new HashSet<>();
        // 先保留可回读的正式资料，再用剩余名额补充正文命中。
        if (firstProof != null) add(matches, seen, ranges, firstProof);
        if (firstWorld != null) add(matches, seen, ranges, firstWorld);
        for (Summary summary : summaries) {
            int index = order.get(summary.chapterId);
            add(matches, seen, ranges, new Passage(index, chapters.getJSONObject(index), summary.range, summary.id));
        }
        for (Passage passage : formalWorld) add(matches, seen, ranges, passage);
        for (int i = 0; i < chapters.length() && matches.size() < MAX_EVIDENCE; i++) {
            List<Occurrence> found = reserved.get(i);
            if (found == null) continue;
            for (Occurrence record : found)
                add(matches, seen, ranges, new Passage(i, chapters.getJSONObject(i), record.range, null));
        }
        for (int i = 0; i < chapters.length() && matches.size() < MAX_EVIDENCE; i++) {
            JSONObject chapter = chapters.getJSONObject(i);
            String body = chapter.getString("body");
            int[] offsets = new int[terms.size()];
            for (int term = 0; term < offsets.length; term++) offsets[term] = body.indexOf(terms.get(term));
            while (matches.size() < MAX_EVIDENCE) {
                int start = Integer.MAX_VALUE, length = 0;
                for (int term = 0; term < offsets.length; term++) {
                    int offset = offsets[term];
                    if (offset < 0 || offset > start) continue;
                    int size = terms.get(term).length();
                    length = offset < start ? size : Math.max(length, size);
                    start = offset;
                }
                if (length == 0) break;
                Range range = sentence(body, start, length);
                if (!ranges.contains(rangeKey(i, range))) add(matches, seen, ranges, new Passage(i, chapter, range, null));
                for (int term = 0; term < offsets.length; term++) {
                    if (offsets[term] >= 0 && offsets[term] < range.end)
                        offsets[term] = body.indexOf(terms.get(term), range.end);
                }
            }
        }
        Collections.sort(matches, (a, b) -> {
            if (a.order != b.order) return Integer.compare(a.order, b.order);
            if (a.range.start != b.range.start) return Integer.compare(a.range.start, b.range.start);
            return Integer.compare(a.range.end, b.range.end);
        });
        JSONArray evidence = new JSONArray(), people = new JSONArray();
        String firstId = null;
        var evidenceByFormalId = new HashMap<String, String>();
        var ageSentences = new ArrayList<JSONObject>();
        var links = new ArrayList<JSONArray>();
        for (int i = 0; i < cards.size(); i++) links.add(new JSONArray());
        for (Passage match : matches) {
            String id = token + "#" + (evidence.length() + 1);
            JSONObject chapter = match.chapter;
            String body = chapter.getString("body");
            JSONObject item = new JSONObject().put("id", id).put("volumeTitle", chapter.getString("volumeTitle"))
                    .put("chapterTitle", chapter.getString("chapterTitle"))
                    .put("quote", body.substring(match.range.start, match.range.end));
            evidence.put(item);
            if (match.equals(firstProof)) firstId = id;
            if (checkAge && DeviceBookQaFacts.isAgeSentence(body, match.range.start, match.range.end)) ageSentences.add(item);
            if (match.formalId != null) {
                evidenceByFormalId.put(match.formalId, id);
                continue;
            }
            List<Occurrence> found = reserved.get(match.order);
            if (found == null) continue;
            for (Occurrence record : found) {
                if (record.range.equals(match.range))
                    links.get(record.person).put(new JSONObject().put("kind", record.kind).put("evidenceId", id));
            }
        }
        var formalIds = new ArrayList<String>();
        for (int i = 0; i < cards.size(); i++) {
            JSONObject card = cards.get(i);
            formalIds.add(card.getString("id"));
            people.put(new JSONObject().put("name", card.getString("name")).put("aliases", card.getJSONArray("aliases"))
                    .put("notes", card.getString("notes")).put("details", card.getJSONObject("details")).put("records", links.get(i)));
        }
        String firstWorldId = firstWorld == null ? null : evidenceByFormalId.get(firstWorld.formalId);
        JSONArray worldInput = new JSONArray(), summaryInput = new JSONArray(), relationInput = new JSONArray();
        for (int i = 0; i < worldCards.size(); i++) {
            JSONObject card = worldCards.get(i);
            String id = card.getString("id");
            formalIds.add(id);
            var recordIds = new JSONArray();
            for (JSONObject source : worldSources.get(i)) {
                String evidenceId = evidenceByFormalId.get("world:" + source.getString("id"));
                if (evidenceId != null) recordIds.put(evidenceId);
            }
            var item = new JSONObject().put("kind", card.getString("kind")).put("name", card.getString("name"))
                    .put("aliases", card.getJSONArray("aliases")).put("description", card.getString("description")).put("evidenceIds", recordIds);
            if (firstWorldId != null && id.equals(firstItem.getString("id"))) item.put("firstEvidenceId", firstWorldId);
            worldInput.put(item);
        }
        for (Summary summary : summaries) {
            String id = evidenceByFormalId.get(summary.id);
            if (id != null) summaryInput.put(new JSONObject().put("text", summary.text).put("evidenceId", id));
        }
        for (Relation relation : relations.values()) {
            JSONObject ref = relation.record, to = ref.getJSONObject("to");
            String kind = to.getString("kind");
            String fromId = ref.getString("fromId"), toId = to.getString("id");
            int fromEntry = recordNumber(worldCards, fromId);
            if (fromEntry == 0) continue;
            int toRecord = recordNumber(kind.equals("entry") ? worldCards : cards, toId);
            formalIds.add(ref.getString("id") + ":" + fromId + ":" + kind + ":" + toId);
            var item = new JSONObject().put("from", relation.from).put("fromEntry", fromEntry).put("label", ref.getString("label"))
                    .put("to", relation.to).put("toKind", kind);
            if (toRecord != 0) item.put("toRecord", toRecord);
            relationInput.put(item);
        }
        var first = firstId != null ? new DeviceBookQaFacts.FirstProof(firstId, cards.get(firstPerson).getString("name"), false) :
                firstWorldId != null ? new DeviceBookQaFacts.FirstProof(firstWorldId, itemSubject, true) : null;
        var facts = new DeviceBookQaFacts.Context(first, ageSentences);
        var input = new JSONObject().put("question", question).put("evidence", evidence).put("people", people)
                .put("world", worldInput).put("summaries", summaryInput).put("relations", relationInput);
        return new Capture(input, matches, facts, formalIds);
    }

    private Capture current(Session earlier) throws Exception {
        if (session != earlier || !library.generation().equals(earlier.generation)) return null;
        Capture fresh = capture(earlier.work, earlier.question, earlier.token);
        if (!Objects.equals(earlier.context.facts.first(), fresh.facts.first()) ||
                !earlier.context.formalIds.equals(fresh.formalIds) ||
                !earlier.context.input.toString().equals(fresh.input.toString())) return null;
        for (int i = 0; i < fresh.passages.size(); i++) {
            Passage previous = earlier.context.passages.get(i), current = fresh.passages.get(i);
            JSONObject old = previous.chapter, now = current.chapter;
            if (old.getLong("revision") != now.getLong("revision") || !old.getString("workId").equals(now.getString("workId"))
                    || !old.getString("chapterId").equals(now.getString("chapterId"))
                    || !old.getString("body").equals(now.getString("body")) || !previous.range.equals(current.range)
                    || !Objects.equals(previous.formalId, current.formalId)) return null;
        }
        return fresh;
    }

    private JSONObject prepare(JSONObject args) throws Exception {
        library.requireCurrent(args);
        String work = args.getString("workId");
        Object raw = args.opt("question");
        if (!(raw instanceof String value)) throw new IllegalArgumentException();
        String question = DeviceAnalysisProvider.trimText(value);
        if (!DeviceAnalysisProvider.validText(question, 500))
            throw new DeviceBackups.Feedback("请输入 500 字以内的本书问题。");
        if (session != null) cancel(session.token);
        String token = UUID.randomUUID().toString();
        Capture context = capture(work, question, token);
        if (context.passages.isEmpty()) return insufficient();
        if (context.input.toString().length() > 30_000)
            throw new DeviceBackups.Feedback("相关资料超出发送上限，请缩小问题范围。");
        DeviceModel.Settings settings = model.read("qa");
        if (settings == null) return status("settings");
        session = new Session(token, work, library.generation(), question, context, settings);
        return new JSONObject(context.input.toString()).put("status", "ready").put("token", token)
                .put("endpoint", settings.endpoint().toString()).put("model", settings.model());
    }

    Job begin(String token, DeviceAnalysisProvider provider) throws Exception {
        return library.transaction(() -> {
            Session earlier = session;
            if (earlier == null || !earlier.token.equals(token) || earlier.request != null) return null;
            // 在存储队列内核对范围并发起请求，等待期间仍可保存正文。
            if (!earlier.settings.equals(model.read("qa")) || current(earlier) == null) {
                cancel(token);
                return null;
            }
            try {
                earlier.request = provider.beginBookQa(earlier.settings, earlier.context.input, earlier.context.facts);
                return new Job(token, earlier.request);
            } catch (Exception failure) {
                cancel(token);
                throw failure;
            }
        });
    }

    JSONObject finish(Job job, DeviceAnalysisProvider.Outcome outcome) throws Exception {
        return library.transaction(() -> {
            Session earlier = session;
            if (earlier == null || !earlier.token.equals(job.token)) return status("stale");
            try {
                if (current(earlier) == null) return status("stale");
                if (outcome.failure() != null) throw new DeviceBackups.Feedback(FAILURE);
                JSONArray citations = outcome.result().optJSONArray("citations");
                if (citations != null) {
                    for (int i = 0; i < citations.length(); i++)
                        earlier.accepted.add(citations.getJSONObject(i).getString("id"));
                }
                return outcome.result();
            } finally {
                if (earlier.accepted.isEmpty()) cancel(job.token);
            }
        });
    }

    private JSONObject source(String token, String id) throws Exception {
        Session earlier = session;
        if (earlier == null || !earlier.token.equals(token) || !earlier.accepted.contains(id)) return status("stale");
        Capture fresh = current(earlier);
        if (fresh != null) {
            JSONArray evidence = fresh.input.getJSONArray("evidence");
            for (int i = 0; i < evidence.length(); i++) {
                if (!evidence.getJSONObject(i).getString("id").equals(id)) continue;
                Passage found = fresh.passages.get(i);
                return status("ready").put("chapter", found.chapter).put("start", found.range.start).put("end", found.range.end);
            }
        }
        cancel(token);
        return status("stale");
    }

    private void cancel(String token) {
        if (session == null || !session.token.equals(token)) return;
        if (session.request != null) session.request.call.cancel();
        session = null;
    }

    JSONObject execute(String operation, JSONObject args) throws Exception {
        return library.transaction(() -> switch (operation) {
            case "prepare" -> prepare(args);
            case "source" -> source(args.getString("token"), args.getString("id"));
            case "cancel" -> { cancel(args.getString("token")); yield null; }
            default -> throw new IllegalArgumentException();
        });
    }
}
