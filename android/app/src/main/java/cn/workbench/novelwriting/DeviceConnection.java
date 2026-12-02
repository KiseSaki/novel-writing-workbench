package cn.workbench.novelwriting;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import okhttp3.HttpUrl;
import org.json.JSONObject;

final class DeviceConnection {
    private static final String CIPHERTEXT = "connection";
    private final SharedPreferences preferences;
    private final DeviceSecret secret = new DeviceSecret("workbench-webdav-v1");
    private JSONObject staged;

    DeviceConnection(Context context) { preferences = context.getSharedPreferences("workbench-secure", Context.MODE_PRIVATE); }

    JSONObject execute(String operation, JSONObject args) throws Exception {
        return switch (operation) {
            case "read" -> read();
            case "prepare" -> prepare(args);
            case "commit" -> commit();
            case "cancel" -> { staged = null; yield new JSONObject(); }
            default -> throw new IllegalArgumentException();
        };
    }

    private JSONObject summary(JSONObject value) throws Exception {
        return new JSONObject().put("endpoint", value.optString("endpoint"))
                .put("directory", value.optString("directory", "网文创作工作台"))
                .put("account", value.optString("account")).put("hasPassword", value.has("password"));
    }

    private JSONObject read() throws Exception {
        try { return summary(unlock()); }
        catch (Exception locked) { return summary(new JSONObject()); }
    }

    private JSONObject prepare(JSONObject args) throws Exception {
        staged = null;
        String endpoint = args.getString("endpoint");
        String directory = args.getString("directory");
        String account = args.getString("account");
        String password = args.getString("password");
        if (password.isEmpty()) {
            JSONObject current = unlock();
            if (endpoint.equals(current.optString("endpoint")) && account.equals(current.optString("account"))) {
                password = current.optString("password");
            }
        }
        if (password.isEmpty()) throw new Feedback("请填写有效的 WebDAV 账户和应用密码。");
        for (String field : new String[]{endpoint, URLDecoder.decode(endpoint.replace("+", "%2B"), "UTF-8"), directory, account}) {
            if (field.equals(password) || password.length() >= 8 && field.contains(password)) {
                throw new Feedback("请只在应用密码栏填写密码。");
            }
        }
        JSONObject pending = new JSONObject().put("endpoint", endpoint).put("directory", directory)
                .put("account", account).put("password", password);
        root(pending);
        // 连接探测前确认系统密钥可用，凭据仅在提交成功后写入设备。
        secret.key(true);
        staged = pending;
        return summary(pending);
    }

    private JSONObject commit() throws Exception {
        if (staged == null) throw new IllegalStateException();
        if (!preferences.edit().putString(CIPHERTEXT, secret.seal(staged)).commit()) throw new IllegalStateException();
        JSONObject result = summary(staged);
        staged = null;
        return result;
    }

    private JSONObject unlock() throws Exception {
        String saved = preferences.getString(CIPHERTEXT, null);
        return saved == null ? new JSONObject() : secret.open(saved);
    }

    private HttpUrl root(JSONObject access) throws Exception {
        HttpUrl endpoint = HttpUrl.get(access.getString("endpoint"));
        if (!endpoint.isHttps() || !endpoint.username().isEmpty() || !endpoint.password().isEmpty()) throw new IllegalArgumentException();
        return endpoint.newBuilder().setPathSegment(endpoint.pathSize() - 1, access.getString("directory")).addPathSegment("").build();
    }

    String authorization(HttpUrl target, boolean probe, String method) throws Exception {
        JSONObject access;
        try { access = probe ? staged : unlock(); }
        catch (Exception locked) { throw new Feedback("无法从系统安全存储读取 WebDAV 凭据，请重新填写账户和应用密码。"); }
        if (access == null || !access.has("password")) throw new Feedback("请先保存并验证 WebDAV 连接。");
        HttpUrl root = root(access);
        if (!target.isHttps() || !root.host().equals(target.host()) || root.port() != target.port() ||
                !target.username().isEmpty() || !target.password().isEmpty() || target.query() != null || target.fragment() != null) {
            throw new IllegalArgumentException();
        }
        // 目标必须是专用目录自身，或目录内的一份作品快照、共享固定版、授权账本文件或探测项。
        List<String> parent = root.pathSegments();
        List<String> path = target.pathSegments();
        int last = parent.size() - 1;
        if (path.size() != parent.size() || !path.subList(0, last).equals(parent.subList(0, last))) throw new IllegalArgumentException();
        String name = path.get(last);
        if (name.startsWith("ledger-")) {
            if (probe || !method.matches("GET|PUT") || !name.matches("ledger-(?:account|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\\.json"))
                throw new IllegalArgumentException();
        } else if (!name.isEmpty() && !name.matches("(?:[0-9a-f-]{36}\\.json|shared-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.json|"
                + "\\.workbench-probe-[0-9a-f-]{36}\\.tmp)")) throw new IllegalArgumentException();
        String auth = access.getString("account") + ":" + access.getString("password");
        return "Basic " + Base64.encodeToString(auth.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    static final class Feedback extends Exception {
        Feedback(String message) { super(message); }
    }
}
