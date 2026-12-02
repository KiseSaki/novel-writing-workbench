package cn.workbench.novelwriting;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceChapterFlow {
    private static final int CONTEXT = 72;

    private DeviceChapterFlow() {}

    static final class RetainedSources {
        private record Original(String body, long at) {}
        private record Change(long at, long start, String before, String after, String left, String right) {}
        private final Map<String, Map<String, List<Original>>> candidates = new HashMap<>();
        private final Map<String, List<Change>> saves = new HashMap<>();

        RetainedSources(JSONObject snapshot) throws Exception {
            JSONArray flow = snapshot.optJSONArray("chapterFlow");
            JSONArray kept = snapshot.optJSONArray("history");
            if (flow == null || kept == null) return;
            Map<String, JSONObject> versions = new HashMap<>();
            for (int i = 0; i < kept.length(); i++) {
                JSONObject version = kept.getJSONObject(i);
                versions.put(version.getString("id"), version);
            }
            for (int i = 0; i < flow.length(); i++) {
                JSONObject record = flow.getJSONObject(i);
                String kind = record.getString("kind");
                long at = record.getLong("at");
                if (kind.equals("save")) {
                    saves.computeIfAbsent(record.getString("chapterId"), key -> new ArrayList<>())
                            .add(new Change(at, record.getLong("start"), record.getString("before"), record.getString("after"),
                                    record.getString("left"), record.getString("right")));
                    continue;
                }
                JSONArray ids = record.getJSONArray("versions");
                String leftId = record.getString("left");
                JSONObject left = versions.get(ids.getString(0));
                if (!witness(left, leftId, at)) continue;
                String first = left.getString("body");
                if (kind.equals("split")) {
                    add(leftId, first, at);
                } else if (kind.equals("merge")) {
                    String rightId = record.getString("right");
                    JSONObject right = versions.get(ids.getString(1));
                    if (!witness(right, rightId, at)) continue;
                    String second = right.getString("body");
                    add(leftId, first, at);
                    add(rightId, second, at);
                    add(leftId, join(first, second), at);
                }
            }
            // 每次保存都要吻合当时正文，无法按顺序复原时保留待定位。
            for (List<Change> changes : saves.values()) changes.sort(Comparator.comparingLong(Change::at));
        }

        private static boolean witness(JSONObject version, String chapterId, long at) {
            return version != null && chapterId.equals(version.optString("chapterId")) &&
                    version.optLong("createdAt", -1) == at && "manual".equals(version.optString("kind"));
        }

        private static String join(String left, String right) {
            if (left.isEmpty() || right.isEmpty()) return left + right;
            int boundary = 0;
            for (int i = left.length() - 1; i >= 0 && left.charAt(i) == '\n' && boundary < 2; i--) boundary++;
            for (int i = 0; i < right.length() && right.charAt(i) == '\n' && boundary < 2; i++) boundary++;
            return left + "\n".repeat(2 - boundary) + right;
        }

        private void add(String chapterId, String body, long at) throws Exception {
            candidates.computeIfAbsent(chapterId, key -> new HashMap<>())
                    .computeIfAbsent(DeviceCharacters.hash(body), key -> new ArrayList<>()).add(new Original(body, at));
        }

        int project(String chapterId, String hash, String quote, String before, String after, int start, int end, String current) {
            Map<String, List<Original>> chapter = candidates.get(chapterId);
            if (chapter == null) return -1;
            List<Original> originals = chapter.get(hash);
            if (originals == null) return -1;
            int expected = DeviceCharacters.uniqueOffset(current, quote);
            if (expected < 0) return -1;
            for (Original original : originals) {
                if (DeviceCharacters.uniqueOffset(original.body, quote) != start ||
                        !DeviceCharacters.atContext(original.body, start, quote, before, after)) continue;
                String body = original.body;
                int selectionStart = start, selectionEnd = end;
                boolean verified = true;
                for (Change change : saves.getOrDefault(chapterId, List.of())) {
                    if (change.at <= original.at) continue;
                    if (change.start < change.left.length() || change.start > body.length() ||
                            change.before.length() > body.length() - change.start ||
                            !body.startsWith(change.left + change.before + change.right, (int) change.start - change.left.length())) {
                        verified = false;
                        break;
                    }
                    int from = (int) change.start, to = from + change.before.length();
                    if (to > selectionStart && from < selectionEnd) {
                        verified = false;
                        break;
                    }
                    if (to <= selectionStart) {
                        selectionStart += change.after.length() - change.before.length();
                        selectionEnd += change.after.length() - change.before.length();
                    }
                    body = body.substring(0, from) + change.after + body.substring(to);
                }
                if (verified && body.equals(current) && selectionStart == expected) return expected;
            }
            return -1;
        }
    }

    static JSONObject save(String chapterId, long at, String before, String after) throws Exception {
        int start = 0, end = 0;
        while (start < Math.min(before.length(), after.length()) && before.charAt(start) == after.charAt(start)) start++;
        if (start > 0 && Character.isHighSurrogate(before.charAt(start - 1))) start--;
        while (end < Math.min(before.length(), after.length()) - start &&
                before.charAt(before.length() - end - 1) == after.charAt(after.length() - end - 1)) end++;
        if (end > 0 && Character.isLowSurrogate(before.charAt(before.length() - end))) end--;
        int left = Math.max(0, start - CONTEXT), right = Math.min(before.length(), before.length() - end + CONTEXT);
        if (left < start && Character.isLowSurrogate(before.charAt(left))) left++;
        if (right > 0 && Character.isHighSurrogate(before.charAt(right - 1))) right--;
        return new JSONObject().put("id", UUID.randomUUID().toString()).put("kind", "save").put("chapterId", chapterId)
                .put("at", at).put("start", start).put("before", before.substring(start, before.length() - end))
                .put("after", after.substring(start, after.length() - end)).put("left", before.substring(left, start))
                .put("right", before.substring(before.length() - end, right));
    }
}
