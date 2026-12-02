package cn.workbench.novelwriting;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.concurrent.TimeUnit;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okio.BufferedSource;
import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

final class DeviceCommunity {
    static final String OFFLINE = "暂时无法连接 Matrix。请检查 HTTPS 服务地址或网络后重试。";
    private static final String INVALID = "Matrix 服务返回了无法识别的响应。";
    private static final String SECURE = "无法使用系统安全存储。请重新填写 Matrix 访问令牌，或清除此设备上的连接。";
    private static final String LOCAL = "无法保存本机 Matrix 连接设置，请检查本机存储后重试。";
    private static final String GOAL = "cn.workbench.writing.goal";
    private static final String PROGRESS = "cn.workbench.writing.progress";
    private static final String ENTRY = "community";
    private static final String ROOM = "![^\\s/\\\\?#]+";
    private static final String ALIAS = "#[^\\s/\\\\?#:]+:[^\\s/\\\\?#]+";
    private static final String ACCOUNT = "@[^\\s/\\\\?#:]+:[^\\s/\\\\?#]+";
    private static final String EVENT = "\\$[^\\s\\\\]+";
    private static final String TOKEN = "[A-Za-z0-9._~+/-]{1,4094}={0,2}";
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private final DeviceSecret secret = new DeviceSecret("workbench-community-v1");
    private final SharedPreferences preferences;
    private final OkHttpClient http;

    DeviceCommunity(Context context, OkHttpClient http) {
        this.preferences = context.getSharedPreferences("workbench-secure", Context.MODE_PRIVATE);
        this.http = http;
    }

    JSONObject execute(JSONObject args) throws Exception {
        String op = args.optString("op");
        if (op.equals("clear")) {
            if (!preferences.edit().remove(ENTRY).commit()) throw feedback(LOCAL);
            return summary(null);
        }
        if (op.equals("save")) return save(args);
        JSONObject access = unlock();
        if (op.equals("settings")) return summary(access);
        if (access == null) throw feedback("请先保存 Matrix 连接设置。");
        return new JSONObject().put("data", run(access, op, args));
    }

    private static DeviceConnection.Feedback feedback(String message) { return new DeviceConnection.Feedback(message); }

    private static JSONObject summary(JSONObject access) throws Exception {
        JSONObject state = access == null ? new JSONObject() : access;
        return new JSONObject().put("endpoint", state.optString("endpoint")).put("account", state.optString("account"))
                .put("discussion", state.optString("discussion")).put("connected", access != null);
    }

    private JSONObject unlock() throws Exception {
        String saved = preferences.getString(ENTRY, null);
        if (saved == null) return null;
        try { return secret.open(saved); }
        catch (Exception locked) { throw feedback(SECURE); }
    }

    private JSONObject save(JSONObject args) throws Exception {
        String service = endpoint(args.optString("endpoint").trim()).toString();
        String discussion = address(args.optString("discussion").trim());
        String token = args.optString("token").trim();
        if (token.isEmpty()) {
            JSONObject old = unlock();
            if (old != null && service.equals(old.optString("endpoint"))) token = old.getString("token");
        }
        if (!token.matches(TOKEN)) throw feedback("请在访问令牌栏填写有效的 Matrix 访问令牌。");
        if (discussion.equals(token) || token.length() >= 8 && (service.contains(token) || discussion.contains(token))) {
            throw feedback("请只在访问令牌栏填写令牌。");
        }
        HttpUrl base = HttpUrl.get(service);
        for (String part : base.pathSegments()) {
            if (part.equals(token) || token.length() >= 8 && part.contains(token)) throw feedback("请只在访问令牌栏填写令牌。");
        }
        JSONObject access = new JSONObject().put("endpoint", service).put("token", token).put("discussion", discussion);
        JSONObject identity = (JSONObject) request(access, api(access, "v3", "account", "whoami"), "GET", null);
        if (identity.optBoolean("is_guest")) throw feedback("请使用可读写房间的 Matrix 账号。");
        access.put("account", id(identity.opt("user_id"), ACCOUNT, "请输入完整的 Matrix 账号 ID。"));
        String encrypted;
        try { encrypted = secret.seal(access); }
        catch (Exception locked) { throw feedback(SECURE); }
        if (!preferences.edit().putString(ENTRY, encrypted).commit()) throw feedback(LOCAL);
        return summary(access);
    }

