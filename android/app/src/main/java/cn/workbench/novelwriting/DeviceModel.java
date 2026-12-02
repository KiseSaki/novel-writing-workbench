package cn.workbench.novelwriting;

import android.content.Context;
import android.content.SharedPreferences;
import java.net.URI;
import java.net.URLDecoder;
import java.util.Set;
import java.util.UUID;
import okhttp3.HttpUrl;
import org.json.JSONArray;
import org.json.JSONObject;

final class DeviceModel {
    private static final String CIPHERTEXT = "model";
    private static final String CATALOG = "catalog-v2";
    private static final String DEFAULT = "default";
    private static final Set<String> PURPOSES = Set.of(DEFAULT, "analysis", "knowledge", "writing", "style",
            "qa", "review", "extract", "audit", "roleplay");
    private static final Set<String> EXPLICIT = Set.of("extract", "audit", "roleplay");
    private final DeviceSecret secret = new DeviceSecret("workbench-model-v1");
    private final SharedPreferences preferences;

    record Settings(HttpUrl endpoint, String model, String key) {
        JSONObject summary() throws Exception {
            return new JSONObject().put("endpoint", endpoint.toString()).put("model", model).put("hasKey", true);
        }
    }

    DeviceModel(Context context) {
        preferences = context.getSharedPreferences("workbench-model-secure", Context.MODE_PRIVATE);
    }

    private static DeviceBackups.Feedback problem(String message) { return new DeviceBackups.Feedback(message); }

    private JSONObject local() throws Exception {
        String stored = preferences.getString(CATALOG, null);
        if (stored != null) return new JSONObject(stored);
        JSONObject profiles = new JSONObject();
        JSONObject routes = new JSONObject();
        String legacy = preferences.getString(CIPHERTEXT, null);
        if (legacy != null) {
            try {
                JSONObject opened = secret.open(legacy);
                profiles.put(DEFAULT, new JSONObject().put("endpoint", opened.getString("endpoint"))
                        .put("model", opened.getString("model")).put("sealed", legacy));
                routes.put(DEFAULT, DEFAULT);
            } catch (Exception locked) {
                // 旧密文无法打开时，作者可以重新填写本机配置。
            }
        }
        return new JSONObject().put("profiles", profiles).put("routes", routes);
    }

    private static String assignment(JSONObject routes, String purpose) {
        return routes.optString(purpose, EXPLICIT.contains(purpose) ? "" : routes.optString(DEFAULT));
    }

    JSONObject summary() throws Exception { return summary("analysis"); }

    JSONObject summary(String purpose) throws Exception {
        Settings current;
        try { current = read(purpose); }
        catch (DeviceBackups.Feedback locked) { current = null; }
        return current == null ? new JSONObject().put("endpoint", "").put("model", "").put("hasKey", false) : current.summary();
    }

    Settings read() throws Exception { return read("analysis"); }

    synchronized Settings read(String purpose) throws Exception {
        JSONObject local = local();
        JSONObject profile = local.getJSONObject("profiles").optJSONObject(assignment(local.getJSONObject("routes"), purpose));
        return profile == null ? null : unlock(profile);
    }

    private Settings unlock(JSONObject profile) throws Exception {
        try {
            JSONObject opened = secret.open(profile.getString("sealed"));
            String key = opened.getString("key");
            if (!key.matches("[!-~]{1,4096}")) throw new IllegalArgumentException();
            return new Settings(endpoint(profile.getString("endpoint")), profile.getString("model"), key);
        } catch (Exception locked) {
            throw problem("无法从系统安全存储读取密钥，请在模型设置中重新填写。");
        }
    }

    synchronized JSONObject catalog() throws Exception {
        JSONObject local = local();
        JSONObject profiles = local.getJSONObject("profiles");
        JSONArray list = new JSONArray();
        for (java.util.Iterator<String> ids = profiles.keys(); ids.hasNext();) {
            String id = ids.next();
            JSONObject profile = profiles.getJSONObject(id);
            boolean hasKey;
            try { hasKey = unlock(profile) != null; }
            catch (DeviceBackups.Feedback locked) { hasKey = false; }
            list.put(new JSONObject().put("id", id).put("endpoint", profile.getString("endpoint"))
                    .put("model", profile.getString("model")).put("hasKey", hasKey));
        }
        return new JSONObject().put("profiles", list).put("routes", local.getJSONObject("routes"));
    }

