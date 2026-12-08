package app.nodal;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;
import android.webkit.WebView;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Everything NODAL's desktop main process gets from the operating system, for Android:
 * the key store, encrypted files, network requests and file pickers. The web side
 * is src/mobile/backend/native.ts.
 *
 * Provider API keys come in through keysSet and never go back to the WebView. A request
 * names a key with "nodal-key-ref:<providerId>" in a header, and this class puts the key
 * in, only when the request goes to the host the key was saved for.
 */
@CapacitorPlugin(name = "NodalNative")
public class NodalNativePlugin extends Plugin {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String DATA_KEY_ALIAS = "nodal-data-v1";
    private static final String KEY_REF = "nodal-key-ref:";
    private static final Pattern BLOB_NAME = Pattern.compile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$");
    private static final Pattern PROVIDER_ID = Pattern.compile("^[A-Za-z0-9._:-]{1,128}$");
    private static final Pattern KEY_REF_IN_HEADER = Pattern.compile(Pattern.quote(KEY_REF) + "([A-Za-z0-9._:-]{1,128})");
    private static final int GCM_IV = 12;
    private static final int GCM_TAG_BITS = 128;
    private static final int CHUNK = 16 * 1024;
    private static final long MAX_OPEN_BYTES = 256L * 1024 * 1024;

    private final ExecutorService io = Executors.newCachedThreadPool();
    private final Map<String, HttpURLConnection> requests = new ConcurrentHashMap<>();
    private final Map<String, Boolean> cancelled = new ConcurrentHashMap<>();
    private final Object keysLock = new Object();

    // ---------------------------------------------------------------- encryption at rest

