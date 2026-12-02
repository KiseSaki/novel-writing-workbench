package cn.workbench.novelwriting;

import android.text.TextUtils;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceBookQaFacts {
    private static final String FIRST_MOMENT = "(?:第一次|首次|最早|最先|最初|最开始|初次|头一次|首度)";
    private static final String ITEM_APPEARANCE = "出现|见于|见到|见诸";
    private static final String ITEM_FIRST = "首见(?:于)?|初见(?:于)?|首现|初现";
    private static final String APPEARANCE = "出场|登场|亮相|" + ITEM_APPEARANCE;
    private static final String INTRINSIC_FIRST = "初登场|" + ITEM_FIRST;
    private static final Pattern FIRST = Pattern.compile(INTRINSIC_FIRST + "|" + FIRST_MOMENT + "[^。！？!?\\n]{0,20}(?:" + APPEARANCE + ")");
    private static final String LOCATION = "(?:哪(?:一|个)?(?:章节?|卷|回|幕|里|儿|处)|第几(?:章|卷|回|幕)|什么(?:地方|位置|时候)|何(?:处|地|时))";
    private static final String WHERE = "(?:是)?(?:在)?" + LOCATION;
    private static final String INTRO = "(?:(?:请问|我想知道)[，,：:]?)?(?:本书(?:中|里)?[，,:：]?)?";
    private static final String ENDING = "(?:的)?(?:吗|呢|么)?[？?。！!]*";
    private static final Pattern FIRST_LEAD = Pattern.compile(INTRO + "(?:" + WHERE + "(?:是|[，,])?)?");
    private static final Pattern PERSON_FIRST_TAIL = firstTail(APPEARANCE, INTRINSIC_FIRST);
    private static final Pattern ITEM_FIRST_TAIL = firstTail(ITEM_APPEARANCE, ITEM_FIRST);
    private static final Pattern ONSET_QUESTION = onsetQuestion();
    private static final Pattern PERSON_ONSET_SUBJECT = onsetSubject(APPEARANCE);
    private static final Pattern ITEM_ONSET_SUBJECT = onsetSubject(ITEM_APPEARANCE);
    private static final Pattern PRONOUN = Pattern.compile("[他她它](?:们)?|[这那](?:个人|人|位)|[Tt][Aa]|谁");
    private static final Pattern SPACE = Pattern.compile("[\\s\\p{Z}\\ufeff]+");
    private static final Pattern INLINE_SPACE = Pattern.compile("[\\s\\p{Z}\\ufeff&&[^\\r\\n]]+");
    private static final Pattern AGE = Pattern.compile("年龄|年纪|岁数|几(?:周|虚)?岁|多少(?:周|虚)?岁|多大(?:了|[吗呢么？?]|$)|芳龄");
    private static final String AGE_NUMBER = "[0-9０-９]{1,3}|[零〇一二两三四五六七八九十百]{1,5}";
    private static final Pattern AGE_CLAIM = Pattern.compile("(?:" + AGE_NUMBER + ")\\s*(?:周|虚)?岁|(?:现年|年方|年仅)\\s*(?:" + AGE_NUMBER + ")");
    private static final Pattern AGE_FIELD = Pattern.compile("^(" + AGE_NUMBER + ")\\s*(?:周?岁)?$");
    private static final Pattern EXPLICIT_AGE = Pattern.compile("^[，,]?\\s*(?:(?:的)?年龄(?:是|为)?|今年|现年|年方|年仅|已经|是|已)?\\s*("
            + AGE_NUMBER + ")\\s*(?:周?岁)?\\s*[。！!]?$");
    private static final Pattern AGE_MARKER = Pattern.compile("岁|年龄|现年|年方|年仅");
    private static final Pattern SUBJECT_PREFIX = Pattern.compile("^(?:请问|我想知道)?\\s*(?:本书(?:中|里)?[的，,]?\\s*)?");
    private static final Pattern AGE_SUBJECT = Pattern.compile("^([\\p{L}\\p{N}·]{1,40}?)(?:的|今年|现在|目前|如今)?(?=年龄|年纪|岁数|几(?:周|虚)?岁|多少(?:周|虚)?岁|多大|芳龄)");
    private static final Pattern ARABIC = Pattern.compile("[0-9]{1,3}");
    private static final Pattern TENS = Pattern.compile("([一二三四五六七八九])?十([一二三四五六七八九])?");
    private static final Pattern HUNDREDS = Pattern.compile("([一二三四五六七八九])百(?:(?:零([一二三四五六七八九]))|(?:([一二三四五六七八九])十([一二三四五六七八九])?))?");
    private static final String DIGITS = "零一二三四五六七八九";

    enum Kind { FIRST, AGE, MIXED }
    record Question(Kind kind, String subject) {}
    record FirstProof(String id, String name, boolean item) {}
    record Context(FirstProof first, List<JSONObject> ageSentences) {}

    private DeviceBookQaFacts() {}

    private static Pattern firstTail(String verbs, String intrinsic) {
        String event = "(?:正式|本人)?(?:" + verbs + ")", direct = "(?:" + intrinsic + ")";
        return Pattern.compile("(?:的|在(?:本书|书)(?:中|里))?(?:"
                + "(?:是)?(?:" + FIRST_MOMENT + "(?:" + WHERE + ")?" + event + "|" + direct + ")(?:的?(?:章节?)?" + WHERE + ")?"
                + "|" + WHERE + "(?:" + FIRST_MOMENT + event + "|" + direct + "))" + ENDING);
    }

    private record OnsetForm(String lead, String tail) {}

    private static OnsetForm[] onsetForms(String verbs) {
        String at = "(?:是)?(?:从|自|在)?" + LOCATION;
        String start = "(?:(?:就|才|便)?开始|起)";
        String event = "(?:就|才|便)?(?:正式|本人)?(?:" + verbs + ")";
        String separator = "[，,]?(?:是)?";
        // 每组给出主体前后的句式，问题识别与正式主体核对使用同一组语法。
        return new OnsetForm[]{
            new OnsetForm("", at + start + event),
            new OnsetForm("", start + at + event),
            new OnsetForm("", start + event + "(?:的(?:章节?)?)?" + at),
            new OnsetForm("", "(?:的)?" + event + at + start),
            new OnsetForm(at + start + separator, "(?:" + start + ")?" + event),
            new OnsetForm(at + separator, start + event),
            new OnsetForm(at + start + event + "(?:的是|[，,])?", ""),
        };
    }

    private static Pattern onsetQuestion() {
        var forms = new ArrayList<String>();
        for (OnsetForm form : onsetForms(APPEARANCE)) {
            String gap = form.lead.isEmpty() || form.tail.isEmpty() ? "" : "[^。！？!?；;\\n]*?";
            forms.add(form.lead + gap + form.tail);
        }
        return Pattern.compile(TextUtils.join("|", forms));
    }

    private static Pattern onsetSubject(String verbs) {
        var forms = new ArrayList<String>();
        for (OnsetForm form : onsetForms(verbs)) forms.add(form.lead + "\0(?:在(?:本书|书)(?:中|里))?" + form.tail);
        return Pattern.compile(INTRO + "(?:" + TextUtils.join("|", forms) + ")" + ENDING);
    }

    static Question question(String text) {
        boolean first = FIRST.matcher(text).find() || ONSET_QUESTION.matcher(INLINE_SPACE.matcher(text).replaceAll("")).find();
        boolean age = AGE.matcher(text).find() || AGE_CLAIM.matcher(text).find();
        if (first && age) return new Question(Kind.MIXED, null);
        if (!first && !age) return null;
        if (first) return new Question(Kind.FIRST, null);
        String plain = SUBJECT_PREFIX.matcher(text).replaceFirst("");
        var subject = AGE_SUBJECT.matcher(plain);
        return new Question(Kind.AGE, subject.find() ? subject.group(1) : null);
    }

    static String firstSubject(List<String> names, String question, boolean item) {
        // 以已确认本名或别名为主体，再核对前后的问句成分。
        Pattern predicate = item ? ITEM_FIRST_TAIL : PERSON_FIRST_TAIL;
        Pattern onset = item ? ITEM_ONSET_SUBJECT : PERSON_ONSET_SUBJECT;
        for (String name : names) {
            if (name.isEmpty() || PRONOUN.matcher(name).matches()) continue;
            for (int at = question.indexOf(name); at >= 0; at = question.indexOf(name, at + 1)) {
                String lead = SPACE.matcher(question.substring(0, at)).replaceAll("");
                String tail = SPACE.matcher(question.substring(at + name.length())).replaceAll("");
                if ((FIRST_LEAD.matcher(lead).matches() && predicate.matcher(tail).matches())
                        || onset.matcher(lead + '\0' + tail).matches()) return name;
            }
        }
        return null;
    }

    static boolean matchesSubject(JSONObject person, String subject) throws Exception {
        if (subject == null) return false;
        if (subject.equals(person.getString("name"))) return true;
        JSONArray aliases = person.getJSONArray("aliases");
        for (int i = 0; i < aliases.length(); i++) if (subject.equals(aliases.getString(i))) return true;
        return false;
    }

    private static int digit(String value, int missing) { return value == null ? missing : DIGITS.indexOf(value); }

    private static Integer ageValue(String value) {
        String number = Normalizer.normalize(value, Normalizer.Form.NFKC).replace('两', '二').replace('〇', '零');
        if (ARABIC.matcher(number).matches()) return Integer.parseInt(number);
        if (number.length() == 1 && DIGITS.indexOf(number) >= 0) return DIGITS.indexOf(number);
        var tens = TENS.matcher(number);
        if (tens.matches()) return digit(tens.group(1), 1) * 10 + digit(tens.group(2), 0);
        var hundreds = HUNDREDS.matcher(number);
        if (hundreds.matches()) return digit(hundreds.group(1), 0) * 100
                + (hundreds.group(2) != null ? digit(hundreds.group(2), 0) :
                digit(hundreds.group(3), 0) * 10 + digit(hundreds.group(4), 0));
        return null;
    }

    private static boolean inlineSpace(char ch) {
        return ch != '\r' && ch != '\n' && (Character.isWhitespace(ch) || Character.isSpaceChar(ch) || ch == '\ufeff');
    }

    static boolean isAgeSentence(String body, int start, int end) {
        // 截断的窗口和引号内的片段不能当作独立年龄陈述。
        while (start > 0 && inlineSpace(body.charAt(start - 1))) start--;
        boolean before = start == 0 || "。！？!?；;\r\n".indexOf(body.charAt(start - 1)) >= 0;
        char terminal = body.charAt(end - 1);
        while (end < body.length() && inlineSpace(body.charAt(end))) end++;
        return before && (end == body.length() || "\r\n".indexOf(body.charAt(end)) >= 0
                || "。！!".indexOf(terminal) >= 0 && "”’」』\"'".indexOf(body.charAt(end)) < 0);
    }

    private static Integer statedAge(String quote, List<String> names) {
        String sentence = DeviceAnalysisProvider.trimText(quote);
        for (String name : names) {
            if (name.isEmpty() || !sentence.startsWith(name)) continue;
            String predicate = sentence.substring(name.length());
            var match = EXPLICIT_AGE.matcher(predicate);
            if (match.matches() && AGE_MARKER.matcher(predicate).find()) return ageValue(match.group(1));
        }
        return null;
    }

    private static JSONObject answered(String answer, JSONArray sources) throws Exception {
        return DeviceBookQa.status("answered").put("answer", answer).put("citations", sources);
    }

    static JSONObject ground(JSONObject input, Context context, String answer, JSONArray sources) throws Exception {
        Question question = question(input.getString("question"));
        if (question == null) {
            // 普通问答的自由文本也不能顺带发布这两类未核实结论。
            return question(answer) == null ? answered(answer, sources) : DeviceBookQa.insufficient();
        }
        if (question.kind == Kind.FIRST) {
            if (context.first != null) {
                for (int i = 0; i < sources.length(); i++) {
                    JSONObject source = sources.getJSONObject(i);
                    if (!context.first.id.equals(source.getString("id"))) continue;
                    String chapter = source.getString("chapterTitle");
                    if (context.first.item) {
                        String expected = context.first.name + "第一次出现在《" + chapter + "》。";
                        return sources.length() == 1 && answer.equals(expected) ? answered(answer, new JSONArray().put(source)) : DeviceBookQa.insufficient();
                    }
                    return answered("按现有确认记录，" + context.first.name + "第一次出场是在《" + chapter + "》。", new JSONArray().put(source));
                }
            }
            return DeviceBookQa.insufficient();
        }
        if (question.kind != Kind.AGE || question.subject == null) return DeviceBookQa.insufficient();
        JSONObject person = null;
        JSONArray people = input.getJSONArray("people");
        for (int i = 0; i < people.length(); i++) {
            JSONObject candidate = people.getJSONObject(i);
            if (!matchesSubject(candidate, question.subject)) continue;
            if (person != null) return DeviceBookQa.insufficient();
            person = candidate;
        }
        String name = person == null ? question.subject : person.getString("name");

        var names = new ArrayList<String>();
        names.add(name);
        Integer profileAge = null;
        Set<String> profileSources = new HashSet<>();
        if (person != null) {
            JSONArray aliases = person.getJSONArray("aliases"), records = person.getJSONArray("records");
            for (int i = 0; i < aliases.length(); i++) names.add(aliases.getString(i));
            for (int i = 0; i < records.length(); i++) profileSources.add(records.getJSONObject(i).getString("evidenceId"));
            var field = AGE_FIELD.matcher(DeviceAnalysisProvider.trimText(person.getJSONObject("details").optString("age", "")));
            if (field.matches()) profileAge = ageValue(field.group(1));
        }
        var statements = new HashMap<String, Integer>();
        for (JSONObject passage : context.ageSentences) {
            Integer value = statedAge(passage.getString("quote"), names);
            if (value != null) statements.put(passage.getString("id"), value);
        }
        Set<Integer> ages = new HashSet<>(statements.values());
        if (profileAge != null) ages.add(profileAge);
        if (ages.size() != 1) return DeviceBookQa.insufficient();

        JSONArray citations = new JSONArray();
        for (int i = 0; i < sources.length(); i++) {
            JSONObject source = sources.getJSONObject(i);
            if (statements.containsKey(source.getString("id"))) citations.put(source);
        }
        if (citations.length() > 0) return answered("原文明确记载，" + name + "的年龄为" + ages.iterator().next() + "岁。", citations);
        if (profileAge == null) return DeviceBookQa.insufficient();
        for (int i = 0; i < sources.length(); i++) {
            JSONObject source = sources.getJSONObject(i);
            String quote = source.getString("quote");
            boolean related = profileSources.contains(source.getString("id"));
            for (String alias : names) related |= !alias.isEmpty() && quote.contains(alias);
            if (related) citations.put(source);
        }
        return citations.length() == 0 ? DeviceBookQa.insufficient() :
                answered("已确认的人物资料记载，" + name + "的年龄为" + profileAge + "岁。原文出处用于定位人物。", citations);
    }
}