    private void persist(JSONObject local) throws Exception {
        if (!preferences.edit().putString(CATALOG, local.toString()).remove(CIPHERTEXT).commit())
            throw problem("无法保存本机模型设置，请检查设备安全存储后重试。");
    }

    synchronized JSONObject change(JSONObject input) throws Exception {
        JSONObject local = local();
        JSONObject profiles = local.getJSONObject("profiles");
        JSONObject routes = local.getJSONObject("routes");
        String id = input.isNull("id") ? "" : input.getString("id");
        switch (input.getString("op")) {
            case "save" -> {
                if (!id.isEmpty() && !profiles.has(id)) throw problem("此模型已找不到，请重新选择。");
                save(local, input, id.isEmpty() ? UUID.randomUUID().toString() : id);
            }
            case "remove" -> {
                if (profiles.remove(id) == null) throw problem("此模型已找不到，请重新选择。");
                persist(local);
            }
            case "route" -> {
                String purpose = input.getString("purpose");
                if (!PURPOSES.contains(purpose) || !id.isEmpty() && !profiles.has(id)) throw problem("请选择有效的模型用途和模型。");
                if (id.isEmpty()) routes.remove(purpose);
                else routes.put(purpose, id);
                persist(local);
            }
            default -> throw problem("无法识别模型设置操作。");
        }
        return catalog();
    }

    private static HttpUrl endpoint(String input) throws Exception {
        try {
            String value = input.trim();
            URI parsed = new URI(value);
            if (value.length() > 2048 || !"https".equalsIgnoreCase(parsed.getScheme())
                    || parsed.getRawQuery() != null || parsed.getRawFragment() != null
                    || parsed.getRawAuthority() == null || parsed.getRawAuthority().contains("@")) throw new IllegalArgumentException();
            HttpUrl url = HttpUrl.get(value);
            if (!url.isHttps() || !url.username().isEmpty() || !url.password().isEmpty()) throw new IllegalArgumentException();
            return url;
        } catch (Exception invalid) {
            throw problem("请输入完整的 HTTPS 接口地址，地址中请勿填写查询参数或凭据。");
        }
    }

    synchronized JSONObject save(JSONObject input) throws Exception {
        JSONObject local = local();
        String id = assignment(local.getJSONObject("routes"), "analysis");
        return save(local, input, id.isEmpty() ? DEFAULT : id);
    }

    private JSONObject save(JSONObject local, JSONObject input, String id) throws Exception {
        HttpUrl endpoint = endpoint(input.getString("endpoint"));
        String model = input.getString("model").trim();
        if (model.isEmpty() || model.length() > 200 || model.matches("(?s).*[\\x00-\\x1f\\x7f].*")
                || !DeviceAnalysisProvider.validText(model, 200)) throw problem("请输入有效的模型名称。");
        JSONObject profiles = local.getJSONObject("profiles");
        String key = input.getString("key");
        if (key.isEmpty()) {
            JSONObject previous = profiles.optJSONObject(id);
            HttpUrl previousUrl = previous == null ? null : endpoint(previous.getString("endpoint"));
            if (previousUrl == null || !endpoint.host().equals(previousUrl.host()) || endpoint.port() != previousUrl.port())
                throw problem("请为此服务填写密钥。");
            key = unlock(previous).key();
        }
        if (!key.matches("[!-~]{1,4096}")) throw problem("请输入有效的密钥。");
        String path = URLDecoder.decode(endpoint.encodedPath().replace("+", "%2B"), "UTF-8");
        if (path.contains(key) || endpoint.toString().contains(key) || model.contains(key))
            throw problem("请只在密钥栏填写密钥。");
        String sealed;
        try { sealed = secret.seal(new JSONObject().put("key", key)); }
        catch (Exception unavailable) { throw problem("无法保存本机模型设置，请检查设备安全存储后重试。"); }
        if (profiles.length() == 0 && !local.getJSONObject("routes").has(DEFAULT)) local.getJSONObject("routes").put(DEFAULT, id);
        profiles.put(id, new JSONObject().put("endpoint", endpoint.toString()).put("model", model).put("sealed", sealed));
        persist(local);
        return new Settings(endpoint, model, key).summary();
    }
}
