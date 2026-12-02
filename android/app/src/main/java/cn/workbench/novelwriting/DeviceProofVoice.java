package cn.workbench.novelwriting;

import android.content.Context;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

final class DeviceProofVoice {
    private static final String FAILED = "系统中文语音暂时无法合成。";
    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ArrayList<PluginCall> probes = new ArrayList<>();
    private TextToSpeech engine;
    private boolean ready;
    private Job job;

    private record Job(String id, File file, PluginCall call) { }

    DeviceProofVoice(Context context) {
        this.context = context;
    }

    void execute(PluginCall call) {
        main.post(() -> {
            switch (call.getString("op", "")) {
                case "available" -> probe(call);
                case "synthesize" -> synthesize(call);
                case "stop" -> {
                    cancel();
                    call.resolve(new JSObject());
                }
                default -> call.reject(FAILED);
            }
        });
    }

    private void probe(PluginCall call) {
        probes.add(call);
        if (engine != null) {
            if (ready) report();
            return;
        }
        engine = new TextToSpeech(context, status -> main.post(() -> {
            if (engine == null) return;
            if (status != TextToSpeech.SUCCESS) {
                engine.shutdown();
                engine = null;
                report();
                return;
            }
            engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { }
                @Override public void onDone(String id) { main.post(() -> complete(id, true)); }
                @Override public void onError(String id) { main.post(() -> complete(id, false)); }
                @Override public void onStop(String id, boolean interrupted) { main.post(() -> complete(id, false)); }
            });
            ready = true;
            report();
        }));
    }

    private Voice voice() {
        if (!ready || engine == null) return null;
        Set<Voice> voices = engine.getVoices();
        if (voices == null) return null;
        return voices.stream().filter(voice -> "zh".equals(voice.getLocale().getLanguage()) &&
                !voice.isNetworkConnectionRequired() && !voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED))
                .min(Comparator.comparing((Voice voice) -> !Locale.SIMPLIFIED_CHINESE.equals(voice.getLocale()))
                        .thenComparing(Comparator.comparingInt(Voice::getQuality).reversed()).thenComparing(Voice::getName)).orElse(null);
    }

    private void report() {
        boolean available = voice() != null;
        for (PluginCall probe : probes) probe.resolve(new JSObject().put("available", available));
        probes.clear();
    }

    private void synthesize(PluginCall call) {
        String text = call.getString("text");
        Voice voice = voice();
        if (voice == null || text == null || text.isBlank() || text.length() > 900 ||
                engine.setVoice(voice) != TextToSpeech.SUCCESS) {
            call.reject(FAILED);
            return;
        }
        cancel();
        try {
            String id = UUID.randomUUID().toString();
            File file = File.createTempFile("reading-", ".wav", context.getCacheDir());
            job = new Job(id, file, call);
            int status = engine.synthesizeToFile(text, new Bundle(), file, id);
            if (status != TextToSpeech.SUCCESS) complete(id, false);
            else main.postDelayed(() -> {
                if (job != null && job.id().equals(id)) cancel();
            }, 45_000);
        } catch (Exception failure) {
            if (job != null) cancel();
            else call.reject(FAILED);
        }
    }

    private void complete(String id, boolean success) {
        Job result = job;
        if (result == null || !result.id().equals(id)) return;
        job = null;
        try {
            if (!success || result.file().length() < 45 || result.file().length() > 16 * 1024 * 1024) {
                result.call().reject(FAILED);
            } else {
                String audio = Base64.encodeToString(Files.readAllBytes(result.file().toPath()), Base64.NO_WRAP);
                result.call().resolve(new JSObject().put("audio", audio));
            }
        } catch (Exception failure) {
            result.call().reject(FAILED);
        } finally {
            result.file().delete();
        }
    }

    private void cancel() {
        if (job == null) return;
        String id = job.id();
        if (engine != null) engine.stop();
        complete(id, false);
    }

    void close() {
        main.post(() -> {
            cancel();
            if (engine != null) engine.shutdown();
            engine = null;
            ready = false;
            report();
        });
    }
}
