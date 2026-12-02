package cn.workbench.novelwriting;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

final class DeviceCollaboration {
    private static final int LIMIT = 64 * 1024 * 1024;
    private static final Set<String> REMOTE = Set.of("session", "work", "chapter", "suggest", "grant");
    static final String UNAVAILABLE = "协作服务暂时无法连接，请检查 HTTPS 地址后重试。";
    private final DeviceLibrary library;
    private final ExecutorService storage;
    private final OkHttpClient http;
    private final Context context;

    DeviceCollaboration(DeviceLibrary library, ExecutorService storage, OkHttpClient http, Context context) {
        this.library = library;
        this.storage = storage;
        this.http = http;
        this.context = context;
    }

    static String identifier(JSONObject input, String key) throws Exception {
        String value = input.optString(key);
        if (!value.matches("[A-Za-z0-9_-]{1,100}")) throw new DeviceBackups.Feedback("协作请求内容无效。");
        return value;
    }

    JSONObject execute(String op, JSONObject args, JSONObject connection) throws Exception {
        if ("copy".equals(op)) {
            String text = args.getString("text");
            if (text.length() > LIMIT) throw new DeviceBackups.Feedback("净稿内容无法复制。");
            context.getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("净稿", text));
            return null;
        }
        try {
            if ("manuscript".equals(op) || "publish".equals(op)) {
                String workId = identifier(args, "workId");
                JSONObject manuscript = storage.submit(() -> library.reviewManuscript(workId, args)).get();
                return op.equals("manuscript") ? manuscript : request(connection, "publish", manuscript.put("workId", workId));
            }
            if ("adopt".equals(op)) return adopt(connection, args);
            if (op != null && REMOTE.contains(op)) return request(connection, op, args);
        } catch (ExecutionException queued) {
            if (queued.getCause() instanceof DeviceBackups.Feedback detail) throw detail;
            throw queued;
        }
        throw new DeviceBackups.Feedback("协作请求内容无效。");
    }

    private JSONObject adopt(JSONObject connection, JSONObject args) throws Exception {
        String workId = identifier(args, "workId"), suggestionId = identifier(args, "suggestionId");
        String deviceId = identifier(args, "deviceId");
        JSONObject key = new JSONObject().put("workId", workId).put("suggestionId", suggestionId).put("deviceId", deviceId);
        JSONObject reservation = request(connection, "begin", key);
        if ("accepted".equals(reservation.optString("kind"))) return reservation;
        JSONObject application = reservation.getJSONObject("application");
        if (!"ready".equals(reservation.optString("kind")) || !workId.equals(application.getString("workId")) ||
                !suggestionId.equals(application.getJSONObject("suggestion").getString("id"))) {
            throw new DeviceBackups.Feedback(UNAVAILABLE);
        }
        key.put("reservation", identifier(reservation, "reservation"));
        JSONObject result = storage.submit(() -> library.adoptReview(application, args)).get();
        if ("conflict".equals(result.optString("kind"))) {
            request(connection, "release", key);
            return result;
        }
        boolean pending;
        try { pending = !"accepted".equals(request(connection, "finish", key).optString("kind")); }
        catch (Exception interrupted) { pending = true; }
        return result.put("pending", pending);
    }

    private JSONObject request(JSONObject connection, String op, JSONObject args) throws Exception {
        String endpoint = connection.optString("endpoint"), token = connection.optString("token");
        if (endpoint.length() > 2048 || !token.matches("[A-Za-z0-9_-]{32,128}")) {
            throw new DeviceBackups.Feedback("请输入 HTTPS 协作服务地址和有效的身份密钥。");
        }
        HttpUrl root = HttpUrl.parse(endpoint);
        if (root == null || !root.isHttps() || !root.encodedPath().equals("/") || !root.username().isEmpty() ||
                !root.password().isEmpty() || root.query() != null || root.fragment() != null) {
            throw new DeviceBackups.Feedback("请输入 HTTPS 协作服务根地址。");
        }
        byte[] content = new JSONObject().put("op", op).put("args", args).toString().getBytes(StandardCharsets.UTF_8);
        if (content.length > LIMIT) throw new DeviceBackups.Feedback("作品超过协作服务的单次传输上限。");
        Request request = new Request.Builder().url(root.newBuilder().encodedPath("/v1/review").build())
                .header("Authorization", "Bearer " + token).header("Cache-Control", "no-store")
                .post(RequestBody.create(content, MediaType.get("application/json"))).build();
        okhttp3.Call exchange = http.newCall(request);
        exchange.timeout().timeout(20, TimeUnit.SECONDS);
        try (Response response = exchange.execute(); InputStream stream = response.body().byteStream();
                ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            for (int count; (count = stream.read(buffer)) != -1;) {
                if (output.size() + count > LIMIT) throw new DeviceBackups.Feedback("协作返回内容超过单次传输上限。");
                output.write(buffer, 0, count);
            }
            JSONObject result = new JSONObject(new String(output.toByteArray(), StandardCharsets.UTF_8));
            if (response.code() == 200) return result;
            String message = result.optString("message", UNAVAILABLE);
            throw new DeviceBackups.Feedback(message.length() <= 160 ? message : UNAVAILABLE);
        }
    }
}