    private static HttpUrl endpoint(String value) throws Exception {
        HttpUrl url = HttpUrl.parse(value);
        // Android 正则默认按 Unicode 识别空白，不使用桌面 JVM 的 Unicode 类内联标记。
        if (url == null || !value.matches("(?i)https://[^\\s\\\\?#]{1,2040}") || !url.isHttps() ||
                !url.username().isEmpty() || !url.password().isEmpty()) {
            throw feedback("请输入 HTTPS 服务地址，地址中请勿填写凭据、查询参数或片段。");
        }
        for (String part : url.pathSegments()) {
            if (part.matches("(?s).*[\\\\/\\x00-\\x1f\\x7f].*")) {
                throw feedback("请输入有效的 Matrix HTTPS 服务地址。");
            }
        }
        return HttpUrl.get(url.toString().replaceFirst("/+$", "") + "/");
    }

    private static String text(Object value, int limit, String message, boolean multiline) throws Exception {
        if (!(value instanceof String input)) throw feedback(message);
        String cleaned = input.trim();
        String checked = multiline ? cleaned.replaceAll("[\\n\\r\\t]", "") : cleaned;
        if (cleaned.isEmpty() || cleaned.length() > limit || checked.matches("(?s).*[\\x00-\\x1f\\x7f\\p{Cs}].*")) throw feedback(message);
        return cleaned;
    }

    private static String id(Object value, String pattern, String message) throws Exception {
        String checked = text(value, 512, message, false);
        if (!checked.equals(value) || !checked.matches(pattern)) throw feedback(message);
        return checked;
    }

    private static String address(Object value) throws Exception {
        return id(value, "(?:" + ROOM + "|" + ALIAS + ")", "请输入有效的 Matrix 房间 ID 或别名。");
    }

    private static String event(Object value) throws Exception { return id(value, EVENT, "讨论事件无法识别。"); }

    private static int number(Object value, int min, int max, String error) throws Exception {
        if (!(value instanceof Number n) || n.doubleValue() != n.intValue() || n.intValue() < min || n.intValue() > max) throw feedback(error);
        return n.intValue();
    }

    private static HttpUrl api(JSONObject access, String version, String... parts) throws Exception {
        HttpUrl.Builder url = HttpUrl.get(access.getString("endpoint")).newBuilder()
                .addPathSegment("_matrix").addPathSegment("client").addPathSegment(version);
        for (String part : parts) url.addPathSegment(part);
        return url.build();
    }

    private Object run(JSONObject access, String op, JSONObject args) throws Exception {
        if (op.equals("create")) return create(access, args);
        if (op.equals("join")) return request(access, api(access, "v3", "join", address(args.opt("room"))), "POST", new JSONObject());
        if (op.equals("resolve")) return request(access, api(access, "v3", "directory", "room",
                id(args.opt("room"), ALIAS, "请输入有效的 Matrix 房间别名。")), "GET", null);
        String room = id(args.opt("room"), ROOM, "请输入有效的 Matrix 房间 ID。");
        HttpUrl state = api(access, "v3", "rooms", room, "state");
        return switch (op) {
            case "state" -> request(access, state, "GET", null);
            case "progress" -> {
                int value = number(args.opt("value"), 0, 1_000_000, "拼字进度超出可分享的范围。");
                verifyRoom(access, state, true);
                yield request(access, state.newBuilder().addPathSegment(PROGRESS).addPathSegment(access.getString("account")).build(),
                        "PUT", new JSONObject().put("value", value));
            }
            case "history", "replies" -> {
                HttpUrl.Builder query = op.equals("history") ? api(access, "v3", "rooms", room, "messages").newBuilder()
                        .addQueryParameter("dir", "b").addQueryParameter("filter", "{\"types\":[\"m.room.message\"]}") :
                        api(access, "v1", "rooms", room, "relations", event(args.opt("root")), "m.thread", "m.room.message").newBuilder();
                query.addQueryParameter("limit", "40");
                if (args.has("from")) query.addQueryParameter("from", text(args.opt("from"), 2048, INVALID, false));
                yield request(access, query.build(), "GET", null);
            }
            case "post" -> {
                String txn = text(args.opt("txn"), 36, INVALID, false);
                if (!txn.matches("[0-9a-f-]{36}")) throw feedback(INVALID);
                JSONObject body = new JSONObject().put("msgtype", "m.text")
                        .put("body", text(args.opt("text"), 4000, "请输入 1 至 4000 字的讨论内容。", true));
                if (args.has("root")) {
                    String root = event(args.opt("root"));
                    body.put("m.relates_to", new JSONObject().put("rel_type", "m.thread").put("event_id", root)
                            .put("is_falling_back", true).put("m.in_reply_to", new JSONObject()
                                    .put("event_id", args.has("previous") ? event(args.opt("previous")) : root)));
                }
                verifyRoom(access, state, false);
                yield request(access, api(access, "v3", "rooms", room, "send", "m.room.message", txn), "PUT", body);
            }
            default -> throw feedback(INVALID);
        };
    }

