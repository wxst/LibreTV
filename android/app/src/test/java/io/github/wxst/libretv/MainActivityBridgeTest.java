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
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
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

    @Test
    public void shouldKeepScreenOn_keepsTvAwakeEvenWhenWebRequestsFalse() {
        assertTrue(MainActivity.shouldKeepScreenOn(true, true));
        assertTrue(MainActivity.shouldKeepScreenOn(true, false));
        assertTrue(MainActivity.shouldKeepScreenOn(false, true));
        assertFalse(MainActivity.shouldKeepScreenOn(false, false));
    }

    @Test
    public void pendingInstallState_enforcesTtlSiteVersionAndMetadata() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        long now = 1_700_000_000_000L;
        MainActivity.PendingInstallState permissionPending = new MainActivity.PendingInstallState(
                "https://tv.example.com/app/",
                11L,
                "1.2.6",
                120_000L,
                validSha,
                "download/LibreTV.apk",
                "修复验签",
                "2027-01-02",
                now - 60_000L,
                MainActivity.PENDING_INSTALL_MODE_PERMISSION
        );
        assertTrue(MainActivity.isValidPendingInstall(permissionPending, "https://tv.example.com/app/", 10L, now));
        AppUpdater.UpdateInfo restored = permissionPending.toUpdateInfo("phone", "io.github.wxst.libretv");
        assertEquals("https://tv.example.com/app/download/LibreTV.apk", restored.apkUrl);
        assertEquals(11L, restored.versionCode);
        assertEquals("1.2.6", restored.versionName);

        MainActivity.PendingInstallState backgroundPending = new MainActivity.PendingInstallState(
                "https://tv.example.com/",
                11L,
                "1.2.6",
                120_000L,
                validSha,
                "/download/LibreTV.apk",
                "",
                "2027-01-02",
                now - MainActivity.PENDING_INSTALL_TTL_MS,
                MainActivity.PENDING_INSTALL_MODE_BACKGROUND
        );
        assertTrue(MainActivity.isValidPendingInstall(backgroundPending, "https://tv.example.com/", 10L, now));

        // 超过 15 分钟 TTL 失效
        assertFalse(MainActivity.isValidPendingInstall(backgroundPending, "https://tv.example.com/", 10L, now + 1L));
        // 已升级到同版本或更高版本时静默失效
        assertFalse(MainActivity.isValidPendingInstall(permissionPending, "https://tv.example.com/app/", 11L, now));
        assertFalse(MainActivity.isValidPendingInstall(permissionPending, "https://tv.example.com/app/", 12L, now));
        // 换站或切换子路径后失效
        assertFalse(MainActivity.isValidPendingInstall(permissionPending, "https://other.example.com/app/", 10L, now));
        assertFalse(MainActivity.isValidPendingInstall(permissionPending, "https://tv.example.com/other/", 10L, now));
        assertFalse(MainActivity.isValidPendingInstall(permissionPending, "", 10L, now));
        // 非法 mode / 校验和 / 路径拒绝
        MainActivity.PendingInstallState badMode = new MainActivity.PendingInstallState(
                "https://tv.example.com/", 11L, "1.2.6", 120_000L, validSha, "/download/LibreTV.apk", "", "", now, "unknown");
        assertFalse(MainActivity.isValidPendingInstall(badMode, "https://tv.example.com/", 10L, now));
        MainActivity.PendingInstallState badSha = new MainActivity.PendingInstallState(
                "https://tv.example.com/", 11L, "1.2.6", 120_000L, "short", "/download/LibreTV.apk", "", "", now, MainActivity.PENDING_INSTALL_MODE_PERMISSION);
        assertFalse(MainActivity.isValidPendingInstall(badSha, "https://tv.example.com/", 10L, now));
        MainActivity.PendingInstallState badPath = new MainActivity.PendingInstallState(
                "https://tv.example.com/", 11L, "1.2.6", 120_000L, validSha, "https://evil.example/a.apk", "", "", now, MainActivity.PENDING_INSTALL_MODE_PERMISSION);
        assertFalse(MainActivity.isValidPendingInstall(badPath, "https://tv.example.com/", 10L, now));
        assertFalse(MainActivity.isValidPendingInstall(null, "https://tv.example.com/", 10L, now));
    }

    @Test
    public void updateTaskCoordinator_keepsBusyAcrossMainHandoffBlockingConcurrentAutoCheck() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        AppUpdater.UpdateInfo info = new AppUpdater.UpdateInfo(
                "phone", "io.github.wxst.libretv", 11L, "1.2.6",
                "/download/LibreTV.apk", "https://tv.example.com/download/LibreTV.apk",
                120_000L, validSha, "notes", "2027-01-02"
        );
        MainActivity.UpdateTaskCoordinator coord = new MainActivity.UpdateTaskCoordinator();

        // 模拟 Android 11 killUid 重建后 onResume() 启动缓存复验
        MainActivity.UpdateTask resumeTask = coord.tryBeginBusy(info, null);
        assertNotNull(resumeTask);
        assertTrue(coord.isBusy());
        int gen = resumeTask.generation;

        // 后台验签完成，准备 main.post(...)：必须保持 busy=true
        assertTrue(coord.markVerifiedKeepingBusy(resumeTask, info, true));
        assertTrue(coord.isBusy());

        // 交接窗口内 WebView scheduleAutoCheck() 触发 checkAppUpdate(false)：必须被 busy 拦下，不递增代次
        assertNull(coord.tryBeginCheck());
        assertNull(coord.tryBeginBusy(null, "https://tv.example.com/"));
        assertEquals(gen, coord.currentGeneration());

        // main.post lambda 在主线程头部执行 finishBusyOnMain：成功接管并释放 busy
        assertTrue(coord.finishBusyOnMain(resumeTask));
        assertFalse(coord.isBusy());

        // 释放后新的检查任务可正常启动
        MainActivity.UpdateTask nextCheck = coord.tryBeginCheck();
        assertNotNull(nextCheck);
        assertEquals(gen + 1, nextCheck.generation);
    }

    @Test
    public void updateTaskCoordinator_handlesCancelRestartSiteMismatchAndMainPostFailure() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        AppUpdater.UpdateInfo infoA = new AppUpdater.UpdateInfo(
                "phone", "io.github.wxst.libretv", 11L, "1.2.6",
                "/download/LibreTV.apk", "https://a.example.com/download/LibreTV.apk",
                120_000L, validSha, "A", "2027-01-02"
        );
        AppUpdater.UpdateInfo infoB = new AppUpdater.UpdateInfo(
                "phone", "io.github.wxst.libretv", 12L, "1.2.7",
                "/download/LibreTV.apk", "https://b.example.com/download/LibreTV.apk",
                125_000L, validSha, "B", "2027-01-02"
        );
        MainActivity.UpdateTaskCoordinator coord = new MainActivity.UpdateTaskCoordinator();

        // 1. 取消 → 立即重下：旧任务在 main.post / releaseBusyIfCurrent 中绝不能覆盖新任务的 busy 锁
        MainActivity.UpdateTask task1 = coord.tryBeginBusy(infoA, null);
        assertNotNull(task1);
        assertTrue(coord.markVerifiedKeepingBusy(task1, infoA, true));
        MainActivity.CancelSnapshot snap = coord.cancelActive();
        assertSame(task1.cancelled, snap.prevCancelled);
        snap.prevCancelled.set(true);
        assertFalse(coord.isBusy());

        MainActivity.UpdateTask task2 = coord.tryBeginBusy(null, "https://a.example.com/");
        assertNotNull(task2);
        assertSame(infoA, task2.cachedAvailable);
        assertTrue(coord.isBusy());
        assertFalse(coord.finishBusyOnMain(task1));
        assertFalse(coord.releaseBusyIfCurrent(task1));
        assertFalse(coord.finishBusyOnError(task1));
        assertTrue("new task busy lock must remain held", coord.isBusy());

        // 2. 站点不匹配时 markVerifiedKeepingBusy 必须释放 busy，防止锁死
        assertFalse(coord.markVerifiedKeepingBusy(task2, infoA, false));
        assertFalse(coord.isBusy());

        // 3. main.post 投递失败时 releaseBusyIfCurrent 兜底释放 busy
        MainActivity.UpdateTask task3 = coord.tryBeginBusy(infoB, null);
        assertNotNull(task3);
        assertTrue(coord.markVerifiedKeepingBusy(task3, infoB, true));
        assertTrue(coord.isBusy());
        assertTrue(coord.releaseBusyIfCurrent(task3));
        assertFalse(coord.isBusy());

        // 4. 进行中的 checkAppUpdate 被 startAppUpdate 抢占后，旧 check 完成不覆写 latestAvailableUpdate
        MainActivity.UpdateTask checkTask = coord.tryBeginCheck();
        assertNotNull(checkTask);
        MainActivity.UpdateTask busyTask = coord.tryBeginBusy(infoB, null);
        assertNotNull(busyTask);
        assertSame(checkTask.cancelled, busyTask.prevCancelled);
        busyTask.prevCancelled.set(true);
        assertFalse(coord.finishCheck(checkTask, infoA, true, true));
        assertSame(infoB, coord.latestAvailableUpdate());
    }
}
