package cn.workbench.novelwriting;

import java.util.HashSet;
import java.util.Set;
import java.util.regex.Pattern;

final class CharacterAnchor {
    private static final Pattern PASSAGE_SEPARATOR = Pattern.compile("[\\n\\r。！？.!?；;]+");
    private static final Pattern PASSAGE_PADDING = Pattern.compile("^[ \\t　]+|[ \\t　]+$");

    private CharacterAnchor() {}

    private static boolean boundary(String body, int offset) {
        return offset == 0 || offset == body.length()
                || !Character.isHighSurrogate(body.charAt(offset - 1)) || !Character.isLowSurrogate(body.charAt(offset));
    }

    private static boolean uniqueAt(String body, String text, int offset) {
        return body.indexOf(text) == offset && body.indexOf(text, offset + 1) < 0;
    }

    private static boolean repeatsPassage(String retained, String extra) {
        Set<String> original = new HashSet<>();
        for (String part : PASSAGE_SEPARATOR.split(retained)) {
            String text = PASSAGE_PADDING.matcher(part).replaceAll("");
            if (!text.isEmpty()) original.add(text);
        }
        for (String part : PASSAGE_SEPARATOR.split(extra)) {
            if (original.contains(PASSAGE_PADDING.matcher(part).replaceAll(""))) return true;
        }
        return false;
    }

    static int project(String previous, String body, int start, int end) {
        if (start < 0 || end > previous.length() || start >= end || !boundary(previous, start) || !boundary(previous, end)) return -1;
        if (previous.equals(body)) return start;

        // 正文快照没有逐次编辑范围，只接受整份较短稿连续留在较长稿唯一的一端。
        boolean growing = body.length() > previous.length();
        String retained = growing ? previous : body;
        String extended = growing ? body : previous;
        if (retained.isEmpty()) return -1;
        int offset = extended.indexOf(retained);
        int delta = extended.length() - retained.length();
        if ((offset != 0 && offset != delta) || !boundary(extended, offset)
                || !boundary(extended, offset + retained.length()) || !uniqueAt(extended, retained, offset)) return -1;
        int retainedStart = growing ? start : start - offset;
        int size = end - start;
        if (retainedStart < 0 || retainedStart + size > retained.length()) return -1;

        String quote = retained.substring(retainedStart, retainedStart + size);
        int extendedStart = offset + retainedStart;
        String extra = offset > 0 ? extended.substring(0, offset) : extended.substring(retained.length());
        if (!uniqueAt(retained, quote, retainedStart) || !uniqueAt(extended, quote, extendedStart)
                || repeatsPassage(retained, extra)) return -1;
        return growing ? extendedStart : retainedStart;
    }
}