    private Object create(JSONObject access, JSONObject args) throws Exception {
        String name = text(args.opt("name"), 100, "请填写 1 至 100 字的房间名称。", false);
        JSONArray invites = new JSONArray();
        if (!"".equals(args.opt("invite"))) {
            String invite = id(args.opt("invite"), ACCOUNT, "请输入完整的 Matrix 账号 ID。");
            if (invite.equals(access.getString("account"))) throw feedback("请输入同伴的 Matrix 账号 ID。");
            invites.put(invite);
        }
        JSONObject goal = readGoal(args.getJSONObject("goal"));
        JSONObject levels = new JSONObject().put(PROGRESS, 0).put("m.room.history_visibility", 100)
                .put("m.room.server_acl", 100).put("m.room.tombstone", 100).put("m.room.encryption", 100);
        JSONObject body = new JSONObject().put("name", name).put("invite", invites).put("preset", "private_chat")
                .put("visibility", "private").put("power_level_content_override", new JSONObject().put("events", levels))
                .put("initial_state", new JSONArray().put(new JSONObject().put("type", GOAL).put("state_key", "").put("content", goal)));
        return request(access, api(access, "v3", "createRoom"), "POST", body);
    }

    private static JSONObject readGoal(JSONObject input) throws Exception {
        String unit = input.optString("unit");
        String error = "请输入有效目标。时长为 1 至 1440 分钟，字数为 1 至 100000 字。";
        if (!unit.equals("minutes") && !unit.equals("words")) throw feedback(error);
        return new JSONObject().put("unit", unit).put("target", number(input.opt("target"), 1, unit.equals("minutes") ? 1440 : 100000, error));
    }

    private void verifyRoom(JSONObject access, HttpUrl url, boolean requireGoal) throws Exception {
        Object data = request(access, url, "GET", null);
        if (!(data instanceof JSONArray events)) throw feedback(INVALID);
        boolean joined = false, goal = false;
        for (int i = 0; i < events.length(); i++) {
            JSONObject state = events.optJSONObject(i);
            if (state == null) continue;
            String type = state.optString("type"), key = state.optString("state_key");
            JSONObject content = state.optJSONObject("content");
            if (type.equals("m.room.encryption")) throw feedback("此房间启用了端到端加密。请选用未启用端到端加密的房间。");
            if (content == null) continue;
            if (type.equals("m.room.member") && key.equals(access.getString("account")) && content.optString("membership").equals("join")) joined = true;
            if (requireGoal && type.equals(GOAL) && key.isEmpty()) { readGoal(content); goal = true; }
        }
        if (!joined) throw feedback(failure(403));
        if (requireGoal && !goal) throw feedback("这个房间没有拼字目标，请在写作台开房或核对房间 ID。");
    }

    private static String failure(int status) {
        return switch (status) {
            case 401 -> "Matrix 访问令牌失效，请打开连接设置重新填写。";
            case 403 -> "当前账号没有房间权限。请核对邀请、房间成员身份或发言权限。";
            case 404 -> "找不到这个 Matrix 房间、讨论事件或服务接口。请核对设置。";
            case 429 -> "Matrix 服务限制了请求频率，请稍后重试。";
            default -> "Matrix 服务暂时无法完成操作，请稍后重试。";
        };
    }

    private Object request(JSONObject access, HttpUrl url, String method, JSONObject body) throws Exception {
        String token = access.getString("token");
        Request request = new Request.Builder().url(url).header("Authorization", "Bearer " + token)
                .header("Accept", "application/json").header("Cache-Control", "no-store")
                .method(method, body == null ? null : RequestBody.create(body.toString(), JSON)).build();
        okhttp3.Call exchange = http.newCall(request);
        exchange.timeout().timeout(12, TimeUnit.SECONDS);
        try (Response response = exchange.execute()) {
            if (!response.isSuccessful()) throw feedback(failure(response.code()));
            if (response.body() == null) throw feedback(INVALID);
            BufferedSource source = response.body().source();
            if (source.request(4 * 1024 * 1024 + 1L)) throw feedback("Matrix 房间响应过大，请选择较小的房间。");
            String payload = source.readUtf8();
            if (token.length() >= 8 && payload.contains(token)) throw feedback(INVALID);
            try {
                JSONTokener parser = new JSONTokener(payload);
                Object result = parser.nextValue();
                if (!(result instanceof JSONObject || result instanceof JSONArray) || parser.nextClean() != 0) throw new IllegalArgumentException();
                return result;
            } catch (Exception malformed) { throw feedback(INVALID); }
        }
    }
}