    private SecretKey dataKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE);
        ks.load(null);
        KeyStore.Entry entry = ks.getEntry(DATA_KEY_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        gen.init(
            new KeyGenParameterSpec.Builder(DATA_KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        );
        return gen.generateKey();
    }

    /** nonce (12 bytes) followed by ciphertext and tag. */
    private byte[] seal(byte[] plain, byte[] aad) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, dataKey());
        c.updateAAD(aad);
        byte[] iv = c.getIV();
        byte[] body = c.doFinal(plain);
        byte[] out = new byte[iv.length + body.length];
        System.arraycopy(iv, 0, out, 0, iv.length);
        System.arraycopy(body, 0, out, iv.length, body.length);
        return out;
    }

    private byte[] open(byte[] sealed, byte[] aad) throws Exception {
        if (sealed.length < GCM_IV + GCM_TAG_BITS / 8) throw new IOException("The file is too short.");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, dataKey(), new GCMParameterSpec(GCM_TAG_BITS, sealed, 0, GCM_IV));
        c.updateAAD(aad);
        return c.doFinal(sealed, GCM_IV, sealed.length - GCM_IV);
    }

    private static byte[] aad(String kind, String name) {
        return ("nodal:" + kind + ":" + name).getBytes(StandardCharsets.UTF_8);
    }

    private static void writeAtomic(File file, byte[] data) throws IOException {
        AtomicFile af = new AtomicFile(file);
        FileOutputStream out = af.startWrite();
        try {
            out.write(data);
            af.finishWrite(out);
        } catch (IOException e) {
            af.failWrite(out);
            throw e;
        }
    }

    private static byte[] readAll(InputStream in, long limit) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[64 * 1024];
        long total = 0;
        int n;
        while ((n = in.read(chunk)) != -1) {
            total += n;
            if (total > limit) throw new IOException("The file is too large.");
            buf.write(chunk, 0, n);
        }
        return buf.toByteArray();
    }

    // ---------------------------------------------------------------- blobs

    private File blobDir() {
        File dir = new File(getContext().getFilesDir(), "blobs");
        if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("Could not create the data folder.");
        return dir;
    }

    private static boolean validBlobName(String name) {
        return name != null && BLOB_NAME.matcher(name).matches() && !name.contains("..");
    }

    @PluginMethod
    public void blobRead(PluginCall call) {
        String name = call.getString("name");
        if (!validBlobName(name)) {
            call.reject("Invalid file name.");
            return;
        }
        io.execute(() -> {
            try {
                File f = new File(blobDir(), name);
                JSObject ret = new JSObject();
                if (!f.exists()) {
                    ret.put("data", JSONObject.NULL);
                } else {
                    byte[] plain = open(new AtomicFile(f).readFully(), aad("blob", name));
                    ret.put("data", Base64.encodeToString(plain, Base64.NO_WRAP));
                }
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Could not read " + name + ": " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void blobWrite(PluginCall call) {
        String name = call.getString("name");
        String data = call.getString("data");
        if (!validBlobName(name) || data == null) {
            call.reject("Invalid file name or data.");
            return;
        }
        io.execute(() -> {
            try {
                byte[] plain = Base64.decode(data, Base64.DEFAULT);
                writeAtomic(new File(blobDir(), name), seal(plain, aad("blob", name)));
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not save " + name + ": " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void blobDelete(PluginCall call) {
        String name = call.getString("name");
        if (!validBlobName(name)) {
            call.reject("Invalid file name.");
            return;
        }
        io.execute(() -> {
            new AtomicFile(new File(blobDir(), name)).delete();
            call.resolve();
        });
    }

    @PluginMethod
    public void blobList(PluginCall call) {
        String prefix = call.getString("prefix", "");
        io.execute(() -> {
            JSArray items = new JSArray();
            File[] files = blobDir().listFiles();
            if (files != null) {
                for (File f : files) {
                    String n = f.getName();
                    // AtomicFile keeps "<name>.bak" while a write is in flight.
                    if (n.endsWith(".bak") || n.endsWith(".new") || !n.startsWith(prefix) || !validBlobName(n)) continue;
                    JSObject o = new JSObject();
                    o.put("name", n);
                    o.put("mtime", f.lastModified());
                    items.put(o);
                }
            }
            JSObject ret = new JSObject();
            ret.put("items", items);
            call.resolve(ret);
        });
    }

    // ---------------------------------------------------------------- API keys

    private File keysFile() {
        return new File(getContext().getFilesDir(), "keys.bin");
    }

    /** providerId -> { host, key, last4 }. Only ever read and written inside keysLock. */
    private JSONObject loadKeys() throws Exception {
        File f = keysFile();
        if (!f.exists()) return new JSONObject();
        byte[] plain = open(new AtomicFile(f).readFully(), aad("keys", "v1"));
        return new JSONObject(new String(plain, StandardCharsets.UTF_8));
    }

    private void saveKeys(JSONObject keys) throws Exception {
        writeAtomic(keysFile(), seal(keys.toString().getBytes(StandardCharsets.UTF_8), aad("keys", "v1")));
    }

    @PluginMethod
    public void keysList(PluginCall call) {
        io.execute(() -> {
            JSObject ret = new JSObject();
            JSArray list = new JSArray();
            try {
                synchronized (keysLock) {
                    dataKey();
                    JSONObject keys = loadKeys();
                    Iterator<String> it = keys.keys();
                    while (it.hasNext()) {
                        String id = it.next();
                        JSONObject k = keys.getJSONObject(id);
                        JSObject o = new JSObject();
                        o.put("providerId", id);
                        o.put("host", k.getString("host"));
                        if (k.has("last4")) o.put("last4", k.getString("last4"));
                        list.put(o);
                    }
                }
                ret.put("available", true);
            } catch (Exception e) {
                ret.put("available", false);
                ret.put("reason", "The Android Keystore could not be used: " + e.getMessage());
            }
            ret.put("keys", list);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void keysSet(PluginCall call) {
        String providerId = call.getString("providerId");
        String host = call.getString("host");
        String key = call.getString("key");
        if (providerId == null || !PROVIDER_ID.matcher(providerId).matches() || host == null || host.isEmpty() || key == null || key.isEmpty()) {
            call.reject("Invalid key.");
            return;
        }
        io.execute(() -> {
            try {
                synchronized (keysLock) {
                    JSONObject keys = loadKeys();
                    JSONObject k = new JSONObject();
                    k.put("host", host.toLowerCase(Locale.ROOT));
                    k.put("key", key);
                    if (key.length() >= 12) k.put("last4", key.substring(key.length() - 4));
                    keys.put(providerId, k);
                    saveKeys(keys);
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not save the key: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void keysClear(PluginCall call) {
        String providerId = call.getString("providerId");
        if (providerId == null) {
            call.reject("Invalid provider.");
            return;
        }
        io.execute(() -> {
            try {
                synchronized (keysLock) {
                    JSONObject keys = loadKeys();
                    keys.remove(providerId);
                    saveKeys(keys);
                }
                call.resolve();
            } catch (Exception e) {
                call.reject("Could not remove the key: " + e.getMessage());
            }
        });
    }

    // ---------------------------------------------------------------- network

    /** The same host string the web side's `new URL(...).host` gives: host, plus the port when one is written. */
    private static String hostOf(URL url) {
        String h = url.getHost().toLowerCase(Locale.ROOT);
        if (h.contains(":") && !h.startsWith("[")) h = "[" + h + "]";
        return url.getPort() == -1 ? h : h + ":" + url.getPort();
    }

    /** Plain http only carries a key to this phone or a private network address. */
    private static boolean isLocalHost(String host) {
        String h = host.toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
        if (h.equals("localhost") || h.endsWith(".localhost")) return true;
        // Only literal addresses: no DNS lookup happens here.
        boolean v4 = h.matches("^[0-9]{1,3}(\\.[0-9]{1,3}){3}$");
        boolean v6 = h.contains(":") && h.matches("^[0-9a-f:.]+$");
        if (!v4 && !v6) return false;
        try {
            InetAddress a = InetAddress.getByName(h);
            if (a.isLoopbackAddress() || a.isSiteLocalAddress() || a.isLinkLocalAddress()) return true;
            // fc00::/7, unique local IPv6.
            return a instanceof Inet6Address && (a.getAddress()[0] & 0xfe) == 0xfc;
        } catch (Exception e) {
            return false;
        }
    }

    private void emit(String id, String kind, JSObject extra) {
        JSObject e = extra == null ? new JSObject() : extra;
        e.put("id", id);
        e.put("kind", kind);
        notifyListeners("http", e);
    }

    private void emitError(String id, String code, String message) {
        JSObject e = new JSObject();
        e.put("code", code);
        e.put("message", message);
        emit(id, "error", e);
    }

    @PluginMethod
    public void httpStart(PluginCall call) {
        String id = call.getString("id");
        String urlText = call.getString("url");
        String method = call.getString("method", "GET");
        JSObject headers = call.getObject("headers", new JSObject());
        String body = call.getString("body");
        int timeoutMs = call.getInt("timeoutMs", 30000);
        if (id == null || urlText == null) {
            call.reject("Invalid request.");
            return;
        }
        final URL url;
        try {
            url = new URL(urlText);
        } catch (Exception e) {
            call.reject("Invalid address.");
            return;
        }
        String scheme = url.getProtocol().toLowerCase(Locale.ROOT);
        if (!scheme.equals("https") && !scheme.equals("http")) {
            call.reject("Only http and https are allowed.");
            return;
        }
        call.resolve();
        io.execute(() -> runRequest(id, url, method, headers, body, timeoutMs));
    }

    private void runRequest(String id, URL url, String method, JSObject headers, String body, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            String host = hostOf(url);
            boolean plain = url.getProtocol().equalsIgnoreCase("http");
            conn = (HttpURLConnection) url.openConnection();
            requests.put(id, conn);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(Math.max(1000, timeoutMs));
            // The web side gives up on a silent stream itself and cancels the request.
            conn.setReadTimeout(0);
            conn.setRequestMethod(method.toUpperCase(Locale.ROOT));

            Iterator<String> names = headers.keys();
            while (names.hasNext()) {
                String name = names.next();
                String value = headers.getString(name);
                if (value == null) continue;
                java.util.regex.Matcher m = KEY_REF_IN_HEADER.matcher(value);
                if (m.find()) {
                    String providerId = m.group(1);
                    String key;
                    synchronized (keysLock) {
                        JSONObject keys = loadKeys();
                        JSONObject k = keys.optJSONObject(providerId);
                        if (k == null) {
                            emitError(id, "blocked", "No key is saved for this provider.");
                            return;
                        }
                        if (!k.getString("host").equals(host)) {
                            emitError(id, "blocked", "The key for this provider is only sent to " + k.getString("host") + ".");
                            return;
                        }
                        key = k.getString("key");
                    }
                    if (plain && !isLocalHost(url.getHost())) {
                        emitError(id, "blocked", "A key is never sent over plain http to an address outside this phone or your network.");
                        return;
                    }
                    value = value.substring(0, m.start()) + key + value.substring(m.end());
                }
                conn.setRequestProperty(name, value);
            }

            if (body != null) {
                byte[] bytes = Base64.decode(body, Base64.DEFAULT);
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bytes);
                }
            }

            int status = conn.getResponseCode();
            JSObject head = new JSObject();
            head.put("status", status);
            JSObject h = new JSObject();
            for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
                if (e.getKey() == null) continue;
                h.put(e.getKey().toLowerCase(Locale.ROOT), String.join(", ", e.getValue()));
            }
            head.put("headers", h);
            emit(id, "head", head);

            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in != null) {
                try (InputStream s = in) {
                    byte[] chunk = new byte[CHUNK];
                    int n;
                    while ((n = s.read(chunk)) != -1) {
                        if (cancelled.containsKey(id)) break;
                        JSObject d = new JSObject();
                        d.put("data", Base64.encodeToString(chunk, 0, n, Base64.NO_WRAP));
                        emit(id, "data", d);
                    }
                }
            }
            if (cancelled.containsKey(id)) emitError(id, "cancelled", "Cancelled.");
            else emit(id, "end", null);
        } catch (SocketTimeoutException e) {
            emitError(id, cancelled.containsKey(id) ? "cancelled" : "timeout", "The server did not answer in time.");
        } catch (Exception e) {
            emitError(id, cancelled.containsKey(id) ? "cancelled" : "network", e.getMessage() == null ? "Network request failed." : e.getMessage());
        } finally {
            requests.remove(id);
            cancelled.remove(id);
            if (conn != null) conn.disconnect();
        }
    }

    @PluginMethod
    public void httpCancel(PluginCall call) {
        String id = call.getString("id");
        if (id != null) {
            HttpURLConnection conn = requests.get(id);
            if (conn != null) {
                cancelled.put(id, true);
                io.execute(conn::disconnect);
            }
        }
        call.resolve();
    }

    // ---------------------------------------------------------------- documents

    @PluginMethod
    public void saveDocument(PluginCall call) {
        String name = call.getString("name", "nodal-export");
        String mime = call.getString("mime", "application/octet-stream");
        if (call.getString("data") == null) {
            call.reject("Nothing to save.");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mime);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "saveDocumentResult");
    }

    @ActivityCallback
    private void saveDocumentResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != android.app.Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("saved", false);
            call.resolve(ret);
            return;
        }
        Uri uri = data.getData();
        String b64 = call.getString("data");
        io.execute(() -> {
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (out == null) throw new IOException("The file could not be opened.");
                out.write(Base64.decode(b64, Base64.DEFAULT));
                JSObject ret = new JSObject();
                ret.put("saved", true);
                ret.put("name", displayName(uri));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Could not save the file: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void openDocument(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        try {
            JSArray mimes = call.getArray("mimes", new JSArray());
            String[] list = new String[mimes.length()];
            for (int i = 0; i < mimes.length(); i++) list[i] = mimes.getString(i);
            if (list.length > 0) intent.putExtra(Intent.EXTRA_MIME_TYPES, list);
        } catch (JSONException e) {
            // Any file, then.
        }
        startActivityForResult(call, intent, "openDocumentResult");
    }

    @ActivityCallback
    private void openDocumentResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != android.app.Activity.RESULT_OK || data == null || data.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        Uri uri = data.getData();
        io.execute(() -> {
            try (InputStream in = getContext().getContentResolver().openInputStream(uri)) {
                if (in == null) throw new IOException("The file could not be opened.");
                byte[] bytes = readAll(in, MAX_OPEN_BYTES);
                JSObject ret = new JSObject();
                ret.put("cancelled", false);
                ret.put("name", displayName(uri));
                ret.put("size", bytes.length);
                ret.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Could not read the file: " + e.getMessage());
            }
        });
    }

    private String displayName(Uri uri) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {
            // Fall through.
        }
        String last = uri.getLastPathSegment();
        return last == null ? "file" : last;
    }

    // ---------------------------------------------------------------- the rest

    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        Uri uri = url == null ? null : Uri.parse(url);
        if (uri == null || uri.getScheme() == null || !(uri.getScheme().equals("https") || uri.getScheme().equals("http"))) {
            call.reject("Only web links can be opened.");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No app can open this link.");
        }
    }

    @PluginMethod
    public void shareText(PluginCall call) {
        String title = call.getString("title", "NODAL");
        String text = call.getString("text", "");
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("text/plain");
        send.putExtra(Intent.EXTRA_SUBJECT, title);
        send.putExtra(Intent.EXTRA_TEXT, text);
        getActivity().startActivity(Intent.createChooser(send, title));
        call.resolve();
    }

    // The WebView's own clipboard API is not dependable on Android, so Copy comes here.
    @PluginMethod
    public void copyText(PluginCall call) {
        String text = call.getString("text", "");
        ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard == null) {
            call.reject("No clipboard on this device.");
            return;
        }
        clipboard.setPrimaryClip(ClipData.newPlainText("NODAL", text));
        call.resolve();
    }

    @PluginMethod
    public void appInfo(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            PackageManager pm = getContext().getPackageManager();
            PackageInfo info = pm.getPackageInfo(getContext().getPackageName(), 0);
            ret.put("version", info.versionName);
            ret.put("build", String.valueOf(Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode));
        } catch (PackageManager.NameNotFoundException e) {
            ret.put("version", "?");
            ret.put("build", "?");
        }
        ret.put("sdk", Build.VERSION.SDK_INT);
        ret.put("device", Build.MANUFACTURER + " " + Build.MODEL);
        PackageInfo wv = WebView.getCurrentWebViewPackage();
        ret.put("webview", wv == null ? "unknown" : wv.versionName);
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        for (String id : requests.keySet()) cancelled.put(id, true);
        for (HttpURLConnection c : requests.values()) io.execute(c::disconnect);
        io.shutdown();
        super.handleOnDestroy();
    }
}
