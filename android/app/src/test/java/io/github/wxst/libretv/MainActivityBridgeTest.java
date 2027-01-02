package io.github.wxst.libretv;

import android.net.http.SslError;
import android.view.KeyEvent;
import android.view.ViewGroup;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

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
        assertNull(coord.tryBeginCheck(false));
        assertNull(coord.tryBeginCheck(true));
        assertNull(coord.tryBeginBusy(null, "https://tv.example.com/"));
        assertEquals(gen, coord.currentGeneration());

        // main.post lambda 在主线程头部执行 finishBusyOnMain：成功接管并释放 busy
        assertTrue(coord.finishBusyOnMain(resumeTask));
        assertFalse(coord.isBusy());

        // 释放后新的检查任务可正常启动
        MainActivity.UpdateTask nextCheck = coord.tryBeginCheck(false);
        assertNotNull(nextCheck);
        assertEquals(gen + 1, nextCheck.generation);
    }

    @Test
    public void updateTaskCoordinator_silentCheckDoesNotPreemptActiveManualOrSilentCheck() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        AppUpdater.UpdateInfo info = new AppUpdater.UpdateInfo(
                "phone", "io.github.wxst.libretv", 13L, "1.2.8",
                "/download/LibreTV.apk", "https://tv.example.com/download/LibreTV.apk",
                120_000L, validSha, "notes", "2027-01-02"
        );
        MainActivity.UpdateTaskCoordinator coord = new MainActivity.UpdateTaskCoordinator();

        // 1. 手动检查进行中，后台静默检查（manual=false）必须被拒绝，不得取消或递增值
        MainActivity.UpdateTask manualTask = coord.tryBeginCheck(true);
        assertNotNull(manualTask);
        assertTrue(coord.isCheckActive());
        assertTrue(coord.isActiveCheckManual());
        int manualGen = manualTask.generation;

        assertNull(coord.tryBeginCheck(false));
        assertFalse("silent check must not cancel active manual check", manualTask.cancelled.get());
        assertEquals(manualGen, coord.currentGeneration());
        assertTrue(coord.isCheckActive());
        assertTrue(coord.isActiveCheckManual());

        // 手动检查正常结束后，静默检查可重新启动
        assertTrue(coord.finishCheck(manualTask, info, false, true));
        assertFalse(coord.isCheckActive());
        assertFalse(coord.isActiveCheckManual());

        // 2. 静默检查进行中：另一静默检查被拒绝，但用户手动检查可抢占静默检查
        MainActivity.UpdateTask silentTask = coord.tryBeginCheck(false);
        assertNotNull(silentTask);
        assertTrue(coord.isCheckActive());
        assertFalse(coord.isActiveCheckManual());
        int silentGen = silentTask.generation;

        assertNull(coord.tryBeginCheck(false));
        assertEquals(silentGen, coord.currentGeneration());

        MainActivity.UpdateTask preemptManual = coord.tryBeginCheck(true);
        assertNotNull(preemptManual);
        assertSame(silentTask.cancelled, preemptManual.prevCancelled);
        preemptManual.prevCancelled.set(true);
        assertEquals(silentGen + 1, preemptManual.generation);
        assertTrue(coord.isCheckActive());
        assertTrue(coord.isActiveCheckManual());
        assertFalse(coord.finishCheck(silentTask, info, true, true));

        // 错误结束同样释放 activeCheck
        assertTrue(coord.finishCheckOnError(preemptManual));
        assertFalse(coord.isCheckActive());

        // 取消或升级为 busy 同样清除 activeCheck
        MainActivity.UpdateTask checkToCancel = coord.tryBeginCheck(true);
        assertNotNull(checkToCancel);
        coord.finishCheckOnCancel(checkToCancel);
        assertFalse(coord.isCheckActive());

        MainActivity.UpdateTask checkBeforeBusy = coord.tryBeginCheck(true);
        assertNotNull(checkBeforeBusy);
        MainActivity.UpdateTask busyTask = coord.tryBeginBusy(info, null);
        assertNotNull(busyTask);
        assertFalse(coord.isCheckActive());
        assertTrue(coord.isBusy());
        assertTrue(coord.releaseBusyIfCurrent(busyTask));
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
        MainActivity.UpdateTask checkTask = coord.tryBeginCheck(false);
        assertNotNull(checkTask);
        MainActivity.UpdateTask busyTask = coord.tryBeginBusy(infoB, null);
        assertNotNull(busyTask);
        assertSame(checkTask.cancelled, busyTask.prevCancelled);
        busyTask.prevCancelled.set(true);
        assertFalse(coord.finishCheck(checkTask, infoA, true, true));
        assertSame(infoB, coord.latestAvailableUpdate());
    }

    @Test
    public void updateTaskCoordinator_clearsCachedAvailableOnErrorButKeepsOnSuccessAndCancel() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        AppUpdater.UpdateInfo info = new AppUpdater.UpdateInfo(
                "phone", "io.github.wxst.libretv", 12L, "1.2.7",
                "/download/LibreTV.apk", "https://tv.example.com/download/LibreTV.apk",
                120_000L, validSha, "notes", "2027-01-02"
        );
        MainActivity.UpdateTaskCoordinator coord = new MainActivity.UpdateTaskCoordinator();

        // 正常检查缓存可用更新
        MainActivity.UpdateTask check = coord.tryBeginCheck(false);
        assertNotNull(check);
        assertTrue(coord.finishCheck(check, info, true, true));
        assertSame(info, coord.latestAvailableUpdate());

        // 1. 正常安装流程（finishBusyOnMain）必须保留缓存，支持「重新安装」零重下复用
        MainActivity.UpdateTask installTask = coord.tryBeginBusy(null, "https://tv.example.com/");
        assertNotNull(installTask);
        assertSame(info, installTask.cachedAvailable);
        assertTrue(coord.markVerifiedKeepingBusy(installTask, info, true));
        assertTrue(coord.finishBusyOnMain(installTask));
        assertSame(info, coord.latestAvailableUpdate());

        // 2. 取消（finishBusyOnCancelException）保留缓存
        MainActivity.UpdateTask cancelTask = coord.tryBeginBusy(null, "https://tv.example.com/");
        assertNotNull(cancelTask);
        assertTrue(coord.finishBusyOnCancelException(cancelTask));
        assertSame(info, coord.latestAvailableUpdate());

        // 3. 非取消异常（finishBusyOnError）必须清空 latestAvailableUpdate，避免服务端发版后重试死循环
        MainActivity.UpdateTask failTask = coord.tryBeginBusy(null, "https://tv.example.com/");
        assertNotNull(failTask);
        assertSame(info, failTask.cachedAvailable);
        assertTrue(coord.finishBusyOnError(failTask));
        assertFalse(coord.isBusy());
        assertNull(coord.latestAvailableUpdate());

        // 下一次点击「重试更新」拿到 cachedAvailable == null，自动重新拉取最新清单
        MainActivity.UpdateTask retryTask = coord.tryBeginBusy(null, "https://tv.example.com/");
        assertNotNull(retryTask);
        assertNull(retryTask.cachedAvailable);
        assertTrue(coord.releaseBusyIfCurrent(retryTask));
    }

    @Test
    public void classifyPendingInstall_distinguishesExpiredFromUpgradedOrSiteChanged() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        long now = 1_700_000_000_000L;
        MainActivity.PendingInstallState state = new MainActivity.PendingInstallState(
                "https://tv.example.com/app/",
                12L,
                "1.2.7",
                120_000L,
                validSha,
                "/download/LibreTV.apk",
                "更新说明",
                "2027-01-02",
                now - MainActivity.PENDING_INSTALL_TTL_MS - 1L,
                MainActivity.PENDING_INSTALL_MODE_BACKGROUND
        );
        // 仅因 15m TTL 过期失效 -> "expired"，前端需恢复 available 而非卡死在 verifying
        assertEquals("expired", MainActivity.classifyPendingInstall(state, "https://tv.example.com/app/", 11L, now));
        // 系统时钟回拨超 60s 也视为 "expired"
        assertEquals("expired", MainActivity.classifyPendingInstall(state, "https://tv.example.com/app/", 11L, state.savedAtMs - 61_000L));
        // 已升级到目标或更高版本 -> "invalid"（静默清除，不恢复 available）
        assertEquals("invalid", MainActivity.classifyPendingInstall(state, "https://tv.example.com/app/", 12L, now));
        assertEquals("invalid", MainActivity.classifyPendingInstall(state, "https://tv.example.com/app/", 13L, now));
        // 换站 -> "invalid"
        assertEquals("invalid", MainActivity.classifyPendingInstall(state, "https://other.example.com/app/", 11L, now));
        // 未过期 -> "valid"
        assertEquals("valid", MainActivity.classifyPendingInstall(state, "https://tv.example.com/app/", 11L, state.savedAtMs + 10_000L));
    }

    @Test
    public void pendingInstallState_jsonRoundTripHandlesSpecialCharsAndRejectsCorruptInput() {
        String validSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        MainActivity.PendingInstallState original = new MainActivity.PendingInstallState(
                "https://tv.example.com/sub/",
                12L,
                "1.2.7",
                123_456L,
                validSha,
                "/download/LibreTV.apk",
                "修复 \"引号\"、\\反斜杠、换行\n以及分隔符\u2028\u2029",
                "2027-01-02",
                1_700_000_000_123L,
                MainActivity.PENDING_INSTALL_MODE_PERMISSION
        );
        String json = original.toJson();
        assertFalse(json.contains("\u2028"));
        assertFalse(json.contains("\u2029"));

        MainActivity.PendingInstallState decoded = MainActivity.PendingInstallState.fromJson(json);
        assertNotNull(decoded);
        assertEquals(original.siteUrl, decoded.siteUrl);
        assertEquals(original.versionCode, decoded.versionCode);
        assertEquals(original.versionName, decoded.versionName);
        assertEquals(original.size, decoded.size);
        assertEquals(original.sha256, decoded.sha256);
        assertEquals(original.path, decoded.path);
        assertEquals(original.notes, decoded.notes);
        assertEquals(original.updatedAt, decoded.updatedAt);
        assertEquals(original.savedAtMs, decoded.savedAtMs);
        assertEquals(original.mode, decoded.mode);

        assertNull(MainActivity.PendingInstallState.fromJson(null));
        assertNull(MainActivity.PendingInstallState.fromJson(""));
        assertNull(MainActivity.PendingInstallState.fromJson("{not-json"));
        assertNull(MainActivity.PendingInstallState.fromJson("{\"siteUrl\":\"https://tv.example.com/\"}"));
    }

    @Test
    public void escapeJsJsonLiteral_escapesLineAndParagraphSeparators() {
        assertEquals("null", MainActivity.escapeJsJsonLiteral(null));
        assertEquals("null", MainActivity.escapeJsJsonLiteral(""));
        assertEquals("{\"name\":\"a\\u2028b\\u2029c\"}",
                MainActivity.escapeJsJsonLiteral("{\"name\":\"a\u2028b\u2029c\"}"));
    }

    @Test
    public void backKeyRenderRecoveryAndStealthErrorHelpers_workAsExpected() {
        assertTrue(MainActivity.isBackKeyCode(KeyEvent.KEYCODE_BACK));
        assertTrue(MainActivity.isBackKeyCode(KeyEvent.KEYCODE_ESCAPE));
        assertFalse(MainActivity.isBackKeyCode(KeyEvent.KEYCODE_ENTER));

        assertTrue(MainActivity.shouldHandleBackKeyUp(KeyEvent.KEYCODE_BACK, true, true, false));
        assertFalse(MainActivity.shouldHandleBackKeyUp(KeyEvent.KEYCODE_BACK, true, true, true));
        assertFalse(MainActivity.shouldHandleBackKeyUp(KeyEvent.KEYCODE_BACK, true, false, false));
        assertFalse(MainActivity.shouldHandleBackKeyUp(KeyEvent.KEYCODE_BACK, false, true, false));
        assertFalse(MainActivity.shouldHandleBackKeyUp(KeyEvent.KEYCODE_ESCAPE, true, true, false));
        assertFalse(MainActivity.shouldHandleBackKeyUp(KeyEvent.KEYCODE_ENTER, true, true, false));

        assertTrue(MainActivity.shouldAutoRecoverRenderProcess(0L, 1_000L));
        assertFalse(MainActivity.shouldAutoRecoverRenderProcess(10_000L, 15_000L));
        assertTrue(MainActivity.shouldAutoRecoverRenderProcess(10_000L, 10_000L + MainActivity.RENDER_CRASH_LOOP_WINDOW_MS));

        String dl404 = MainActivity.formatUpdateErrorMessage(
                new AppUpdater.HttpStatusException(404, "更新请求失败（HTTP 404）"), true);
        assertTrue("download 404 should hint re-login for stealth site: " + dl404,
                dl404.contains("404") && dl404.contains("重新登录"));
        String manifest404 = MainActivity.formatUpdateErrorMessage(
                new AppUpdater.HttpStatusException(404, "更新请求失败（HTTP 404）"), false);
        assertTrue(manifest404.contains("更新清单") && manifest404.contains("重新登录"));
        String auth401 = MainActivity.formatUpdateErrorMessage(
                new AppUpdater.HttpStatusException(401, "HTTP 401"), true);
        assertTrue(auth401.contains("401") && auth401.contains("重新登录"));
        assertEquals("disk full", MainActivity.formatUpdateErrorMessage(new IOException("disk full"), true));
    }

    @Test
    public void hasControlChars_rejectsControlAndNullStrings() {
        assertTrue(MainActivity.hasControlChars(null));
        assertTrue(MainActivity.hasControlChars("https://tv.example.com/\r\nX: 1"));
        assertTrue(MainActivity.hasControlChars("1.2.8\n"));
        assertTrue(MainActivity.hasControlChars("bad\tvalue"));
        assertTrue(MainActivity.hasControlChars("nul\u0000byte"));
        assertTrue(MainActivity.hasControlChars("del\u007fchar"));
        assertTrue(MainActivity.hasControlChars("c1\u0085ctrl"));

        assertFalse(MainActivity.hasControlChars(""));
        assertFalse(MainActivity.hasControlChars("https://tv.example.com/download/LibreTV.apk"));
        assertFalse(MainActivity.hasControlChars("1.2.8-tv 中文"));
    }

    @Test
    public void keepScreenOnReset_tvDirectDownloads_andTvSetupWidthHelpers() {
        // 手机在导航/重置时应清理 FLAG_KEEP_SCREEN_ON；电视版始终保持常亮
        assertTrue(!MainActivity.shouldKeepScreenOn(false, false));
        assertFalse(!MainActivity.shouldKeepScreenOn(true, false));

        // 电视版绕过 DocumentsUI stub 直写 Downloads；手机版保留 SAF 文档选择器
        assertTrue(MainActivity.shouldUseDirectDownloadsSave(true));
        assertFalse(MainActivity.shouldUseDirectDownloadsSave(false));

        // 电视设置页表单宽度封顶并兼容窄屏
        assertEquals(520, MainActivity.computeTvSetupWidthPx(1920, 520));
        assertEquals(400, MainActivity.computeTvSetupWidthPx(400, 520));
        assertEquals(520, MainActivity.computeTvSetupWidthPx(0, 520));
        assertEquals(ViewGroup.LayoutParams.MATCH_PARENT, MainActivity.computeTvSetupWidthPx(1920, 0));
    }

    @Test
    public void sslErrorHelpers_scopeDialogsToCurrentSiteAndFormatMessages() {
        // 主站点自签名证书首次打开失败 -> 弹窗提示
        assertTrue(MainActivity.shouldShowSslErrorDialog(
                "https://nas:8443/", "https://nas:8443/", "https://nas:8443/", false));
        // 同站点页面导航证书失败（含默认端口等价） -> 弹窗提示
        assertTrue(MainActivity.shouldShowSslErrorDialog(
                "https://tv.example.com/", "https://tv.example.com/", "https://tv.example.com:443/player.html", true));
        // 已加载页面上的第三方图片/视频 CDN 证书失败 -> 静默取消，不弹窗打断观看
        assertFalse(MainActivity.shouldShowSslErrorDialog(
                "https://tv.example.com/", "https://tv.example.com/", "https://bad-cdn.example.net/poster.jpg", true));
        // 首屏加载期间的第三方子资源证书失败 -> 不弹窗
        assertFalse(MainActivity.shouldShowSslErrorDialog(
                "https://tv.example.com/", "https://tv.example.com/", "https://bad-cdn.example.net/poster.jpg", false));
        // errorUrl 为空时仅在首屏未完成加载且站点非空时提示
        assertTrue(MainActivity.shouldShowSslErrorDialog("https://nas:8443/", "https://nas:8443/", null, false));
        assertFalse(MainActivity.shouldShowSslErrorDialog("https://nas:8443/", "https://nas:8443/", null, true));
        assertFalse(MainActivity.shouldShowSslErrorDialog("", "", null, false));

        int[] codes = new int[]{
                SslError.SSL_UNTRUSTED,
                SslError.SSL_EXPIRED,
                SslError.SSL_IDMISMATCH,
                SslError.SSL_NOTYETVALID,
                SslError.SSL_DATE_INVALID,
                SslError.SSL_INVALID
        };
        for (int code : codes) {
            String desc = MainActivity.formatSslErrorDescription(code);
            assertTrue("expected non-bypass guidance for code " + code + ": " + desc,
                    desc.contains("不会跳过证书校验") && desc.contains("HTTPS"));
        }
        assertTrue(MainActivity.formatSslErrorDescription(SslError.SSL_UNTRUSTED).contains("自签名"));
        assertTrue(MainActivity.formatSslErrorDescription(SslError.SSL_EXPIRED).contains("已过期"));
        assertTrue(MainActivity.formatSslErrorDescription(SslError.SSL_IDMISMATCH).contains("不匹配"));
    }

    @Test
    public void managedDialog_notifiesDismissSynchronouslyOnceEvenWhenDismissThrows() {
        AtomicReference<MainActivity.ManagedDialog> slot = new AtomicReference<>();
        AtomicInteger cancelCount = new AtomicInteger();

        // 1. 程序主动 dismiss 时即使 dismisser 抛出 IllegalArgumentException（或窗口已分离），
        // 也必须同步触发 onDismiss 一次，确保 JsResult.cancel() 绝不遗漏或延迟
        AtomicInteger dismisserCalls = new AtomicInteger();
        MainActivity.ManagedDialog throwingEntry = new MainActivity.ManagedDialog(null, cancelCount::incrementAndGet);
        slot.set(throwingEntry);
        MainActivity.dismissManagedSlot(slot, d -> {
            dismisserCalls.incrementAndGet();
            throw new IllegalArgumentException("View not attached to window manager");
        });
        assertNull(slot.get());
        assertEquals(1, dismisserCalls.get());
        assertEquals(1, cancelCount.get());
        assertTrue(throwingEntry.isDismissNotified());

        // 随后异步到达的 OnDismissListener 再次调用 notifyDismissedOnce 必须是严格空操作
        throwingEntry.notifyDismissedOnce();
        assertEquals(1, cancelCount.get());

        // 2. 空槽位 dismiss 安全无副作用
        MainActivity.dismissManagedSlot(slot, d -> {
            throw new AssertionError("should not invoke dismisser for empty slot");
        });
        assertEquals(1, cancelCount.get());

        // 3. 仅由 OnDismissListener 触发的普通关闭也严格只回调一次
        AtomicInteger secondCancelCount = new AtomicInteger();
        MainActivity.ManagedDialog normalEntry = new MainActivity.ManagedDialog(null, secondCancelCount::incrementAndGet);
        slot.set(normalEntry);
        assertFalse(normalEntry.isDismissNotified());
        normalEntry.notifyDismissedOnce();
        assertEquals(1, secondCancelCount.get());
        assertTrue(normalEntry.isDismissNotified());
        // 紧接着再调用 dismissManagedSlot 不得重复触发 onDismiss
        MainActivity.dismissManagedSlot(slot, d -> {});
        assertNull(slot.get());
        assertEquals(1, secondCancelCount.get());
    }
}
