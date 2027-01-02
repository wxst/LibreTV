package io.github.wxst.libretv;

import android.content.pm.PackageManager;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.BufferedReader;
import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class AppUpdaterTest {
    private static final String VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    private static String sampleManifest(String phoneAppId, String phonePath, long phoneSize, String phoneSha) {
        return "{"
                + "\"schema\":1,"
                + "\"updatedAt\":\"2027-01-01\","
                + "\"notes\":\"自动更新测试\","
                + "\"phone\":{"
                + "\"applicationId\":\"" + phoneAppId + "\","
                + "\"versionCode\":10,"
                + "\"versionName\":\"1.2.5\","
                + "\"path\":\"" + phonePath + "\","
                + "\"size\":" + phoneSize + ","
                + "\"sha256\":\"" + phoneSha + "\""
                + "},"
                + "\"tv\":{"
                + "\"applicationId\":\"io.github.wxst.libretv.tv\","
                + "\"versionCode\":10,"
                + "\"versionName\":\"1.2.5-tv\","
                + "\"path\":\"/download/LibreTV-TV.apk\","
                + "\"size\":120000,"
                + "\"sha256\":\"" + VALID_SHA + "\""
                + "}"
                + "}";
    }

    @Test
    public void resolveManifestUrl_handlesRootAndSubpath() {
        assertEquals(
                "https://tv.example.com/download/android-update.json",
                AppUpdater.resolveManifestUrl("https://tv.example.com/")
        );
        assertEquals(
                "https://tv.example.com/app/download/android-update.json",
                AppUpdater.resolveManifestUrl("https://tv.example.com/app/")
        );
        assertNull(AppUpdater.resolveManifestUrl("javascript:alert(1)"));
        assertNull(AppUpdater.resolveManifestUrl(""));
    }

    @Test
    public void resolveApkUrl_enforcesSameSiteAndDownloadApkPath() {
        assertEquals(
                "https://tv.example.com/download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.apk")
        );
        assertEquals(
                "https://tv.example.com/download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/", "download/LibreTV.apk")
        );
        // 子路径站点同时兼容相对目录、显式子路径，以及清单中默认的 /download/<file>.apk（优先挂载到子路径下）
        assertEquals(
                "https://tv.example.com/app/download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/app/", "download/LibreTV.apk")
        );
        assertEquals(
                "https://tv.example.com/app/download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/app/", "/app/download/LibreTV.apk")
        );
        assertEquals(
                "https://tv.example.com/sub/download/LibreTV-TV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/sub/", "/download/LibreTV-TV.apk")
        );
        assertEquals(
                "https://tv.example.com/a/b/download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/a/b/", "/download/LibreTV.apk")
        );
        assertEquals(
                "https://tv.example.com/sub/download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/sub/about.html", "/download/LibreTV.apk")
        );
        assertEquals(
                "https://tv.example.com/sub/Download/LibreTV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/sub/", "/Download/LibreTV.apk")
        );
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/sub/", "/download/nested/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/app/", "/other/download/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/app/", "download/nested/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "https://evil.example.com/download/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "//evil.example.com/download/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/../secret.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/app/", "../download/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/%2e%2e/secret.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.zip"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/other/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.apk?x=1"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.apk#frag"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.apk\r\nX: 1"));
    }

    @Test
    public void isAllowedRedirect_blocksCrossOriginAndHttpsDowngrade() {
        assertTrue(AppUpdater.isAllowedRedirect(
                "https://tv.example.com/",
                "https://tv.example.com/download/android-update.json",
                "https://tv.example.com/download/LibreTV.apk"
        ));
        assertFalse(AppUpdater.isAllowedRedirect(
                "https://tv.example.com/",
                "https://tv.example.com/download/LibreTV.apk",
                "https://other.example.com/download/LibreTV.apk"
        ));
        assertFalse(AppUpdater.isAllowedRedirect(
                "https://tv.example.com/",
                "https://tv.example.com/download/LibreTV.apk",
                "http://tv.example.com/download/LibreTV.apk"
        ));
    }

    @Test
    public void parseUpdateManifest_validatesPhoneAndTvEntries() throws IOException {
        String json = sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA);
        AppUpdater.UpdateInfo phone = AppUpdater.parseUpdateManifest(json, "phone", "io.github.wxst.libretv", "https://tv.example.com/");
        assertNotNull(phone);
        assertEquals("phone", phone.flavor);
        assertEquals(10L, phone.versionCode);
        assertEquals("1.2.5", phone.versionName);
        assertEquals("https://tv.example.com/download/LibreTV.apk", phone.apkUrl);
        assertEquals(105000L, phone.size);
        assertEquals(VALID_SHA, phone.sha256);

        AppUpdater.UpdateInfo tv = AppUpdater.parseUpdateManifest(json, "tv", "io.github.wxst.libretv.tv", "https://tv.example.com/");
        assertEquals("tv", tv.flavor);
        assertEquals("1.2.5-tv", tv.versionName);
    }

    @Test
    public void parseUpdateManifest_rejectsInvalidFields() {
        String[] badCases = new String[]{
                sampleManifest("io.github.wxst.evil", "/download/LibreTV.apk", 105000L, VALID_SHA),
                sampleManifest("io.github.wxst.libretv", "https://evil.example.com/a.apk", 105000L, VALID_SHA),
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 0L, VALID_SHA),
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", AppUpdater.MAX_APK_BYTES + 1L, VALID_SHA),
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, "not-a-sha256"),
                "{\"schema\":2,\"phone\":{}}"
        };
        for (String bad : badCases) {
            try {
                AppUpdater.parseUpdateManifest(bad, "phone", "io.github.wxst.libretv", "https://tv.example.com/");
                fail("Expected IOException for manifest: " + bad);
            } catch (IOException expected) {
                // expected
            }
        }
    }

    @Test
    public void versionAndSignerHelpers_workAsExpected() throws NoSuchAlgorithmException {
        assertTrue(AppUpdater.isNewerVersionCode(10L, 9L));
        assertFalse(AppUpdater.isNewerVersionCode(9L, 9L));
        assertFalse(AppUpdater.isNewerVersionCode(8L, 9L));
        assertFalse(AppUpdater.isNewerVersionCode(0L, 0L));

        Set<String> s1 = new HashSet<>(Arrays.asList("aaa", "bbb"));
        Set<String> s2 = new HashSet<>(Arrays.asList("bbb", "aaa"));
        Set<String> s3 = Collections.singleton("aaa");
        assertTrue(AppUpdater.sameSignerSets(s1, s2));
        assertFalse(AppUpdater.sameSignerSets(s1, s3));
        assertFalse(AppUpdater.sameSignerSets(Collections.emptySet(), s3));

        assertEquals(
                "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
                AppUpdater.sha256Hex("hello".getBytes(StandardCharsets.UTF_8))
        );
    }

    @Test
    public void isCompatibleSignerChange_handlesSingleMultiAndV3Rotation() {
        Set<String> oldKey = Collections.singleton("old-cert");
        Set<String> newKey = Collections.singleton("new-cert");
        Set<String> thirdKey = Collections.singleton("third-cert");
        Set<String> evilKey = Collections.singleton("evil-cert");
        Set<String> multiAB = new HashSet<>(Arrays.asList("cert-a", "cert-b"));
        Set<String> multiAC = new HashSet<>(Arrays.asList("cert-a", "cert-c"));

        // 同证书单签与多签
        assertTrue(AppUpdater.isCompatibleSignerChange(oldKey, oldKey, oldKey, false));
        assertTrue(AppUpdater.isCompatibleSignerChange(multiAB, new HashSet<>(Arrays.asList("cert-b", "cert-a")), Collections.emptySet(), true));

        // 单签 APK v3 证书轮换（单跳与多跳）
        Set<String> historyOldNew = new HashSet<>(Arrays.asList("old-cert", "new-cert"));
        Set<String> historyThree = new HashSet<>(Arrays.asList("old-cert", "new-cert", "third-cert"));
        assertTrue(AppUpdater.isCompatibleSignerChange(oldKey, newKey, historyOldNew, false));
        assertTrue(AppUpdater.isCompatibleSignerChange(oldKey, thirdKey, historyThree, false));

        // 严防非同证书或逆向伪造替换
        assertFalse(AppUpdater.isCompatibleSignerChange(oldKey, evilKey, evilKey, false));
        assertFalse(AppUpdater.isCompatibleSignerChange(newKey, oldKey, oldKey, false));
        assertFalse(AppUpdater.isCompatibleSignerChange(oldKey, newKey, Collections.emptySet(), false));
        assertFalse(AppUpdater.isCompatibleSignerChange(oldKey, newKey, null, false));

        // 多签变更禁止借助 history 绕过，也不允许从多签降级为单签
        assertFalse(AppUpdater.isCompatibleSignerChange(multiAB, multiAC, new HashSet<>(Arrays.asList("cert-a", "cert-b", "cert-c")), true));
        assertFalse(AppUpdater.isCompatibleSignerChange(multiAB, Collections.singleton("cert-a"), multiAB, false));

        // 空集合拒绝
        assertFalse(AppUpdater.isCompatibleSignerChange(Collections.emptySet(), oldKey, oldKey, false));
        assertFalse(AppUpdater.isCompatibleSignerChange(oldKey, Collections.emptySet(), oldKey, false));
        assertFalse(AppUpdater.isCompatibleSignerChange(null, oldKey, oldKey, false));
    }

    @SuppressWarnings("deprecation")
    @Test
    public void loadWithSignatureFallback_retriesSingleGetSignaturesOnApi28EmptySigningInfo() {
        // API 28+ 主调用成功 -> 只传 GET_SIGNING_CERTIFICATES 一次，不合并两 flag
        List<Integer> primaryOkFlags = new ArrayList<>();
        String primaryOk = AppUpdater.loadWithSignatureFallback(
                true,
                flags -> {
                    primaryOkFlags.add(flags);
                    return "signed-v3";
                },
                s -> true
        );
        assertEquals("signed-v3", primaryOk);
        assertEquals(Collections.singletonList(PackageManager.GET_SIGNING_CERTIFICATES), primaryOkFlags);

        // API 28/29 AOSP #159537841：首次返回对象但 signingInfo 为空 -> 单次重试 GET_SIGNATURES
        List<Integer> fallbackFlags = new ArrayList<>();
        String fallbackResult = AppUpdater.loadWithSignatureFallback(
                true,
                flags -> {
                    fallbackFlags.add(flags);
                    return flags == PackageManager.GET_SIGNING_CERTIFICATES ? "no-signing-info" : "legacy-signatures";
                },
                s -> !"no-signing-info".equals(s)
        );
        assertEquals("legacy-signatures", fallbackResult);
        assertEquals(
                Arrays.asList(PackageManager.GET_SIGNING_CERTIFICATES, PackageManager.GET_SIGNATURES),
                fallbackFlags
        );

        // API 28+ 首次返回 null -> 单次重试 GET_SIGNATURES
        List<Integer> nullPrimaryFlags = new ArrayList<>();
        String nullPrimary = AppUpdater.loadWithSignatureFallback(
                true,
                flags -> {
                    nullPrimaryFlags.add(flags);
                    return flags == PackageManager.GET_SIGNATURES ? "recovered" : null;
                },
                s -> true
        );
        assertEquals("recovered", nullPrimary);
        assertEquals(
                Arrays.asList(PackageManager.GET_SIGNING_CERTIFICATES, PackageManager.GET_SIGNATURES),
                nullPrimaryFlags
        );

        // API < 28 -> 直接仅传 GET_SIGNATURES
        List<Integer> prePFlags = new ArrayList<>();
        String preP = AppUpdater.loadWithSignatureFallback(
                false,
                flags -> {
                    prePFlags.add(flags);
                    return "pre-p";
                },
                s -> true
        );
        assertEquals("pre-p", preP);
        assertEquals(Collections.singletonList(PackageManager.GET_SIGNATURES), prePFlags);
    }

    @Test
    public void parseUpdateManifest_hardensSchemaOverflowUnicodeEscapesBigIntAndSurrogateNotes() throws IOException {
        // schema = 2^32 + 1 不能被 32 位窄化截断成 1
        String truncatedSchema = sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA)
                .replace("\"schema\":1", "\"schema\":4294967297");
        try {
            AppUpdater.parseUpdateManifest(truncatedSchema, "phone", "io.github.wxst.libretv", "https://tv.example.com/");
            fail("Expected IOException for 64-bit schema overflow");
        } catch (IOException expected) {
            // expected
        }

        // Unicode 转义严禁带符号或非十六进制字符
        String[] malformedUnicode = new String[]{
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA)
                        .replace("自动更新测试", "\\u+041"),
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA)
                        .replace("自动更新测试", "\\u-001"),
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA)
                        .replace("自动更新测试", "\\u004g"),
                sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA)
                        .replace("\"schema\":1", "\"schema\":01")
        };
        for (String bad : malformedUnicode) {
            try {
                AppUpdater.parseUpdateManifest(bad, "phone", "io.github.wxst.libretv", "https://tv.example.com/");
                fail("Expected IOException for malformed JSON: " + bad);
            } catch (IOException expected) {
                // expected
            }
        }

        // 合法四位十六进制 Unicode 转义、UTF-8 BOM 与超 Long 范围未知扩展整数字段应平滑解析
        String validWithExtras = "\uFEFF" + sampleManifest("io.github.wxst.libretv", "download/LibreTV.apk", 105000L, VALID_SHA)
                .replace("\"schema\":1,", "\"schema\":1,\"extraHugeInt\":999999999999999999999999999999,")
                .replace("自动更新测试", "\\u4e2d\\u6587\\u0041");
        AppUpdater.UpdateInfo parsed = AppUpdater.parseUpdateManifest(
                validWithExtras, "phone", "io.github.wxst.libretv", "https://tv.example.com/app/");
        assertEquals("中文A", parsed.notes);
        assertEquals("https://tv.example.com/app/download/LibreTV.apk", parsed.apkUrl);

        // 超 Long 范围出现在必需整数字段（versionCode）时仍被拒绝
        String hugeVersionCode = sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", 105000L, VALID_SHA)
                .replace("\"versionCode\":10", "\"versionCode\":999999999999999999999999999999");
        try {
            AppUpdater.parseUpdateManifest(hugeVersionCode, "phone", "io.github.wxst.libretv", "https://tv.example.com/");
            fail("Expected IOException for huge versionCode");
        } catch (IOException expected) {
            // expected
        }

        // notes 截断避开 UTF-16 代理对（499 个 'a' + 1 个 2-char emoji = 501 chars -> 截成 499，不残缺高代理）
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 499; i++) sb.append('a');
        sb.append("\uD83D\uDE80"); // 🚀
        String truncated = AppUpdater.truncateNotes(sb.toString(), 500);
        assertEquals(499, truncated.length());
        assertFalse(Character.isHighSurrogate(truncated.charAt(truncated.length() - 1)));

        // 498 个 'a' + 🚀 + 'z' -> 完整保留 🚀（长度 500）
        StringBuilder sbExact = new StringBuilder();
        for (int i = 0; i < 498; i++) sbExact.append('a');
        sbExact.append("\uD83D\uDE80").append('z');
        String exact = AppUpdater.truncateNotes(sbExact.toString(), 500);
        assertEquals(500, exact.length());
        assertTrue(exact.endsWith("\uD83D\uDE80"));
    }

    @Test
    public void replaceFile_atomicallyOverwritesExistingDestination() throws IOException {
        File dir = temp.newFolder("replace");
        File dest = new File(dir, ApkUpdateProvider.UPDATE_FILE_NAME);
        File src = new File(dir, ApkUpdateProvider.UPDATE_PART_FILE_NAME);
        Files.write(dest.toPath(), "old-apk".getBytes(StandardCharsets.UTF_8));
        Files.write(src.toPath(), "new-apk-payload".getBytes(StandardCharsets.UTF_8));

        AppUpdater.replaceFile(src, dest);
        assertFalse(src.exists());
        assertTrue(dest.isFile());
        assertEquals("new-apk-payload", new String(Files.readAllBytes(dest.toPath()), StandardCharsets.UTF_8));
    }

    private static final class MiniHttpRequest {
        final String path;
        final Map<String, String> headers;

        MiniHttpRequest(String path, Map<String, String> headers) {
            this.path = path;
            this.headers = headers;
        }

        String header(String name) {
            return headers.get(name.toLowerCase(Locale.ROOT));
        }
    }

    private interface MiniHttpHandler {
        void handle(MiniHttpRequest req, OutputStream out) throws Exception;
    }

    private static final class MiniHttpServer implements Closeable {
        private final ServerSocket serverSocket;
        private final ExecutorService workers;
        private final Thread acceptThread;
        private final Map<String, MiniHttpHandler> routes = new HashMap<>();

        MiniHttpServer() throws IOException {
            this.serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            this.workers = Executors.newCachedThreadPool(r -> {
                Thread t = new Thread(r, "mini-http-worker");
                t.setDaemon(true);
                return t;
            });
            this.acceptThread = new Thread(this::acceptLoop, "mini-http-accept");
            this.acceptThread.setDaemon(true);
        }

        int port() {
            return serverSocket.getLocalPort();
        }

        void route(String path, MiniHttpHandler handler) {
            routes.put(path, handler);
        }

        void start() {
            acceptThread.start();
        }

        private void acceptLoop() {
            while (!serverSocket.isClosed()) {
                try {
                    Socket socket = serverSocket.accept();
                    workers.submit(() -> handleSocket(socket));
                } catch (IOException ignored) {
                    break;
                }
            }
        }

        private void handleSocket(Socket socket) {
            try (Socket s = socket) {
                s.setSoTimeout(5000);
                BufferedReader reader = new BufferedReader(
                        new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII));
                String requestLine = reader.readLine();
                if (requestLine == null || requestLine.isEmpty()) return;
                String[] parts = requestLine.split(" ");
                String path = parts.length >= 2 ? parts[1] : "/";
                Map<String, String> headers = new HashMap<>();
                String line;
                while ((line = reader.readLine()) != null && !line.isEmpty()) {
                    int colon = line.indexOf(':');
                    if (colon > 0) {
                        headers.put(
                                line.substring(0, colon).trim().toLowerCase(Locale.ROOT),
                                line.substring(colon + 1).trim()
                        );
                    }
                }
                MiniHttpHandler handler = routes.get(path);
                OutputStream out = s.getOutputStream();
                if (handler == null) {
                    writeStatus(out, 404, "Not Found", Collections.emptyMap(), new byte[0]);
                } else {
                    handler.handle(new MiniHttpRequest(path, headers), out);
                }
                out.flush();
            } catch (Exception ignored) {
            }
        }

        static void writeStatus(OutputStream out, int code, String reason, Map<String, String> headers, byte[] body)
                throws IOException {
            StringBuilder sb = new StringBuilder();
            sb.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
            sb.append("Connection: close\r\n");
            if (body != null) {
                sb.append("Content-Length: ").append(body.length).append("\r\n");
            }
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                sb.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
            }
            sb.append("\r\n");
            out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
            if (body != null && body.length > 0) {
                out.write(body);
            }
            out.flush();
        }

        @Override
        public void close() throws IOException {
            serverSocket.close();
            workers.shutdownNow();
        }
    }

    @Test
    public void localHttp_fetchManifestAndDownloadApk_supportsRedirectIdentitySubpathAndCacheReuse() throws Exception {
        byte[] apkPayload = new byte[32 * 1024];
        for (int i = 0; i < apkPayload.length; i++) {
            apkPayload[i] = (byte) ((i * 31) & 0xFF);
        }
        String apkSha = AppUpdater.sha256Hex(apkPayload);
        AtomicReference<String> receivedApkAcceptEncoding = new AtomicReference<>();
        AtomicReference<String> receivedApkCookie = new AtomicReference<>();
        AtomicInteger apkHits = new AtomicInteger();

        try (MiniHttpServer server = new MiniHttpServer()) {
            int port = server.port();
            String siteUrl = "http://127.0.0.1:" + port + "/app/";
            String manifestJson = "{"
                    + "\"schema\":1,"
                    + "\"updatedAt\":\"2027-01-02\","
                    + "\"notes\":\"HTTP单测\","
                    + "\"phone\":{"
                    + "\"applicationId\":\"io.github.wxst.libretv\","
                    + "\"versionCode\":11,"
                    + "\"versionName\":\"1.2.6\","
                    + "\"path\":\"download/LibreTV.apk\","
                    + "\"size\":" + apkPayload.length + ","
                    + "\"sha256\":\"" + apkSha + "\""
                    + "}"
                    + "}";

            server.route("/app/download/android-update.json", (req, out) ->
                    MiniHttpServer.writeStatus(
                            out, 200, "OK",
                            Collections.singletonMap("Content-Type", "application/json"),
                            manifestJson.getBytes(StandardCharsets.UTF_8)
                    ));
            server.route("/app/download/LibreTV.apk", (req, out) ->
                    MiniHttpServer.writeStatus(
                            out, 302, "Found",
                            Collections.singletonMap("Location", "/app/download/LibreTV-v11.apk"),
                            new byte[0]
                    ));
            server.route("/app/download/LibreTV-v11.apk", (req, out) -> {
                apkHits.incrementAndGet();
                receivedApkAcceptEncoding.set(req.header("Accept-Encoding"));
                receivedApkCookie.set(req.header("Cookie"));
                MiniHttpServer.writeStatus(out, 200, "OK", Collections.emptyMap(), apkPayload);
            });
            server.start();

            AtomicBoolean cancelled = new AtomicBoolean(false);
            AtomicReference<HttpURLConnection> activeConn = new AtomicReference<>();
            AppUpdater.UpdateInfo info = AppUpdater.fetchManifest(
                    siteUrl, "phone", "io.github.wxst.libretv", "sid=abc", "TestUA", cancelled, activeConn);
            assertEquals(11L, info.versionCode);
            assertEquals(siteUrl + "download/LibreTV.apk", info.apkUrl);
            assertNull(activeConn.get());

            File dir = temp.newFolder("updates");
            File apkFile = new File(dir, ApkUpdateProvider.UPDATE_FILE_NAME);
            File partFile = new File(dir, ApkUpdateProvider.UPDATE_PART_FILE_NAME);
            AtomicBoolean verifyingCalled = new AtomicBoolean(false);
            AtomicInteger maxPercent = new AtomicInteger(-1);
            AtomicInteger verifierCalls = new AtomicInteger();

            File downloaded = AppUpdater.downloadAndVerifyApk(
                    dir, apkFile, partFile, info, 10L, siteUrl, "sid=abc", "TestUA",
                    cancelled, activeConn,
                    new AppUpdater.ProgressListener() {
                        @Override
                        public void onProgress(long bytesRead, long totalBytes, int percent) {
                            maxPercent.set(Math.max(maxPercent.get(), percent));
                        }

                        @Override
                        public void onVerifying() {
                            verifyingCalled.set(true);
                        }
                    },
                    (file, curVer) -> verifierCalls.incrementAndGet()
            );

            assertEquals(apkFile, downloaded);
            assertTrue(apkFile.isFile());
            assertFalse(partFile.exists());
            assertArrayEquals(apkPayload, Files.readAllBytes(apkFile.toPath()));
            assertEquals("identity", receivedApkAcceptEncoding.get());
            assertEquals("sid=abc", receivedApkCookie.get());
            assertEquals(1, apkHits.get());
            assertEquals(1, verifierCalls.get());
            assertTrue(verifyingCalled.get());
            assertEquals(100, maxPercent.get());
            assertNull(activeConn.get());

            // 再次调用应直接复用已校验缓存，不再发 HTTP 请求
            File reused = AppUpdater.downloadAndVerifyApk(
                    dir, apkFile, partFile, info, 10L, siteUrl, "sid=abc", "TestUA",
                    cancelled, activeConn, null,
                    (file, curVer) -> verifierCalls.incrementAndGet()
            );
            assertEquals(apkFile, reused);
            assertEquals(1, apkHits.get());
            assertEquals(2, verifierCalls.get());
        }
    }

    @Test
    public void localHttp_cancelDisconnect_throwsUpdateCancelledExceptionAndCleansPartFile() throws Exception {
        int totalSize = 64 * 1024;
        CountDownLatch firstChunkSent = new CountDownLatch(1);
        CountDownLatch releaseServer = new CountDownLatch(1);

        try (MiniHttpServer server = new MiniHttpServer()) {
            int port = server.port();
            String siteUrl = "http://127.0.0.1:" + port + "/";

            server.route("/download/slow.apk", (req, out) -> {
                String headers = "HTTP/1.1 200 OK\r\n"
                        + "Connection: close\r\n"
                        + "Content-Length: " + totalSize + "\r\n\r\n";
                out.write(headers.getBytes(StandardCharsets.US_ASCII));
                out.write(new byte[4096]);
                out.flush();
                firstChunkSent.countDown();
                releaseServer.await(5, TimeUnit.SECONDS);
            });
            server.start();

            ExecutorService worker = Executors.newSingleThreadExecutor();
            try {
                File dir = temp.newFolder("cancel-updates");
                File apkFile = new File(dir, ApkUpdateProvider.UPDATE_FILE_NAME);
                File partFile = new File(dir, ApkUpdateProvider.UPDATE_PART_FILE_NAME);
                AppUpdater.UpdateInfo info = new AppUpdater.UpdateInfo(
                        "phone", "io.github.wxst.libretv", 11L, "1.2.6",
                        "/download/slow.apk", siteUrl + "download/slow.apk",
                        totalSize, VALID_SHA, "", "2027-01-02"
                );
                AtomicBoolean cancelled = new AtomicBoolean(false);
                AtomicReference<HttpURLConnection> activeConn = new AtomicReference<>();

                Future<Throwable> future = worker.submit(() -> {
                    try {
                        AppUpdater.downloadAndVerifyApk(
                                dir, apkFile, partFile, info, 10L, siteUrl, "", "TestUA",
                                cancelled, activeConn, null, (f, v) -> {}
                        );
                        return null;
                    } catch (Throwable t) {
                        return t;
                    }
                });

                assertTrue("server should send first chunk", firstChunkSent.await(5, TimeUnit.SECONDS));
                // 模拟 cancelActiveUpdate()：先置取消令牌再 disconnect 活跃连接
                cancelled.set(true);
                HttpURLConnection conn = activeConn.getAndSet(null);
                if (conn != null) conn.disconnect();

                Throwable thrown = future.get(5, TimeUnit.SECONDS);
                assertNotNull("expected cancellation exception", thrown);
                assertTrue("expected UpdateCancelledException, got " + thrown,
                        thrown instanceof AppUpdater.UpdateCancelledException);
                assertFalse("part file must be cleaned up on cancel", partFile.exists());
                assertFalse("apk file must not be promoted on cancel", apkFile.exists());
            } finally {
                releaseServer.countDown();
                worker.shutdownNow();
            }
        }
    }

    @Test
    public void localHttp_cancelDisconnectDuringManifestFetch_throwsUpdateCancelledException() throws Exception {
        CountDownLatch headersReceived = new CountDownLatch(1);
        CountDownLatch releaseServer = new CountDownLatch(1);

        try (MiniHttpServer server = new MiniHttpServer()) {
            int port = server.port();
            String siteUrl = "http://127.0.0.1:" + port + "/";

            server.route("/download/android-update.json", (req, out) -> {
                headersReceived.countDown();
                releaseServer.await(5, TimeUnit.SECONDS);
            });
            server.start();

            ExecutorService worker = Executors.newSingleThreadExecutor();
            try {
                AtomicBoolean cancelled = new AtomicBoolean(false);
                AtomicReference<HttpURLConnection> activeConn = new AtomicReference<>();

                Future<Throwable> future = worker.submit(() -> {
                    try {
                        AppUpdater.fetchManifest(
                                siteUrl, "phone", "io.github.wxst.libretv", "", "TestUA", cancelled, activeConn);
                        return null;
                    } catch (Throwable t) {
                        return t;
                    }
                });

                assertTrue("server should receive manifest request", headersReceived.await(5, TimeUnit.SECONDS));
                cancelled.set(true);
                HttpURLConnection conn = activeConn.getAndSet(null);
                if (conn != null) conn.disconnect();

                Throwable thrown = future.get(5, TimeUnit.SECONDS);
                assertNotNull("expected cancellation exception", thrown);
                assertTrue("expected UpdateCancelledException, got " + thrown,
                        thrown instanceof AppUpdater.UpdateCancelledException);
            } finally {
                releaseServer.countDown();
                worker.shutdownNow();
            }
        }
    }

    @Test
    public void localHttp_blocksCrossOriginRedirectAndCleansPartFileOnVerifyFailure() throws Exception {
        byte[] payload = "bad-apk-bytes".getBytes(StandardCharsets.UTF_8);
        String sha = AppUpdater.sha256Hex(payload);

        try (MiniHttpServer server = new MiniHttpServer()) {
            int port = server.port();
            String siteUrl = "http://127.0.0.1:" + port + "/";

            server.route("/download/cross.apk", (req, out) ->
                    MiniHttpServer.writeStatus(
                            out, 302, "Found",
                            Collections.singletonMap("Location", "https://evil.example.com/download/cross.apk"),
                            new byte[0]
                    ));
            server.route("/download/fail-verify.apk", (req, out) ->
                    MiniHttpServer.writeStatus(out, 200, "OK", Collections.emptyMap(), payload));
            server.start();

            File dir = temp.newFolder("err-updates");
            File apkFile = new File(dir, ApkUpdateProvider.UPDATE_FILE_NAME);
            File partFile = new File(dir, ApkUpdateProvider.UPDATE_PART_FILE_NAME);

            AppUpdater.UpdateInfo crossInfo = new AppUpdater.UpdateInfo(
                    "phone", "io.github.wxst.libretv", 11L, "1.2.6",
                    "/download/cross.apk", siteUrl + "download/cross.apk",
                    payload.length, sha, "", "2027-01-02"
            );
            try {
                AppUpdater.downloadAndVerifyApk(
                        dir, apkFile, partFile, crossInfo, 10L, siteUrl, "", "",
                        new AtomicBoolean(false), new AtomicReference<>(), null, (f, v) -> {}
                );
                fail("Expected cross-origin redirect to be rejected");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("拒绝不安全的更新重定向"));
            }
            assertFalse(partFile.exists());

            AppUpdater.UpdateInfo badSigInfo = new AppUpdater.UpdateInfo(
                    "phone", "io.github.wxst.libretv", 11L, "1.2.6",
                    "/download/fail-verify.apk", siteUrl + "download/fail-verify.apk",
                    payload.length, sha, "", "2027-01-02"
            );
            try {
                AppUpdater.downloadAndVerifyApk(
                        dir, apkFile, partFile, badSigInfo, 10L, siteUrl, "", "",
                        new AtomicBoolean(false), new AtomicReference<>(), null,
                        (f, v) -> {
                            throw new IOException("安装包签名校验失败，已拒绝安装");
                        }
                );
                fail("Expected archive verification failure");
            } catch (IOException expected) {
                assertTrue(expected.getMessage().contains("签名校验失败"));
            }
            assertFalse("part file must be removed when archive verify fails", partFile.exists());
            assertFalse("apk file must not exist when archive verify fails", apkFile.exists());
        }
    }

    @Test
    public void deleteUpdateCacheFilesInDir_removesApkAndPartOnly() throws IOException {
        File dir = temp.newFolder("cache-clear");
        File apk = new File(dir, ApkUpdateProvider.UPDATE_FILE_NAME);
        File part = new File(dir, ApkUpdateProvider.UPDATE_PART_FILE_NAME);
        File legacyPart = new File(dir, ApkUpdateProvider.LEGACY_UPDATE_PART_FILE_NAME);
        File keep = new File(dir, "other.txt");
        try (FileOutputStream a = new FileOutputStream(apk);
             FileOutputStream p = new FileOutputStream(part);
             FileOutputStream lp = new FileOutputStream(legacyPart);
             FileOutputStream k = new FileOutputStream(keep)) {
            a.write(1);
            p.write(2);
            lp.write(3);
            k.write(4);
        }
        AppUpdater.deleteUpdateCacheFilesInDir(dir);
        assertFalse(apk.exists());
        assertFalse(part.exists());
        assertFalse(legacyPart.exists());
        assertTrue(keep.exists());
    }

    @Test
    public void localHttp_subpathManifestWithLeadingSlashDownloadPath_downloadsFromSubpath() throws Exception {
        byte[] apkPayload = "subpath-apk-binary".getBytes(StandardCharsets.UTF_8);
        String apkSha = AppUpdater.sha256Hex(apkPayload);
        AtomicInteger rootHits = new AtomicInteger();
        AtomicInteger subHits = new AtomicInteger();

        try (MiniHttpServer server = new MiniHttpServer()) {
            int port = server.port();
            String siteUrl = "http://127.0.0.1:" + port + "/sub/";
            String manifestJson = sampleManifest("io.github.wxst.libretv", "/download/LibreTV.apk", apkPayload.length, apkSha);
            server.route("/sub/download/android-update.json", (req, out) ->
                    MiniHttpServer.writeStatus(out, 200, "OK", Collections.emptyMap(), manifestJson.getBytes(StandardCharsets.UTF_8)));
            server.route("/download/LibreTV.apk", (req, out) -> {
                rootHits.incrementAndGet();
                MiniHttpServer.writeStatus(out, 404, "Not Found", Collections.emptyMap(), new byte[0]);
            });
            server.route("/sub/download/LibreTV.apk", (req, out) -> {
                subHits.incrementAndGet();
                MiniHttpServer.writeStatus(out, 200, "OK", Collections.emptyMap(), apkPayload);
            });
            server.start();

            AppUpdater.UpdateInfo info = AppUpdater.fetchManifest(
                    siteUrl, "phone", "io.github.wxst.libretv", "", "TestUA",
                    new AtomicBoolean(false), new AtomicReference<>());
            assertEquals(siteUrl + "download/LibreTV.apk", info.apkUrl);

            File dir = temp.newFolder("subpath-updates");
            File apkFile = new File(dir, ApkUpdateProvider.UPDATE_FILE_NAME);
            File partFile = new File(dir, ApkUpdateProvider.UPDATE_PART_FILE_NAME);
            File downloaded = AppUpdater.downloadAndVerifyApk(
                    dir, apkFile, partFile, info, 9L, siteUrl, "", "TestUA",
                    new AtomicBoolean(false), new AtomicReference<>(), null, (f, v) -> {}
            );
            assertEquals(apkFile, downloaded);
            assertEquals(0, rootHits.get());
            assertEquals(1, subHits.get());
        }
    }
}
