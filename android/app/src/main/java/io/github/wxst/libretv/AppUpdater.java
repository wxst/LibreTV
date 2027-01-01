package io.github.wxst.libretv;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

/**
 * Android 应用内自更新核心：
 * 同源清单拉取、带 Cookie 同源下载、流式 SHA-256 与字节大小校验、
 * 以及包名 / versionCode / 签名证书 SHA-256 双重校验。
 */
final class AppUpdater {
    static final int SCHEMA_VERSION = 1;
    static final String MANIFEST_RELATIVE_PATH = "download/android-update.json";
    static final int MAX_MANIFEST_BYTES = 64 * 1024;
    static final long MAX_APK_BYTES = 50L * 1024L * 1024L;
    static final int MAX_REDIRECTS = 5;
    static final int CONNECT_TIMEOUT_MS = 15_000;
    static final int READ_TIMEOUT_MS = 30_000;
    private static final long PROGRESS_THROTTLE_MS = 150L;
    private static final Pattern SHA256_HEX = Pattern.compile("^[0-9a-fA-F]{64}$");

    private AppUpdater() {
    }

    static final class UpdateInfo {
        final String flavor;
        final String applicationId;
        final long versionCode;
        final String versionName;
        final String path;
        final String apkUrl;
        final long size;
        final String sha256;
        final String notes;
        final String updatedAt;

        UpdateInfo(String flavor, String applicationId, long versionCode, String versionName,
                   String path, String apkUrl, long size, String sha256, String notes, String updatedAt) {
            this.flavor = flavor;
            this.applicationId = applicationId;
            this.versionCode = versionCode;
            this.versionName = versionName;
            this.path = path;
            this.apkUrl = apkUrl;
            this.size = size;
            this.sha256 = sha256;
            this.notes = notes;
            this.updatedAt = updatedAt;
        }
    }

    static final class UpdateCancelledException extends IOException {
        UpdateCancelledException() {
            super("更新已取消");
        }
    }

    static final class HttpStatusException extends IOException {
        final int statusCode;

        HttpStatusException(int statusCode, String message) {
            super(message);
            this.statusCode = statusCode;
        }
    }

    interface ProgressListener {
        void onProgress(long bytesRead, long totalBytes, int percent);

        void onVerifying();
    }

