package cn.workbench.novelwriting;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

final class DeviceSecret {
    private final String alias;

    DeviceSecret(String alias) { this.alias = alias; }

    String seal(JSONObject value) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] payload = cipher.doFinal(value.toString().getBytes(StandardCharsets.UTF_8));
        byte[] nonce = cipher.getIV();
        return Base64.encodeToString(ByteBuffer.allocate(nonce.length + payload.length).put(nonce).put(payload).array(), Base64.NO_WRAP);
    }

    JSONObject open(String saved) throws Exception {
        ByteBuffer coded = ByteBuffer.wrap(Base64.decode(saved, Base64.NO_WRAP));
        byte[] nonce = new byte[12];
        coded.get(nonce);
        byte[] payload = new byte[coded.remaining()];
        coded.get(payload);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, nonce));
        return new JSONObject(new String(cipher.doFinal(payload), StandardCharsets.UTF_8));
    }

    SecretKey key(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(alias, null);
        if (key != null) return key;
        if (!create) throw new IllegalStateException();
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
}
