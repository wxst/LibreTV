package io.github.wxst.libretv;

import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class AppUpdaterTest {
    private static final String VALID_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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
                "https://tv.example.com/download/LibreTV-TV.apk",
                AppUpdater.resolveApkUrl("https://tv.example.com/sub/", "/download/LibreTV-TV.apk")
        );
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "https://evil.example.com/download/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "//evil.example.com/download/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/../secret.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/%2e%2e/secret.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.zip"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/other/LibreTV.apk"));
        assertNull(AppUpdater.resolveApkUrl("https://tv.example.com/", "/download/LibreTV.apk?x=1"));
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
}