    private static boolean hasControlChars(String value) {
        if (value == null) return true;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch <= 0x1f || ch == 0x7f || Character.isISOControl(ch)) return true;
        }
        return false;
    }

    static String resolveManifestUrl(String siteUrl) {
        if (siteUrl == null || siteUrl.trim().isEmpty()) return null;
        try {
            URI base = new URI(siteUrl.trim());
            String scheme = base.getScheme();
            if (!MainActivity.isHttpScheme(scheme) || base.getHost() == null) return null;
            URI resolved = base.resolve(MANIFEST_RELATIVE_PATH).normalize();
            String result = resolved.toString();
            return MainActivity.isSameSite(siteUrl, result) ? result : null;
        } catch (URISyntaxException | IllegalArgumentException e) {
            return null;
        }
    }

    static String resolveApkUrl(String siteUrl, String apkPath) {
        if (siteUrl == null || apkPath == null) return null;
        String trimmedSite = siteUrl.trim();
        String trimmedPath = apkPath.trim();
        if (trimmedSite.isEmpty() || trimmedPath.isEmpty()) return null;
        if (hasControlChars(trimmedSite) || hasControlChars(trimmedPath)) return null;
        if (trimmedPath.contains("\\") || trimmedPath.contains("..")
                || trimmedPath.contains("?") || trimmedPath.contains("#")) {
            return null;
        }
        String lowerPath = trimmedPath.toLowerCase(Locale.ROOT);
        if (lowerPath.contains("%2e") || lowerPath.contains("%2f") || lowerPath.contains("%5c")) {
            return null;
        }
        // 只允许站内绝对路径或无协议相对路径，拒绝直接传入任意外部 URL
        if (trimmedPath.startsWith("//") || trimmedPath.matches("(?i)^[a-z][a-z0-9+.-]*:.*")) {
            return null;
        }
        String relative = trimmedPath.startsWith("/") ? trimmedPath : "/" + trimmedPath;
        try {
            URI base = new URI(trimmedSite);
            if (!MainActivity.isHttpScheme(base.getScheme()) || base.getHost() == null) return null;
            URI resolved = base.resolve(relative).normalize();
            String resolvedPath = resolved.getRawPath();
            if (resolvedPath == null || resolvedPath.contains("..")) return null;
            String lowerResolvedPath = resolvedPath.toLowerCase(Locale.ROOT);
            if (!lowerResolvedPath.startsWith("/download/") || !lowerResolvedPath.endsWith(".apk")) {
                return null;
            }
            String fullUrl = resolved.toString();
            if (!MainActivity.isSameSite(trimmedSite, fullUrl)) return null;
            return fullUrl;
        } catch (URISyntaxException | IllegalArgumentException e) {
            return null;
        }
    }

    static boolean isAllowedRedirect(String siteUrl, String fromUrl, String toUrl) {
        if (siteUrl == null || fromUrl == null || toUrl == null) return false;
        if (hasControlChars(toUrl)) return false;
        if (!MainActivity.isSameSite(siteUrl, toUrl)) return false;
        try {
            URI fromUri = new URI(fromUrl);
            URI toUri = new URI(toUrl);
            String fromScheme = fromUri.getScheme() == null ? "" : fromUri.getScheme().toLowerCase(Locale.ROOT);
            String toScheme = toUri.getScheme() == null ? "" : toUri.getScheme().toLowerCase(Locale.ROOT);
            if (!MainActivity.isHttpScheme(toScheme)) return false;
            // 严禁 HTTPS 降级为 HTTP
            return !("https".equals(fromScheme) && "http".equals(toScheme));
        } catch (URISyntaxException e) {
            return false;
        }
    }

    static boolean isNewerVersionCode(long remoteVersionCode, long currentVersionCode) {
        return remoteVersionCode > 0 && currentVersionCode >= 0 && remoteVersionCode > currentVersionCode;
    }

    static String bytesToHex(byte[] bytes) {
        if (bytes == null) return "";
        char[] hexDigits = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = hexDigits[v >>> 4];
            out[i * 2 + 1] = hexDigits[v & 0x0F];
        }
        return new String(out);
    }

    static String sha256Hex(byte[] bytes) throws NoSuchAlgorithmException {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        return bytesToHex(digest.digest(bytes));
    }

    static boolean sameSignerSets(Set<String> installed, Set<String> archive) {
        if (installed == null || archive == null || installed.isEmpty() || archive.isEmpty()) {
            return false;
        }
        return installed.equals(archive);
    }

    static UpdateInfo parseUpdateManifest(String json, String flavor, String expectedPackageName, String siteUrl)
            throws IOException {
        if (json == null || json.trim().isEmpty()) {
            throw new IOException("更新清单为空");
        }
        if (json.getBytes(StandardCharsets.UTF_8).length > MAX_MANIFEST_BYTES) {
            throw new IOException("更新清单过大");
        }
        if (!"phone".equals(flavor) && !"tv".equals(flavor)) {
            throw new IOException("未知的客户端类型");
        }
        if (expectedPackageName == null || expectedPackageName.trim().isEmpty()) {
            throw new IOException("当前包名不可用");
        }
        Map<String, Object> root = parseJsonObject(json);
        int schema = (int) optLong(root, "schema", -1L);
        if (schema != SCHEMA_VERSION) {
            throw new IOException("不支持的更新清单版本");
        }
        Map<String, Object> entry = optObject(root, flavor);
        if (entry == null) {
            throw new IOException("更新清单缺少 " + flavor + " 信息");
        }
        String appId = optString(entry, "applicationId").trim();
        if (!expectedPackageName.equals(appId)) {
            throw new IOException("更新包包名不匹配");
        }
        long versionCode = optLong(entry, "versionCode", -1L);
        if (versionCode <= 0) {
            throw new IOException("更新版本号无效");
        }
        String versionName = optString(entry, "versionName").trim();
        if (versionName.isEmpty() || versionName.length() > 64 || hasControlChars(versionName)) {
            throw new IOException("更新版本名无效");
        }
        String path = optString(entry, "path").trim();
        String apkUrl = resolveApkUrl(siteUrl, path);
        if (apkUrl == null) {
            throw new IOException("更新包地址不安全或无效");
        }
        long size = optLong(entry, "size", -1L);
        if (size <= 0 || size > MAX_APK_BYTES) {
            throw new IOException("更新包大小异常");
        }
        String sha256 = optString(entry, "sha256").trim().toLowerCase(Locale.ROOT);
        if (!SHA256_HEX.matcher(sha256).matches()) {
            throw new IOException("更新包校验值无效");
        }
        String notes = optString(root, "notes").trim();
        if (notes.length() > 500) notes = notes.substring(0, 500);
        String updatedAt = optString(root, "updatedAt").trim();
        return new UpdateInfo(flavor, appId, versionCode, versionName, path, apkUrl, size, sha256, notes, updatedAt);
    }

    private static String optString(Map<String, Object> map, String key) {
        Object val = map.get(key);
        return val instanceof String ? (String) val : "";
    }

    private static long optLong(Map<String, Object> map, String key, long fallback) {
        Object val = map.get(key);
        if (val instanceof Long) return (Long) val;
        if (val instanceof Integer) return ((Integer) val).longValue();
        return fallback;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> optObject(Map<String, Object> map, String key) {
        Object val = map.get(key);
        return val instanceof Map ? (Map<String, Object>) val : null;
    }

    // 轻量 RFC 8259 JSON 解析器（不依赖 Android org.json stub，纯 JVM 单元测试可直接运行）
    private static Map<String, Object> parseJsonObject(String input) throws IOException {
        MiniJsonReader reader = new MiniJsonReader(input);
        Object value = reader.readValue(0);
        reader.skipWhitespace();
        if (reader.pos != reader.src.length() || !(value instanceof Map)) {
            throw new IOException("更新清单格式错误");
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> map = (Map<String, Object>) value;
        return map;
    }

    private static final class MiniJsonReader {
        private static final int MAX_DEPTH = 16;
        final String src;
        int pos;

        MiniJsonReader(String src) {
            this.src = src;
        }

        void skipWhitespace() {
            while (pos < src.length()) {
                char ch = src.charAt(pos);
                if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') pos++;
                else break;
            }
        }

        Object readValue(int depth) throws IOException {
            if (depth > MAX_DEPTH) throw new IOException("更新清单嵌套过深");
            skipWhitespace();
            if (pos >= src.length()) throw new IOException("更新清单格式错误");
            char ch = src.charAt(pos);
            if (ch == '{') return readObject(depth + 1);
            if (ch == '[') return readArray(depth + 1);
            if (ch == '"') return readString();
            if (ch == 't' && src.startsWith("true", pos)) { pos += 4; return Boolean.TRUE; }
            if (ch == 'f' && src.startsWith("false", pos)) { pos += 5; return Boolean.FALSE; }
            if (ch == 'n' && src.startsWith("null", pos)) { pos += 4; return null; }
            if (ch == '-' || (ch >= '0' && ch <= '9')) return readNumber();
            throw new IOException("更新清单格式错误");
        }

        private Map<String, Object> readObject(int depth) throws IOException {
            pos++; // '{'
            Map<String, Object> map = new HashMap<>();
            skipWhitespace();
            if (pos < src.length() && src.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWhitespace();
                if (pos >= src.length() || src.charAt(pos) != '"') throw new IOException("更新清单格式错误");
                String key = readString();
                skipWhitespace();
                if (pos >= src.length() || src.charAt(pos) != ':') throw new IOException("更新清单格式错误");
                pos++;
                map.put(key, readValue(depth));
                skipWhitespace();
                if (pos >= src.length()) throw new IOException("更新清单格式错误");
                char sep = src.charAt(pos++);
                if (sep == '}') return map;
                if (sep != ',') throw new IOException("更新清单格式错误");
            }
        }

        private Object readArray(int depth) throws IOException {
            pos++; // '['
            skipWhitespace();
            if (pos < src.length() && src.charAt(pos) == ']') {
                pos++;
                return Collections.emptyList();
            }
            while (true) {
                readValue(depth);
                skipWhitespace();
                if (pos >= src.length()) throw new IOException("更新清单格式错误");
                char sep = src.charAt(pos++);
                if (sep == ']') return Collections.emptyList();
                if (sep != ',') throw new IOException("更新清单格式错误");
            }
        }

        private String readString() throws IOException {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < src.length()) {
                char ch = src.charAt(pos++);
                if (ch == '"') return sb.toString();
                if (ch == '\\') {
                    if (pos >= src.length()) throw new IOException("更新清单格式错误");
                    char esc = src.charAt(pos++);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > src.length()) throw new IOException("更新清单格式错误");
                            String hex = src.substring(pos, pos + 4);
                            pos += 4;
                            try {
                                sb.append((char) Integer.parseInt(hex, 16));
                            } catch (NumberFormatException e) {
                                throw new IOException("更新清单格式错误", e);
                            }
                            break;
                        default:
                            throw new IOException("更新清单格式错误");
                    }
                } else if (ch < 0x20) {
                    throw new IOException("更新清单格式错误");
                } else {
                    sb.append(ch);
                }
            }
            throw new IOException("更新清单格式错误");
        }

        private Object readNumber() throws IOException {
            int start = pos;
            if (src.charAt(pos) == '-') pos++;
            int digitsStart = pos;
            while (pos < src.length() && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') pos++;
            if (pos == digitsStart) throw new IOException("更新清单格式错误");
            boolean isFloat = false;
            if (pos < src.length() && src.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                int fracStart = pos;
                while (pos < src.length() && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') pos++;
                if (pos == fracStart) throw new IOException("更新清单格式错误");
            }
            if (pos < src.length() && (src.charAt(pos) == 'e' || src.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < src.length() && (src.charAt(pos) == '+' || src.charAt(pos) == '-')) pos++;
                int expStart = pos;
                while (pos < src.length() && src.charAt(pos) >= '0' && src.charAt(pos) <= '9') pos++;
                if (pos == expStart) throw new IOException("更新清单格式错误");
            }
            String token = src.substring(start, pos);
            try {
                if (isFloat) return Double.parseDouble(token);
                return Long.parseLong(token);
            } catch (NumberFormatException e) {
                throw new IOException("更新清单格式错误", e);
            }
        }
    }

    @SuppressWarnings("deprecation")
    static long getLongVersionCodeCompat(PackageInfo info) {
        if (info == null) return -1L;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return info.getLongVersionCode();
        }
        return info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static int signerFlags() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return PackageManager.GET_SIGNING_CERTIFICATES;
        }
        return PackageManager.GET_SIGNATURES;
    }

    @SuppressWarnings("deprecation")
    static Set<String> extractSignerSha256Set(PackageInfo info) {
        if (info == null) return Collections.emptySet();
        Signature[] signatures = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            SigningInfo signingInfo = info.signingInfo;
            if (signingInfo != null) {
                signatures = signingInfo.hasMultipleSigners()
                        ? signingInfo.getApkContentsSigners()
                        : signingInfo.getSigningCertificateHistory();
            }
        } else {
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length == 0) {
            return Collections.emptySet();
        }
        Set<String> result = new HashSet<>(signatures.length);
        try {
            for (Signature sig : signatures) {
                if (sig != null) {
                    result.add(sha256Hex(sig.toByteArray()));
                }
            }
        } catch (NoSuchAlgorithmException e) {
            return Collections.emptySet();
        }
        return result;
    }

    static boolean verifyFileMatchesSha256(File file, long expectedSize, String expectedSha256) {
        if (file == null || !file.isFile() || expectedSize <= 0 || expectedSha256 == null) return false;
        String normalizedExpected = expectedSha256.trim().toLowerCase(Locale.ROOT);
        if (!SHA256_HEX.matcher(normalizedExpected).matches()) return false;
        if (file.length() != expectedSize) return false;
        try (FileInputStream in = new FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[16 * 1024];
            long total = 0L;
            int read;
            while ((read = in.read(buf)) != -1) {
                total += read;
                if (total > expectedSize) return false;
                digest.update(buf, 0, read);
            }
            return total == expectedSize && normalizedExpected.equals(bytesToHex(digest.digest()));
        } catch (IOException | NoSuchAlgorithmException e) {
            return false;
        }
    }

    static void verifyArchiveMatchesInstalled(Context context, File apkFile, long currentVersionCode) throws IOException {
        PackageManager pm = context.getPackageManager();
        String expectedPackage = context.getPackageName();
        int flags = signerFlags();
        PackageInfo installedInfo;
        try {
            installedInfo = pm.getPackageInfo(expectedPackage, flags);
        } catch (PackageManager.NameNotFoundException e) {
            throw new IOException("无法读取当前应用签名", e);
        }
        PackageInfo archiveInfo = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), flags);
        if (archiveInfo == null) {
            throw new IOException("下载的安装包已损坏或无法解析");
        }
        if (!expectedPackage.equals(archiveInfo.packageName)) {
            throw new IOException("安装包应用标识与当前版本不一致");
        }
        long archiveVersionCode = getLongVersionCodeCompat(archiveInfo);
        if (!isNewerVersionCode(archiveVersionCode, currentVersionCode)) {
            throw new IOException("安装包版本不高于当前已安装版本");
        }
        Set<String> installedSigners = extractSignerSha256Set(installedInfo);
        Set<String> archiveSigners = extractSignerSha256Set(archiveInfo);
        if (!sameSignerSets(installedSigners, archiveSigners)) {
            throw new IOException("安装包签名校验失败，已拒绝安装");
        }
    }

    private static void checkCancelled(AtomicBoolean cancelled) throws UpdateCancelledException {
        if ((cancelled != null && cancelled.get()) || Thread.currentThread().isInterrupted()) {
            throw new UpdateCancelledException();
        }
    }

    private static HttpURLConnection openWithRedirects(
            String initialUrl,
            String siteUrl,
            String cookie,
            String userAgent,
            AtomicReference<HttpURLConnection> activeConn,
            AtomicBoolean cancelled
    ) throws IOException {
        String currentUrl = initialUrl;
        for (int hops = 0; hops <= MAX_REDIRECTS; hops++) {
            checkCancelled(cancelled);
            if (!MainActivity.isSameSite(siteUrl, currentUrl)) {
                throw new IOException("拒绝跨站更新请求");
            }
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Cache-Control", "no-cache");
            if (userAgent != null && !userAgent.isEmpty()) {
                conn.setRequestProperty("User-Agent", userAgent);
            }
            if (cookie != null && !cookie.isEmpty() && MainActivity.isSameSite(siteUrl, currentUrl)) {
                conn.setRequestProperty("Cookie", cookie);
            }
            if (activeConn != null) activeConn.set(conn);
            try {
                int code = conn.getResponseCode();
                if (code == HttpURLConnection.HTTP_MOVED_PERM
                        || code == HttpURLConnection.HTTP_MOVED_TEMP
                        || code == HttpURLConnection.HTTP_SEE_OTHER
                        || code == 307 || code == 308) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (activeConn != null) activeConn.compareAndSet(conn, null);
                    if (location == null || location.trim().isEmpty()) {
                        throw new IOException("重定向目标为空");
                    }
                    URI nextUri;
                    try {
                        nextUri = new URI(currentUrl).resolve(location.trim()).normalize();
                    } catch (URISyntaxException | IllegalArgumentException e) {
                        throw new IOException("重定向地址无效", e);
                    }
                    String nextUrl = nextUri.toString();
                    if (!isAllowedRedirect(siteUrl, currentUrl, nextUrl)) {
                        throw new IOException("拒绝不安全的更新重定向");
                    }
                    currentUrl = nextUrl;
                    continue;
                }
                if (code != HttpURLConnection.HTTP_OK) {
                    conn.disconnect();
                    if (activeConn != null) activeConn.compareAndSet(conn, null);
                    throw new HttpStatusException(code, "更新请求失败（HTTP " + code + "）");
                }
                return conn;
            } catch (IOException e) {
                conn.disconnect();
                if (activeConn != null) activeConn.compareAndSet(conn, null);
                throw e;
            }
        }
        throw new IOException("更新重定向次数过多");
    }

    static UpdateInfo fetchManifest(
            String siteUrl,
            String flavor,
            String expectedPackageName,
            String cookie,
            String userAgent,
            AtomicBoolean cancelled,
            AtomicReference<HttpURLConnection> activeConn
    ) throws IOException {
        String manifestUrl = resolveManifestUrl(siteUrl);
        if (manifestUrl == null) {
            throw new IOException("站点地址无效");
        }
        HttpURLConnection conn = openWithRedirects(manifestUrl, siteUrl, cookie, userAgent, activeConn, cancelled);
        try (InputStream in = conn.getInputStream()) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int total = 0;
            int read;
            while ((read = in.read(buf)) != -1) {
                checkCancelled(cancelled);
                total += read;
                if (total > MAX_MANIFEST_BYTES) {
                    throw new IOException("更新清单过大");
                }
                out.write(buf, 0, read);
            }
            String json = new String(out.toByteArray(), StandardCharsets.UTF_8);
            return parseUpdateManifest(json, flavor, expectedPackageName, siteUrl);
        } finally {
            conn.disconnect();
            if (activeConn != null) activeConn.compareAndSet(conn, null);
        }
    }

    private static void replaceFile(File src, File dest) throws IOException {
        if (dest.exists() && !dest.delete()) {
            throw new IOException("无法清理旧更新文件");
        }
        if (src.renameTo(dest)) return;
        try (FileInputStream in = new FileInputStream(src);
             FileOutputStream out = new FileOutputStream(dest, false)) {
            byte[] buf = new byte[16 * 1024];
            int read;
            while ((read = in.read(buf)) != -1) {
                out.write(buf, 0, read);
            }
            out.flush();
        }
        //noinspection ResultOfMethodCallIgnored
        src.delete();
    }

    static File downloadAndVerifyApk(
            Context appContext,
            UpdateInfo info,
            long currentVersionCode,
            String siteUrl,
            String cookie,
            String userAgent,
            AtomicBoolean cancelled,
            AtomicReference<HttpURLConnection> activeConn,
            ProgressListener listener
    ) throws IOException {
        if (info == null) throw new IOException("缺少更新信息");
        if (!isNewerVersionCode(info.versionCode, currentVersionCode)) {
            throw new IOException("当前已是最新版本");
        }
        File dir = ApkUpdateProvider.getUpdatesDir(appContext);
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) {
            throw new IOException("无法创建更新缓存目录");
        }
        File apkFile = ApkUpdateProvider.getUpdateFile(appContext);
        File partFile = ApkUpdateProvider.getUpdatePartFile(appContext);

        // 若本地已有通过校验的同版本包则直接复用，免去重复下载
        if (verifyFileMatchesSha256(apkFile, info.size, info.sha256)) {
            if (listener != null) listener.onVerifying();
            try {
                verifyArchiveMatchesInstalled(appContext, apkFile, currentVersionCode);
                return apkFile;
            } catch (IOException ignored) {
                //noinspection ResultOfMethodCallIgnored
                apkFile.delete();
            }
        }

        //noinspection ResultOfMethodCallIgnored
        if (partFile.exists()) partFile.delete();

        boolean promoted = false;
        HttpURLConnection conn = null;
        try {
            if (listener != null) listener.onProgress(0L, info.size, 0);
            conn = openWithRedirects(info.apkUrl, siteUrl, cookie, userAgent, activeConn, cancelled);
            long contentLength = conn.getContentLengthLong();
            if (contentLength > 0 && contentLength != info.size) {
                throw new IOException("服务器返回的更新包大小不匹配");
            }
            MessageDigest digest;
            try {
                digest = MessageDigest.getInstance("SHA-256");
            } catch (NoSuchAlgorithmException e) {
                throw new IOException("系统不支持 SHA-256 校验", e);
            }
            long bytesRead = 0L;
            long lastNotifyTime = 0L;
            int lastPercent = 0;
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(partFile, false)) {
                byte[] buf = new byte[16 * 1024];
                int read;
                while ((read = in.read(buf)) != -1) {
                    checkCancelled(cancelled);
                    bytesRead += read;
                    if (bytesRead > info.size || bytesRead > MAX_APK_BYTES) {
                        throw new IOException("更新包超出预期大小");
                    }
                    out.write(buf, 0, read);
                    digest.update(buf, 0, read);
                    if (listener != null) {
                        long now = System.currentTimeMillis();
                        int percent = (int) Math.min(100L, (bytesRead * 100L) / info.size);
                        if (percent >= 100 || percent - lastPercent >= 2 || now - lastNotifyTime >= PROGRESS_THROTTLE_MS) {
                            lastPercent = percent;
                            lastNotifyTime = now;
                            listener.onProgress(bytesRead, info.size, percent);
                        }
                    }
                }
                out.flush();
            }
            checkCancelled(cancelled);
            if (bytesRead != info.size) {
                throw new IOException("更新包下载不完整");
            }
            String actualSha = bytesToHex(digest.digest());
            if (!info.sha256.equals(actualSha)) {
                throw new IOException("更新包 SHA-256 校验失败");
            }
            if (listener != null) listener.onVerifying();
            verifyArchiveMatchesInstalled(appContext, partFile, currentVersionCode);
            replaceFile(partFile, apkFile);
            promoted = true;
            return apkFile;
        } finally {
            if (conn != null) {
                conn.disconnect();
                if (activeConn != null) activeConn.compareAndSet(conn, null);
            }
            if (!promoted && partFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
            }
        }
    }

    static void cleanupStaleCache(Context appContext, long currentVersionCode) {
        if (appContext == null) return;
        File partFile = ApkUpdateProvider.getUpdatePartFile(appContext);
        if (partFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
        }
        File apkFile = ApkUpdateProvider.getUpdateFile(appContext);
        if (!apkFile.isFile()) return;
        try {
            PackageInfo archiveInfo = appContext.getPackageManager()
                    .getPackageArchiveInfo(apkFile.getAbsolutePath(), signerFlags());
            if (archiveInfo == null
                    || !appContext.getPackageName().equals(archiveInfo.packageName)
                    || !isNewerVersionCode(getLongVersionCodeCompat(archiveInfo), currentVersionCode)) {
                //noinspection ResultOfMethodCallIgnored
                apkFile.delete();
            }
        } catch (Exception ignored) {
            //noinspection ResultOfMethodCallIgnored
            apkFile.delete();
        }
    }
}
