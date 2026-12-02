package cn.workbench.novelwriting;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLException;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;
import java.util.concurrent.ExecutionException;

@CapacitorPlugin(name = "WorkbenchDevice")
public final class WorkbenchPlugin extends Plugin {
    private static final String FILE_ERROR = "文件未能保存。请检查目标位置后重试。";
    private static final String OPEN_ERROR = "无法打开系统文件选择器。请稍后重试。";
    private static final String DRAFT_LIMIT = "旧稿文件超过 16 MiB，请拆成较小的 TXT 后再导入。";
    private static final String BACKUP_LIMIT = "备份文件超过 512 MB，无法在本机处理。";
    private final ExecutorService storage = Executors.newSingleThreadExecutor();
    private final java.util.ArrayDeque<Uri> incomingScreenshots = new java.util.ArrayDeque<>();
    private final ExecutorService webdav = Executors.newSingleThreadExecutor();
    private final ExecutorService communityNetwork = Executors.newSingleThreadExecutor();
    private final ExecutorService analysisNetwork = Executors.newFixedThreadPool(DeviceAnalysis.MAX_RUNNING);
    private final Map<String, File> stagedOutputs = new ConcurrentHashMap<>();
    private final OkHttpClient http = new OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).build();
    private DeviceLibrary library;
    private DeviceConnection connection;
    private DeviceCommunity community;
    private DeviceAnalysis analysis;
    private DeviceAnalysisProvider analysisProvider;
    private DeviceWritingTools writingTools;
    private DeviceBookQa bookQa;
    private DeviceBlindReading blindReading;
    private DeviceWorkReview workReview;
    private DeviceCollaboration collaboration;
    private DeviceProofVoice proofVoice;

    @Override public void load() {
        library = new DeviceLibrary(getContext());
        connection = new DeviceConnection(getContext());
        community = new DeviceCommunity(getContext(), http);
        DeviceModel model = new DeviceModel(getContext());
        analysisProvider = new DeviceAnalysisProvider(http);
        writingTools = new DeviceWritingTools(library, model);
        bookQa = new DeviceBookQa(library, model);
        blindReading = new DeviceBlindReading(library, model);
        workReview = new DeviceWorkReview(library, model);
        collaboration = new DeviceCollaboration(library, storage, http, getContext());
        proofVoice = new DeviceProofVoice(getContext());
        analysis = new DeviceAnalysis(library, model, analysisProvider,
                storage, analysisNetwork, () -> bridge.execute(() -> notifyListeners("analysisChanged", new JSObject())));
    }

    @Override protected void handleOnNewIntent(Intent intent) {
        if (intent == null || intent.getType() == null || !intent.getType().startsWith("image/")) return;
        java.util.LinkedHashSet<Uri> shared = new java.util.LinkedHashSet<>();
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            shared.add(androidx.core.content.IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri.class));
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            java.util.ArrayList<Uri> list = androidx.core.content.IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri.class);
            if (list != null) shared.addAll(list);
        } else return;
        ClipData clip = intent.getClipData();
        if (clip != null) for (int i = 0; i < Math.min(8, clip.getItemCount()); i++) shared.add(clip.getItemAt(i).getUri());
        synchronized (incomingScreenshots) {
            for (Uri uri : shared) {
                if (incomingScreenshots.size() == 8) break;
                // 只读取分享方授权的内容 URI。临时截图不写入书库。
                if (uri != null && "content".equals(uri.getScheme())) incomingScreenshots.add(uri);
            }
        }
        if (shared.stream().anyMatch(uri -> uri != null && "content".equals(uri.getScheme())))
            notifyListeners("sharedScreenshots", new JSObject());
    }

    @PluginMethod public void sharedScreenshots(PluginCall call) {
        dispatch(storage, call, () -> {
            String operation = call.getString("op", "count");
            Uri uri;
            synchronized (incomingScreenshots) {
                if ("discard".equals(operation)) incomingScreenshots.clear();
                if (!"read".equals(operation)) return new JSONObject().put("count", incomingScreenshots.size());
                uri = incomingScreenshots.pollFirst();
            }
            if (uri == null) return new JSONObject();
            return readRecordFile(uri, true);
        }, "无法读取分享的截图，请重新分享或在应用内选择图片。");
    }

    @PluginMethod public void pickRecordFile(PluginCall call) {
        boolean picture = "image".equals(call.getString("kind"));
        openPicker(call, new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(picture ? "image/*" : "*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
                "recordFileChosen", () -> {});
    }

    @ActivityCallback private void recordFileChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = chosen(result);
        dispatch(storage, call, () -> uri == null ? null : readRecordFile(uri, "image".equals(call.getString("kind"))),
                "无法读取所选资料，请检查本机文件后重试。");
    }

    private JSONObject readRecordFile(Uri uri, boolean picture) throws Exception {
        if (!"content".equals(uri.getScheme())) throw new IOException();
        var resolver = getContext().getContentResolver();
        String type = resolver.getType(uri);
        if (picture && type != null && !type.startsWith("image/")) throw new DeviceBackups.Feedback("所选资料的类型不是图片。");
        String name = displayName(uri, picture ? "截图.png" : "账单");
        try (InputStream input = resolver.openInputStream(uri); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            transfer(input, output, 12L * 1024 * 1024, "资料超过 12 MB，请拆分表格或裁小截图后重试。");
            return new JSONObject().put("name", name).put("type", type == null ? "" : type)
                    .put("bytes", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
        }
    }

    @PluginMethod public void proofVoice(PluginCall call) {
        proofVoice.execute(call);
    }

    @PluginMethod public void library(PluginCall call) {
        String operation = call.getString("op");
        JSONObject args = call.getObject("args", new JSObject());
        dispatch(storage, call, () -> {
            JSONObject result = library.execute(operation, args);
            if ("structure".equals(operation) && "chapterStatus".equals(args.optString("action"))) {
                try { analysis.markedStatus(args.getString("workId"), args.getString("chapterId"), args.getString("status")); }
                catch (Exception failure) {
                    // 章节状态已保存，分析入口可核对待处理版本或手动分析。
                }
            }
            return result;
        }, "本机书库暂时无法读写。请检查设备存储后重试。");
    }

    @PluginMethod public void connection(PluginCall call) {
        dispatch(webdav, call, () -> connection.execute(call.getString("op"), call.getObject("args", new JSObject())),
                "无法使用系统安全存储，请检查设备设置后重新填写连接信息。");
    }

    @PluginMethod public void analysis(PluginCall call) {
        dispatch(storage, call, () -> analysis.execute(call.getString("op"), call.getObject("args", new JSObject())),
                "本机分析暂时无法读写，请检查设备存储后重试。");
    }

    @PluginMethod public void writingTools(PluginCall call) {
        String operation = call.getString("op");
        JSONObject args = call.getObject("args", new JSObject());
        String error = "AI 创作暂未完成，请检查本机存储或模型设置后重试。";
        if ("generate".equals(operation) || "styleGenerate".equals(operation)) {
            dispatch(analysisNetwork, call, () -> {
                try {
                    if ("styleGenerate".equals(operation)) {
                        var job = storage.submit(() -> writingTools.beginStyle(args)).get();
                        var result = analysisProvider.requestStyle(job.settings(), job.input());
                        return storage.submit(() -> writingTools.finishStyle(job, result)).get();
                    }
                    var job = storage.submit(() -> writingTools.begin(args)).get();
                    var result = writingTools.generate(job, analysisProvider);
                    return storage.submit(() -> writingTools.finish(job, result)).get();
                } catch (ExecutionException queued) {
                    if (queued.getCause() instanceof DeviceBackups.Feedback feedback) throw feedback;
                    throw queued;
                }
            }, error);
        } else {
            dispatch(storage, call, () -> switch (operation) {
                case "apply" -> writingTools.write(args);
                case "styleSave" -> writingTools.writeStyle(args);
                default -> writingTools.execute(operation, args);
            }, error);
        }
    }

    @PluginMethod public void bookQa(PluginCall call) {
        String operation = call.getString("op");
        JSONObject args = call.getObject("args", new JSObject());
        if ("send".equals(operation)) {
            dispatch(analysisNetwork, call, () -> {
                try {
                    var job = storage.submit(() -> bookQa.begin(args.getString("token"), analysisProvider)).get();
                    if (job == null) return DeviceBookQa.status("stale");
                    var outcome = job.request().await();
                    return storage.submit(() -> bookQa.finish(job, outcome)).get();
                } catch (ExecutionException queued) {
                    if (queued.getCause() instanceof DeviceBackups.Feedback feedback) throw feedback;
                    throw queued;
                }
            }, DeviceBookQa.FAILURE);
        } else {
            dispatch(storage, call, () -> bookQa.execute(operation, args), DeviceBookQa.FAILURE);
        }
    }

    @PluginMethod public void blindReading(PluginCall call) {
        String operation = call.getString("op");
        JSONObject args = call.getObject("args", new JSObject());
        if ("send".equals(operation)) {
            dispatch(analysisNetwork, call, () -> {
                try {
                    var pending = storage.submit(() -> blindReading.begin(args, analysisProvider)).get();
                    if (pending == null) return DeviceBookQa.status("stale");
                    var result = pending.await();
                    return storage.submit(() -> blindReading.finish(pending, result)).get();
                } catch (ExecutionException queued) {
                    if (queued.getCause() instanceof DeviceBackups.Feedback feedback) throw feedback;
                    throw queued;
                }
            }, DeviceBlindReading.FAILURE);
        } else {
            dispatch(storage, call, () -> blindReading.execute(operation, args), DeviceBlindReading.FAILURE);
        }
    }

    @PluginMethod public void workReview(PluginCall call) {
        String operation = call.getString("op");
        JSONObject args = call.getObject("args", new JSObject());
        if ("send".equals(operation)) {
            dispatch(analysisNetwork, call, () -> {
                try {
                    var job = storage.submit(() -> workReview.begin(args.getString("token"), analysisProvider)).get();
                    if (job == null) return DeviceWorkReview.status("stale");
                    var outcome = job.request().await();
                    return storage.submit(() -> workReview.finish(job, outcome)).get();
                } catch (ExecutionException queued) {
                    if (queued.getCause() instanceof DeviceBackups.Feedback feedback) throw feedback;
                    throw queued;
                }
            }, DeviceWorkReview.FAILURE);
        } else {
            dispatch(storage, call, () -> workReview.execute(operation, args), DeviceWorkReview.FAILURE);
        }
    }

    @PluginMethod public void request(PluginCall call) {
        dispatch(webdav, call, () -> send(call), "暂时无法连接 WebDAV。请检查网络或稍后重试，本机稿保持原样。");
    }

    @PluginMethod public void community(PluginCall call) {
        dispatch(communityNetwork, call, () -> community.execute(call.getData()), DeviceCommunity.OFFLINE);
    }

    @PluginMethod public void collaboration(PluginCall call) {
        dispatch(webdav, call, () -> collaboration.execute(call.getString("op"),
                call.getObject("args", new JSObject()), call.getObject("connection", new JSObject())), DeviceCollaboration.UNAVAILABLE);
    }

    private void dispatch(ExecutorService executor, PluginCall call, Callable<JSONObject> action, String error) {
        Runnable task = () -> {
            try {
                JSONObject value = action.call();
                call.resolve(new JSObject().put("value", value == null ? JSONObject.NULL : value));
            } catch (DeviceConnection.Feedback feedback) {
                call.reject(feedback.getMessage());
            } catch (DeviceBackups.Feedback feedback) {
                call.reject(feedback.getMessage());
            } catch (SSLException certificate) {
                call.reject("HTTPS 证书无法通过校验。请检查服务地址和系统信任设置。");
            } catch (Exception failure) {
                // 原生异常可能含请求地址或用户数据，仅返回固定反馈。
                call.reject(error);
            }
        };
        try {
            executor.execute(task);
        } catch (RejectedExecutionException closed) {
            call.reject("写作台已关闭，请重新打开后再试。");
        }
    }

    private JSONObject send(PluginCall call) throws Exception {
        HttpUrl url = HttpUrl.get(call.getString("url"));
        String method = call.getString("method");
        if (method == null || !method.matches("GET|PROPFIND|PROPPATCH|MKCOL|PUT|DELETE")) throw new IllegalArgumentException();
        String auth = connection.authorization(url, Boolean.TRUE.equals(call.getBoolean("candidate")), method);
        Request.Builder request = new Request.Builder().url(url).header("Authorization", auth)
                .header("Cache-Control", "no-store, no-cache").header("Accept-Encoding", "identity");
        JSObject headers = call.getObject("headers", new JSObject());
        for (String name : new String[]{"Depth", "If-Match", "If-None-Match"}) {
            String value = headers.getString(name);
            if (value != null) request.header(name, value);
        }
        String content = call.getString("body");
        String type = headers.getString("Content-Type");
        RequestBody body = content == null ? null : RequestBody.create(content, type == null ? null : MediaType.get(type));
        okhttp3.Call exchange = http.newCall(request.method(method, body).build());
        int timeout = Math.min(12_000, Math.max(100, call.getInt("timeout", 12_000)));
        exchange.timeout().timeout(timeout, TimeUnit.MILLISECONDS);
        try (Response reply = exchange.execute()) {
            JSONObject result = new JSONObject().put("status", reply.code()).put("body", "");
            if (reply.headers("ETag").size() == 1) result.put("etag", reply.header("ETag"));
            boolean read = method.equals("GET") && reply.code() == 200 || method.equals("PROPFIND") && reply.code() == 207;
            if (read && reply.body() != null) {
                boolean ledger = url.pathSegments().get(url.pathSize() - 1).startsWith("ledger-");
                int cap = (ledger ? 8 : method.equals("GET") ? 64 : 2) * 1024 * 1024;
                if (reply.body().contentLength() > cap) throw tooLarge();
                try (InputStream input = reply.body().byteStream(); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                    byte[] buffer = new byte[8192];
                    for (int count; (count = input.read(buffer)) != -1;) {
                        if (output.size() + count > cap) throw tooLarge();
                        output.write(buffer, 0, count);
                    }
                    result.put("body", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
                }
            }
            return result;
        }
    }

    private DeviceConnection.Feedback tooLarge() {
        return new DeviceConnection.Feedback("远端响应超出同步大小上限。本机稿保持原样。");
    }

    @PluginMethod public void libraryFile(PluginCall call) {
        switch (call.getString("op", "")) {
            case "saveText", "shareText", "saveBackup", "saveBookZip" -> storage.execute(() -> prepareOutput(call));
            case "chooseBackup" -> openPicker(call, new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
                    "backupChosen", () -> {});
            case "chooseImport" -> openPicker(call, new Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
                    "importChosen", () -> {});
            case "previewSaved" -> dispatch(storage, call, () -> library.previewSavedBackup(call.getString("name", "")),
                    "无法读取这份本机备份。");
            case "cancelRestore" -> dispatch(storage, call, () -> { library.cancelRestore(); return null; }, OPEN_ERROR);
            case "restore" -> dispatch(storage, call, () -> library.restore(call.getString("token", "")),
                    "无法完成恢复。请检查本机书库及恢复前副本。");
            default -> call.reject("未知的文件操作。");
        }
    }

    private void openPicker(PluginCall call, Intent intent, String callback, Runnable cleanup) {
        getActivity().runOnUiThread(() -> {
            try { startActivityForResult(call, intent, callback); }
            catch (Exception unavailable) {
                cleanup.run();
                call.reject(OPEN_ERROR);
            }
        });
    }

    private File cacheDirectory(String name) throws IOException {
        File directory = new File(getContext().getCacheDir(), name);
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException();
        File[] expired = directory.listFiles(file -> file.lastModified() < System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1));
        if (expired != null) for (File file : expired) {
            File[] contents = file.isDirectory() ? file.listFiles() : null;
            if (contents != null) for (File content : contents) content.delete();
            file.delete();
        }
        return directory;
    }

    private String documentName(String title, String extension) {
        String safe = title.replaceAll("[\\\\/:*?\"<>|]", "－");
        int end = 0;
        int bytes = 0;
        while (end < safe.length() && bytes < 200) {
            int point = safe.codePointAt(end);
            bytes += new String(Character.toChars(point)).getBytes(StandardCharsets.UTF_8).length;
            end += Character.charCount(point);
        }
        return safe.substring(0, end) + extension;
    }

    private void prepareOutput(PluginCall call) {
        File file = null;
        try {
            String op = call.getString("op");
            boolean backup = "saveBackup".equals(op);
            boolean share = "shareText".equals(op);
            boolean zip = "saveBookZip".equals(op);
            String mime = backup ? "application/vnd.sqlite3" : zip ? "application/zip" : "text/plain";
            String name;
            if (backup) {
                name = "网文创作工作台-书库备份.sqlite";
                file = File.createTempFile("output-", ".sqlite", cacheDirectory("library-file-staging"));
                library.manualBackup(file);
            } else if (zip) {
                name = documentName(call.getString("name", "作品"), ".zip");
                file = File.createTempFile("output-", ".zip", cacheDirectory("library-file-staging"));
                try (FileOutputStream output = new FileOutputStream(file)) {
                    output.write(Base64.decode(call.getString("bytes", ""), Base64.DEFAULT));
                }
            } else {
                String id = call.getString("id", "");
                name = documentName(library.workTitle(id), ".txt");
                if (share) {
                    File directory = new File(cacheDirectory("shared-manuscripts"), UUID.randomUUID().toString());
                    if (!directory.mkdir()) throw new IOException();
                    file = new File(directory, name);
                } else {
                    file = File.createTempFile("output-", ".txt", cacheDirectory("library-file-staging"));
                }
                library.writeWorkText(id, file);
            }
            File ready = file;
            if (share) {
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".files", ready);
                Intent send = new Intent(Intent.ACTION_SEND).setType(mime)
                        .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                send.setClipData(ClipData.newRawUri(name, uri));
                openPicker(call, Intent.createChooser(send, "分享整本 TXT"), "shareClosed", () -> ready.delete());
            } else {
                stagedOutputs.put(call.getCallbackId(), ready);
                Intent create = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(mime).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION).putExtra(Intent.EXTRA_TITLE, name);
                openPicker(call, create, "outputChosen", () -> {
                    stagedOutputs.remove(call.getCallbackId());
                    ready.delete();
                });
            }
        } catch (DeviceBackups.Feedback feedback) {
            if (file != null) file.delete();
            call.reject(feedback.getMessage());
        } catch (Exception failure) {
            if (file != null) SQLiteDatabase.deleteDatabase(file);
            call.reject("无法生成文件。请检查本机存储后重试。");
        }
    }

    private static Uri chosen(ActivityResult result) {
        return result.getResultCode() == Activity.RESULT_OK && result.getData() != null ? result.getData().getData() : null;
    }

    private static void transfer(InputStream input, OutputStream output, long limit, String limitMessage) throws IOException, DeviceBackups.Feedback {
        if (input == null || output == null) throw new IOException();
        byte[] buffer = new byte[32 * 1024];
        long size = 0;
        for (int count; (count = input.read(buffer)) != -1;) {
            size += count;
            if (size > limit) throw new DeviceBackups.Feedback(limitMessage);
            output.write(buffer, 0, count);
        }
    }

    @ActivityCallback private void outputChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = chosen(result);
        File file = stagedOutputs.remove(call.getCallbackId());
        storage.execute(() -> {
            try {
                if (uri != null) {
                    if (file == null) throw new IOException();
                    try (InputStream input = new FileInputStream(file);
                            OutputStream output = getContext().getContentResolver().openOutputStream(uri, "w")) {
                        transfer(input, output, Long.MAX_VALUE, FILE_ERROR);
                    }
                }
                call.resolve(new JSObject().put("value", uri != null));
            } catch (Exception failure) {
                // 系统创建的是新文档。提供器支持删除时，撤回写入失败的半成品。
                try { DocumentsContract.deleteDocument(getContext().getContentResolver(), uri); }
                catch (Exception ignored) { /* 由文档提供器决定是否允许删除。 */ }
                call.reject(FILE_ERROR);
            } finally {
                if (file != null) file.delete();
            }
        });
    }

    private String displayName(Uri uri, String fallback) {
        try (Cursor cursor = getContext().getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            return cursor != null && cursor.moveToFirst() && !cursor.isNull(0) ? cursor.getString(0) : fallback;
        }
    }

    @ActivityCallback private void importChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = chosen(result);
        dispatch(storage, call, () -> {
            if (uri == null) return null;
            String name = displayName(uri, "");
            if (name.length() <= 4 || !name.regionMatches(true, name.length() - 4, ".txt", 0, 4)) {
                throw new DeviceBackups.Feedback("请选择一份 UTF-8 .txt 旧稿。");
            }
            try (InputStream input = getContext().getContentResolver().openInputStream(uri);
                    ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                transfer(input, output, 16L * 1024 * 1024, DRAFT_LIMIT);
                return new JSONObject().put("name", name).put("generation", library.generation())
                        .put("bytes", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
            }
        }, "未能读取旧稿文件，请确认文件仍可访问后再试。");
    }

    @ActivityCallback private void shareClosed(PluginCall call, ActivityResult result) {
        if (call != null) call.resolve(new JSObject().put("value", JSONObject.NULL));
    }

    @ActivityCallback private void backupChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = chosen(result);
        dispatch(storage, call, () -> {
            library.cancelRestore();
            if (uri == null) return null;
            String name = displayName(uri, "所选备份");
            var resolver = getContext().getContentResolver();
            File staged = File.createTempFile("restore-", ".sqlite", cacheDirectory("library-file-staging"));
            boolean ready = false;
            try {
                try (InputStream input = resolver.openInputStream(uri); FileOutputStream output = new FileOutputStream(staged)) {
                    transfer(input, output, DeviceBackups.SIZE_LIMIT, BACKUP_LIMIT);
                }
                JSONObject preview = library.previewBackup(staged, name);
                ready = true;
                return preview;
            } finally {
                if (!ready) SQLiteDatabase.deleteDatabase(staged);
            }
        }, "无法读取所选文件。请检查文件位置和访问权限后重试。");
    }

    @PluginMethod public void exportDraft(PluginCall call) {
        Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("text/plain").addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                .putExtra(Intent.EXTRA_TITLE, call.getString("name", "章节草稿.txt"));
        try { startActivityForResult(call, picker, "draftChosen"); }
        catch (Exception unavailable) { call.reject("无法打开系统文件选择器。草稿仍可在正文中查看。"); }
    }

    @ActivityCallback private void draftChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = result.getData() == null ? null : result.getData().getData();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null) {
            call.resolve(new JSObject().put("value", false));
            return;
        }
        storage.execute(() -> {
            // 创建文档的选择器返回新文件，使用提供器支持的标准写入模式。
            try (OutputStream output = getActivity().getContentResolver().openOutputStream(uri)) {
                if (output == null) throw new IllegalStateException();
                output.write(call.getString("body", "").getBytes(StandardCharsets.UTF_8));
                // 文件关闭成功后才报告另存完成。
            } catch (Exception failure) {
                call.reject("草稿文件未能写入。请检查目标位置后重试。");
                return;
            }
            call.resolve(new JSObject().put("value", true));
        });
    }

    @Override protected void handleOnDestroy() {
        proofVoice.close();
        analysis.stopAcceptingResults();
        storage.execute(() -> {
            try { analysis.interruptOnStorageThread(); }
            finally { library.close(); }
        });
        storage.shutdown();
        webdav.shutdown();
    }
}
