package io.github.wxst.libretv;

import android.view.KeyEvent;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class MainActivityBridgeTest {

    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    @Test
    public void shouldSubmitEditorAction_filtersActionUpAndRepeats() {
        assertTrue(MainActivity.shouldSubmitEditorAction(false, -1, 0));
        assertTrue(MainActivity.shouldSubmitEditorAction(true, KeyEvent.ACTION_DOWN, 0));
        assertFalse(MainActivity.shouldSubmitEditorAction(true, KeyEvent.ACTION_UP, 0));
        assertFalse(MainActivity.shouldSubmitEditorAction(true, KeyEvent.ACTION_MULTIPLE, 0));
        assertFalse(MainActivity.shouldSubmitEditorAction(true, KeyEvent.ACTION_DOWN, 1));
        assertFalse(MainActivity.shouldSubmitEditorAction(true, KeyEvent.ACTION_DOWN, 3));
    }

    @Test
    public void isHttpScheme_isCaseInsensitive() {
        assertTrue(MainActivity.isHttpScheme("http"));
        assertTrue(MainActivity.isHttpScheme("HTTP"));
        assertTrue(MainActivity.isHttpScheme("HtTp"));
        assertTrue(MainActivity.isHttpScheme("https"));
        assertTrue(MainActivity.isHttpScheme("HTTPS"));
        assertFalse(MainActivity.isHttpScheme("ftp"));
        assertFalse(MainActivity.isHttpScheme("javascript"));
        assertFalse(MainActivity.isHttpScheme("blob"));
        assertFalse(MainActivity.isHttpScheme("data"));
        assertFalse(MainActivity.isHttpScheme(""));
        assertFalse(MainActivity.isHttpScheme(null));
    }

    @Test
    public void classifyDownloadUrl_handlesHttpLocalAndUnsafeSchemes() {
        assertEquals("http", MainActivity.classifyDownloadUrl("https://tv.example.com/file.json"));
        assertEquals("http", MainActivity.classifyDownloadUrl("  HTTP://TV.EXAMPLE.COM:8080/dl?a=1  "));
        assertEquals("http", MainActivity.classifyDownloadUrl("https://[::1]:8443/export.json"));

        assertEquals("unsupported_local", MainActivity.classifyDownloadUrl("blob:https://tv.example.com/uuid-1"));
        assertEquals("unsupported_local", MainActivity.classifyDownloadUrl("BLOB:https://tv.example.com/uuid-1"));
        assertEquals("unsupported_local", MainActivity.classifyDownloadUrl("data:application/json;base64,e30="));
        assertEquals("unsupported_local", MainActivity.classifyDownloadUrl("DATA:text/plain,hello world"));

        assertEquals("ignore", MainActivity.classifyDownloadUrl(null));
        assertEquals("ignore", MainActivity.classifyDownloadUrl(""));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("   "));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("/relative/path.json"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("javascript:alert(1)"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("file:///etc/passwd"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("intent://scan/#Intent;end"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("http:///no-host"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("https://tv.example.com/has space"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("https://tv.example.com/bad\nline"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("https://tv.example.com:99999/a"));
        assertEquals("ignore", MainActivity.classifyDownloadUrl("https://tv.example.com:0/a"));
    }

    @Test
    public void sanitizeSaveFileName_stripsTraversalAndInvalidChars() {
        assertEquals("LibreTV-Settings.json", MainActivity.sanitizeSaveFileName(null));
        assertEquals("LibreTV-Settings.json", MainActivity.sanitizeSaveFileName(""));
        assertEquals("LibreTV-Settings.json", MainActivity.sanitizeSaveFileName("   "));
        assertEquals("LibreTV-Settings.json", MainActivity.sanitizeSaveFileName("../.."));
        assertEquals("LibreTV-Settings.json", MainActivity.sanitizeSaveFileName("../../../"));
        assertEquals("LibreTV-Settings.json", MainActivity.sanitizeSaveFileName("..."));
        assertEquals("settings.json", MainActivity.sanitizeSaveFileName("../../dir/settings.json"));
        assertEquals("settings.json", MainActivity.sanitizeSaveFileName("evil\\..\\settings.json"));
        assertEquals("abc.json", MainActivity.sanitizeSaveFileName("a\u0000b\nc.json"));
        assertEquals("backup2026.json", MainActivity.sanitizeSaveFileName("backup:2026*?\"<>|.json"));
        assertEquals("hidden", MainActivity.sanitizeSaveFileName(".hidden."));
        assertEquals("LibreTV-Settings_1700000000.json",
                MainActivity.sanitizeSaveFileName("LibreTV-Settings_1700000000.json"));
        assertEquals("我的配置.json", MainActivity.sanitizeSaveFileName("我的配置.json"));

        StringBuilder longName = new StringBuilder();
        for (int i = 0; i < 160; i++) longName.append('a');
        longName.append(".json");
        String truncated = MainActivity.sanitizeSaveFileName(longName.toString());
        assertEquals(120, truncated.length());
        assertTrue(truncated.endsWith(".json"));
    }

    @Test
    public void normalizeSaveMimeType_enforcesAllowlist() {
        assertEquals("application/json", MainActivity.normalizeSaveMimeType("application/json"));
        assertEquals("application/json", MainActivity.normalizeSaveMimeType("Application/JSON; charset=utf-8"));
        assertEquals("text/plain", MainActivity.normalizeSaveMimeType("text/plain"));
        assertEquals("text/plain", MainActivity.normalizeSaveMimeType("TEXT/PLAIN;charset=utf-8"));
        assertEquals("application/json", MainActivity.normalizeSaveMimeType("text/html"));
        assertEquals("application/json", MainActivity.normalizeSaveMimeType("application/octet-stream"));
        assertEquals("application/json", MainActivity.normalizeSaveMimeType(""));
        assertEquals("application/json", MainActivity.normalizeSaveMimeType(null));
    }

    @Test
    public void isValidSaveContent_enforcesNonEmptyAndUtf8ByteLimit() {
        assertFalse(MainActivity.isValidSaveContent(null));
        assertFalse(MainActivity.isValidSaveContent(""));
        assertTrue(MainActivity.isValidSaveContent("{}"));

        StringBuilder exact = new StringBuilder(MainActivity.MAX_SAVE_FILE_BYTES);
        for (int i = 0; i < MainActivity.MAX_SAVE_FILE_BYTES; i++) exact.append('a');
        assertTrue(MainActivity.isValidSaveContent(exact.toString()));
        assertFalse(MainActivity.isValidSaveContent(exact.toString() + "b"));

        // 多字节 UTF-8：字符数低于上限，但字节数超限时也必须拒绝
        int cjkCount = (MainActivity.MAX_SAVE_FILE_BYTES / 3) + 1;
        StringBuilder cjk = new StringBuilder(cjkCount);
        for (int i = 0; i < cjkCount; i++) cjk.append('中');
        assertTrue(cjk.length() < MainActivity.MAX_SAVE_FILE_BYTES);
        assertTrue(cjk.toString().getBytes(StandardCharsets.UTF_8).length > MainActivity.MAX_SAVE_FILE_BYTES);
        assertFalse(MainActivity.isValidSaveContent(cjk.toString()));
    }

    @Test
    public void isPathInsideDirectory_blocksEscape() throws IOException {
        File base = temp.newFolder("downloads");
        File inside = new File(base, "LibreTV-Settings.json");
        File escaped = new File(base, "../secret.json");
        assertTrue(MainActivity.isPathInsideDirectory(base, inside));
        assertFalse(MainActivity.isPathInsideDirectory(base, escaped));
        assertFalse(MainActivity.isPathInsideDirectory(base, base));
        assertFalse(MainActivity.isPathInsideDirectory(null, inside));
        assertFalse(MainActivity.isPathInsideDirectory(base, null));
    }

    @Test
    public void resolveUniqueFallbackFile_avoidsOverwritesAndTraversal() throws IOException {
        File base = temp.newFolder("fallback");
        File first = MainActivity.resolveUniqueFallbackFile(base, "../../LibreTV-Settings.json");
        assertEquals("LibreTV-Settings.json", first.getName());
        assertTrue(MainActivity.isPathInsideDirectory(base, first));
        assertTrue(first.createNewFile());

        File second = MainActivity.resolveUniqueFallbackFile(base, "LibreTV-Settings.json");
        assertEquals("LibreTV-Settings (1).json", second.getName());
        assertTrue(second.createNewFile());

        File third = MainActivity.resolveUniqueFallbackFile(base, "LibreTV-Settings.json");
        assertEquals("LibreTV-Settings (2).json", third.getName());

        File noExtFirst = MainActivity.resolveUniqueFallbackFile(base, "backup");
        assertEquals("backup", noExtFirst.getName());
        assertTrue(noExtFirst.createNewFile());
        File noExtSecond = MainActivity.resolveUniqueFallbackFile(base, "backup");
        assertEquals("backup (1)", noExtSecond.getName());

        StringBuilder longName = new StringBuilder();
        for (int i = 0; i < 130; i++) longName.append('x');
        longName.append(".json");
        File longFirst = MainActivity.resolveUniqueFallbackFile(base, longName.toString());
        assertEquals(120, longFirst.getName().length());
        assertTrue(longFirst.getName().endsWith(".json"));
        assertTrue(longFirst.createNewFile());
        File longSecond = MainActivity.resolveUniqueFallbackFile(base, longName.toString());
        assertTrue(longSecond.getName().length() <= 120);
        assertTrue(longSecond.getName().endsWith(" (1).json"));
        assertTrue(MainActivity.isPathInsideDirectory(base, longSecond));
    }

    @Test
    public void formatExceptionMessage_fallsBackToToStringWhenNull() {
        assertEquals("", MainActivity.formatExceptionMessage(null));
        assertEquals("boom", MainActivity.formatExceptionMessage(new IOException("boom")));
        RuntimeException noMsg = new RuntimeException();
        assertEquals(noMsg.toString(), MainActivity.formatExceptionMessage(noMsg));
    }
}
