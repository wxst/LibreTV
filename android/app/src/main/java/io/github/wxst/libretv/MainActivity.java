package io.github.wxst.libretv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * LibreTV 安卓外壳：全屏 WebView 打开用户自己部署的 LibreTV 网站，并补上浏览器做不到的事：
 * DLNA 投屏到电视、有声自动播放、视频全屏时横屏。网站地址在第一次打开时输入，之后记住。
 */
public class MainActivity extends Activity {
    private static final String PREFS = "libretv";
    private static final String KEY_SITE = "site_url";
    private static final String KEY_PENDING_INSTALL = "pending_install_v2";
    private static final String[] LEGACY_PENDING_INSTALL_KEYS = new String[]{
            "pending_install_site_url",
            "pending_install_version_code",
            "pending_install_version_name",
            "pending_install_size",
            "pending_install_sha256",
            "pending_install_path",
            "pending_install_notes",
            "pending_install_updated_at",
            "pending_install_saved_at_ms",
            "pending_install_mode"
    };
    static final long PENDING_INSTALL_TTL_MS = 15L * 60L * 1000L;
    static final long RENDER_CRASH_LOOP_WINDOW_MS = 10_000L;
    static final String PENDING_INSTALL_MODE_PERMISSION = "permission";
    static final String PENDING_INSTALL_MODE_BACKGROUND = "background";
    private static final int FILE_CHOOSER_REQUEST = 41;
    private static final int SAVE_DOCUMENT_REQUEST = 42;
    private static final int INSTALL_PERMISSION_REQUEST = 43;
    private static final long BACK_EVAL_TIMEOUT_MS = 1000L;
    static final int MAX_SAVE_FILE_BYTES = 2 * 1024 * 1024;
    static final String DEFAULT_SAVE_FILE_NAME = "LibreTV-Settings.json";
    static final String DEFAULT_SAVE_MIME_TYPE = "application/json";
    private static final String ACTION_GO_BACK = "返回上一页";
    private static final String MSG_DOWNLOAD_UNSUPPORTED = "App 内暂不支持直接保存该下载，请在浏览器中打开";
    private static final String MSG_DOWNLOAD_NO_BROWSER = "未找到可打开该下载链接的应用";
    private static final String MSG_DOWNLOAD_OPEN_FAILED = "无法打开该下载链接";
    private static final String MSG_SAVE_BUSY = "已有文件保存操作正在进行，请先完成";
    private static final String MSG_SAVE_EXPIRED = "保存状态已失效，请重新导出配置";
    private static final String MSG_SAVE_SUCCESS_PREFIX = "已保存：";
    private static final String MSG_SAVE_FALLBACK_PREFIX = "已保存到：";
    private static final String MSG_SAVE_FAILED_PREFIX = "保存失败：";

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object dlnaInitLock = new Object();
    private boolean dlnaDestroyed;
    private ExecutorService discoverExecutor;
    private ExecutorService controlExecutor;
    private ExecutorService stopExecutor;
    private final ExecutorService saveExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "libretv-save-file"));
    private final ExecutorService updateExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "libretv-app-update"));
    private final Object discoverLock = new Object();
    private final AtomicInteger discoverGeneration = new AtomicInteger();
    private Future<?> activeDiscover;
    private final ConcurrentHashMap<String, Long> latestDeviceOrder = new ConcurrentHashMap<>();
    private DlnaClient dlna;

    private FrameLayout root;
    private WebView webView;
    private final AtomicReference<ManagedDialog> errorDialogRef = new AtomicReference<>();
    private final AtomicReference<ManagedDialog> installPermissionDialogRef = new AtomicReference<>();
    private final AtomicReference<ManagedDialog> jsDialogRef = new AtomicReference<>();
    private Object backInvokedCallback;
    private boolean pendingBack;
    private int backRequestSeq;
    private Runnable pendingBackTimeout;
    private boolean sitePageLoaded;
    private boolean pendingRenderRecover;
    private long lastRenderCrashAtMs;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private ValueCallback<Uri[]> fileCallback;
    private final Object pendingSaveLock = new Object();
    private boolean saveClosed;
    private String pendingSaveContent;
    private String pendingSaveFileName;
    private final UpdateTaskCoordinator updateCoordinator = new UpdateTaskCoordinator();
    private volatile boolean activityResumed;
    private volatile String siteUrl;
    private volatile String currentUrl;

    static final class UpdateTask {
        final int generation;
        final AtomicBoolean cancelled;
        final AtomicReference<HttpURLConnection> conn;
        final AtomicBoolean prevCancelled;
        final AtomicReference<HttpURLConnection> prevConn;
        final AppUpdater.UpdateInfo cachedAvailable;

        UpdateTask(
                int generation,
                AtomicBoolean cancelled,
                AtomicReference<HttpURLConnection> conn,
                AtomicBoolean prevCancelled,
                AtomicReference<HttpURLConnection> prevConn,
                AppUpdater.UpdateInfo cachedAvailable
        ) {
            this.generation = generation;
            this.cancelled = cancelled;
            this.conn = conn;
            this.prevCancelled = prevCancelled;
            this.prevConn = prevConn;
            this.cachedAvailable = cachedAvailable;
        }
    }

    static final class CancelSnapshot {
        final AtomicBoolean prevCancelled;
        final AtomicReference<HttpURLConnection> prevConn;
        final AppUpdater.UpdateInfo latestAvailable;

        CancelSnapshot(
                AtomicBoolean prevCancelled,
                AtomicReference<HttpURLConnection> prevConn,
                AppUpdater.UpdateInfo latestAvailable
        ) {
            this.prevCancelled = prevCancelled;
            this.prevConn = prevConn;
            this.latestAvailable = latestAvailable;
        }
    }

    /**
     * 自更新并发代次与忙态协调器：
     * 保证取消/重下/恢复安装与后台自动检查之间的严格互斥，并在跨主线程交接（main.post）期间
     * 保持 busy=true，防止并发 checkAppUpdate 递增代次打断已验签安装拉起。
     */
    static final class UpdateTaskCoordinator {
        private final Object updateLock = new Object();
        private final AtomicInteger updateGeneration = new AtomicInteger();
        private boolean updateClosed;
        private boolean updateBusy;
        private boolean activeCheck;
        private boolean activeCheckManual;
        private AtomicBoolean activeUpdateCancelled;
        private AtomicReference<HttpURLConnection> activeUpdateConn;
        private AppUpdater.UpdateInfo latestAvailableUpdate;

        boolean isBusy() {
            synchronized (updateLock) {
                return updateBusy;
            }
        }

        boolean isCheckActive() {
            synchronized (updateLock) {
                return activeCheck;
            }
        }

        boolean isActiveCheckManual() {
            synchronized (updateLock) {
                return activeCheck && activeCheckManual;
            }
        }

        int currentGeneration() {
            return updateGeneration.get();
        }

        AppUpdater.UpdateInfo latestAvailableUpdate() {
            synchronized (updateLock) {
                return latestAvailableUpdate;
            }
        }

        boolean isStale(UpdateTask task) {
            return task == null || task.cancelled.get() || task.generation != updateGeneration.get();
        }

        UpdateTask tryBeginCheck(boolean manual) {
            synchronized (updateLock) {
                if (updateClosed || updateBusy) return null;
                if (!manual && activeCheck) return null;
                AtomicBoolean prevCancelled = activeUpdateCancelled;
                AtomicReference<HttpURLConnection> prevConn = activeUpdateConn;
                int gen = updateGeneration.incrementAndGet();
                AtomicBoolean taskCancelled = new AtomicBoolean(false);
                AtomicReference<HttpURLConnection> taskConn = new AtomicReference<>();
                activeUpdateCancelled = taskCancelled;
                activeUpdateConn = taskConn;
                activeCheck = true;
                activeCheckManual = manual;
                return new UpdateTask(gen, taskCancelled, taskConn, prevCancelled, prevConn, null);
            }
        }

        UpdateTask tryBeginBusy(AppUpdater.UpdateInfo overrideAvailable, String targetSiteUrl) {
            synchronized (updateLock) {
                if (updateClosed || updateBusy) return null;
                updateBusy = true;
                activeCheck = false;
                activeCheckManual = false;
                AtomicBoolean prevCancelled = activeUpdateCancelled;
                AtomicReference<HttpURLConnection> prevConn = activeUpdateConn;
                int gen = updateGeneration.incrementAndGet();
                AtomicBoolean taskCancelled = new AtomicBoolean(false);
                AtomicReference<HttpURLConnection> taskConn = new AtomicReference<>();
                activeUpdateCancelled = taskCancelled;
                activeUpdateConn = taskConn;
                if (overrideAvailable != null) {
                    latestAvailableUpdate = overrideAvailable;
                }
                AppUpdater.UpdateInfo cached = null;
                if (overrideAvailable == null
                        && latestAvailableUpdate != null
                        && targetSiteUrl != null
                        && isSameSite(targetSiteUrl, latestAvailableUpdate.apkUrl)) {
                    cached = latestAvailableUpdate;
                }
                return new UpdateTask(gen, taskCancelled, taskConn, prevCancelled, prevConn, cached);
            }
        }

        void restoreAvailableIfOpen(AppUpdater.UpdateInfo info) {
            synchronized (updateLock) {
                if (!updateClosed) {
                    latestAvailableUpdate = info;
                }
            }
        }

        boolean setLatestAvailableIfCurrent(UpdateTask task, AppUpdater.UpdateInfo info) {
            synchronized (updateLock) {
                if (updateClosed || isStale(task)) return false;
                latestAvailableUpdate = info;
                return true;
            }
        }

        boolean finishCheck(UpdateTask task, AppUpdater.UpdateInfo info, boolean isNewer, boolean siteMatches) {
            synchronized (updateLock) {
                if (updateClosed || isStale(task) || !siteMatches) {
                    if (task != null && task.generation == updateGeneration.get()) {
                        activeUpdateCancelled = null;
                        activeUpdateConn = null;
                        activeCheck = false;
                        activeCheckManual = false;
                    }
                    return false;
                }
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                activeCheck = false;
                activeCheckManual = false;
                latestAvailableUpdate = isNewer ? info : null;
                return true;
            }
        }

        boolean finishCheckOnError(UpdateTask task) {
            synchronized (updateLock) {
                if (isStale(task)) return false;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                activeCheck = false;
                activeCheckManual = false;
                return !updateClosed;
            }
        }

        void finishCheckOnCancel(UpdateTask task) {
            synchronized (updateLock) {
                if (task != null && task.generation == updateGeneration.get()) {
                    activeUpdateCancelled = null;
                    activeUpdateConn = null;
                    activeCheck = false;
                    activeCheckManual = false;
                }
            }
        }

        boolean finishBusyUpToDate(UpdateTask task) {
            synchronized (updateLock) {
                if (updateClosed || isStale(task)) return false;
                latestAvailableUpdate = null;
                updateBusy = false;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                return true;
            }
        }

        boolean markVerifiedKeepingBusy(UpdateTask task, AppUpdater.UpdateInfo info, boolean siteMatches) {
            synchronized (updateLock) {
                if (updateClosed || isStale(task)) {
                    return false;
                }
                if (!siteMatches || info == null) {
                    updateBusy = false;
                    activeUpdateCancelled = null;
                    activeUpdateConn = null;
                    return false;
                }
                return true;
            }
        }

        boolean finishBusyOnMain(UpdateTask task) {
            synchronized (updateLock) {
                if (updateClosed || isStale(task)) {
                    return false;
                }
                updateBusy = false;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                return true;
            }
        }

        boolean finishBusyOnError(UpdateTask task) {
            synchronized (updateLock) {
                if (isStale(task)) {
                    return false;
                }
                updateBusy = false;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                latestAvailableUpdate = null;
                return !updateClosed;
            }
        }

        boolean finishBusyOnCancelException(UpdateTask task) {
            synchronized (updateLock) {
                if (task == null || task.generation != updateGeneration.get()) {
                    return false;
                }
                updateBusy = false;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                return !updateClosed && !task.cancelled.get();
            }
        }

        boolean releaseBusyIfCurrent(UpdateTask task) {
            synchronized (updateLock) {
                if (task == null || task.generation != updateGeneration.get()) {
                    return false;
                }
                updateBusy = false;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                return true;
            }
        }

        void clearCachedMetadata() {
            synchronized (updateLock) {
                latestAvailableUpdate = null;
            }
        }

        CancelSnapshot cancelActive() {
            synchronized (updateLock) {
                updateGeneration.incrementAndGet();
                AtomicBoolean prevCancelled = activeUpdateCancelled;
                AtomicReference<HttpURLConnection> prevConn = activeUpdateConn;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                updateBusy = false;
                activeCheck = false;
                activeCheckManual = false;
                return new CancelSnapshot(prevCancelled, prevConn, latestAvailableUpdate);
            }
        }

        CancelSnapshot closeAll() {
            synchronized (updateLock) {
                updateClosed = true;
                updateBusy = false;
                activeCheck = false;
                activeCheckManual = false;
                updateGeneration.incrementAndGet();
                AtomicBoolean prevCancelled = activeUpdateCancelled;
                AtomicReference<HttpURLConnection> prevConn = activeUpdateConn;
                activeUpdateCancelled = null;
                activeUpdateConn = null;
                latestAvailableUpdate = null;
                return new CancelSnapshot(prevCancelled, prevConn, null);
            }
        }
    }

    static final class PendingInstallState {
        final String siteUrl;
        final long versionCode;
        final String versionName;
        final long size;
        final String sha256;
        final String path;
        final String notes;
        final String updatedAt;
        final long savedAtMs;
        final String mode;

        PendingInstallState(
                String siteUrl,
                long versionCode,
                String versionName,
                long size,
                String sha256,
                String path,
                String notes,
                String updatedAt,
                long savedAtMs,
                String mode
        ) {
            this.siteUrl = siteUrl;
            this.versionCode = versionCode;
            this.versionName = versionName;
            this.size = size;
            this.sha256 = sha256;
            this.path = path;
            this.notes = notes == null ? "" : notes;
            this.updatedAt = updatedAt == null ? "" : updatedAt;
            this.savedAtMs = savedAtMs;
            this.mode = mode;
        }

        AppUpdater.UpdateInfo toUpdateInfo(String flavor, String applicationId) {
            String apkUrl = AppUpdater.resolveApkUrl(siteUrl, path);
            if (apkUrl == null) return null;
            return new AppUpdater.UpdateInfo(
                    flavor,
                    applicationId,
                    versionCode,
                    versionName,
                    path,
                    apkUrl,
                    size,
                    sha256,
                    notes,
                    updatedAt
            );
        }

        String toJson() {
            StringBuilder sb = new StringBuilder(256);
            sb.append('{');
            appendJsonField(sb, "siteUrl", siteUrl, true);
            sb.append(",\"versionCode\":").append(versionCode);
            appendJsonField(sb, "versionName", versionName, false);
            sb.append(",\"size\":").append(size);
            appendJsonField(sb, "sha256", sha256, false);
            appendJsonField(sb, "path", path, false);
            appendJsonField(sb, "notes", notes, false);
            appendJsonField(sb, "updatedAt", updatedAt, false);
            sb.append(",\"savedAtMs\":").append(savedAtMs);
            appendJsonField(sb, "mode", mode, false);
            sb.append('}');
            return sb.toString();
        }

        static PendingInstallState fromJson(String raw) {
            if (raw == null || raw.trim().isEmpty()) return null;
            try {
                Map<String, Object> map = AppUpdater.parseJsonObject(raw);
                String mode = AppUpdater.optString(map, "mode");
                if (mode.isEmpty()) return null;
                return new PendingInstallState(
                        AppUpdater.optString(map, "siteUrl"),
                        AppUpdater.optLong(map, "versionCode", -1L),
                        AppUpdater.optString(map, "versionName"),
                        AppUpdater.optLong(map, "size", -1L),
                        AppUpdater.optString(map, "sha256"),
                        AppUpdater.optString(map, "path"),
                        AppUpdater.optString(map, "notes"),
                        AppUpdater.optString(map, "updatedAt"),
                        AppUpdater.optLong(map, "savedAtMs", 0L),
                        mode
                );
            } catch (IOException e) {
                return null;
            }
        }

        private static void appendJsonField(StringBuilder sb, String key, String value, boolean first) {
            if (!first) sb.append(',');
            appendJsonString(sb, key);
            sb.append(':');
            appendJsonString(sb, value == null ? "" : value);
        }

        private static void appendJsonString(StringBuilder sb, String value) {
            sb.append('"');
            for (int i = 0; i < value.length(); i++) {
                char ch = value.charAt(i);
                switch (ch) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    case '\u2028': sb.append("\\u2028"); break;
                    case '\u2029': sb.append("\\u2029"); break;
                    default:
                        if (ch < 0x20) {
                            sb.append(String.format(Locale.ROOT, "\\u%04x", (int) ch));
                        } else {
                            sb.append(ch);
                        }
                        break;
                }
            }
            sb.append('"');
        }
    }

    static String classifyPendingInstall(
            PendingInstallState pending,
            String currentSiteUrl,
            long currentVersionCode,
            long nowMs
    ) {
        if (pending == null) return "invalid";
        if (currentSiteUrl == null || currentSiteUrl.isEmpty() || !currentSiteUrl.equals(pending.siteUrl)) {
            return "invalid";
        }
        if (!PENDING_INSTALL_MODE_PERMISSION.equals(pending.mode)
                && !PENDING_INSTALL_MODE_BACKGROUND.equals(pending.mode)) {
            return "invalid";
        }
        if (!AppUpdater.isNewerVersionCode(pending.versionCode, currentVersionCode)) {
            return "invalid";
        }
        if (pending.versionName == null || pending.versionName.trim().isEmpty()) {
            return "invalid";
        }
        if (pending.size <= 0L || pending.size > AppUpdater.MAX_APK_BYTES) {
            return "invalid";
        }
        if (pending.sha256 == null || !AppUpdater.SHA256_HEX.matcher(pending.sha256).matches()) {
            return "invalid";
        }
        if (AppUpdater.resolveApkUrl(pending.siteUrl, pending.path) == null) {
            return "invalid";
        }
        if (pending.savedAtMs <= 0L) return "invalid";
        long ageMs = nowMs - pending.savedAtMs;
        if (ageMs > PENDING_INSTALL_TTL_MS || ageMs < -60_000L) {
            return "expired";
        }
        return "valid";
    }

    static boolean isValidPendingInstall(
            PendingInstallState pending,
            String currentSiteUrl,
            long currentVersionCode,
            long nowMs
    ) {
        return "valid".equals(classifyPendingInstall(pending, currentSiteUrl, currentVersionCode, nowMs));
    }

    static boolean shouldKeepScreenOn(boolean isTv, boolean requestedOn) {
        return isTv || requestedOn;
    }

    static boolean shouldUseDirectDownloadsSave(boolean isTv) {
        return isTv;
    }

    static int computeTvSetupWidthPx(int screenWidthPx, int maxWidthPx) {
        if (maxWidthPx <= 0) return ViewGroup.LayoutParams.MATCH_PARENT;
        if (screenWidthPx <= 0) return maxWidthPx;
        return Math.min(screenWidthPx, maxWidthPx);
    }

    private void resetKeepScreenOn() {
        if (!shouldKeepScreenOn(BuildConfig.IS_TV, false)) {
            Window window = getWindow();
            if (window != null) {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        }
    }

    private void clearFileCallback() {
        if (fileCallback != null) {
            ValueCallback<Uri[]> cb = fileCallback;
            fileCallback = null;
            try {
                cb.onReceiveValue(null);
            } catch (Throwable ignored) {
            }
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#07070d"));
        setContentView(root);
        // 安卓 15 起应用默认铺满全屏（edge-to-edge），状态栏、导航栏、刘海和键盘会盖住网页：
        // 用这些区域的大小给页面留出边距并消费 insets，避免 WebView 重复叠加 safe-area；全屏看视频时不留。
        root.setOnApplyWindowInsetsListener(this::applySystemBarPadding);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerOnBackInvokedCallback();
        }
        if (BuildConfig.IS_TV) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            // 电视一直横屏、不息屏
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }
        siteUrl = prefs().getString(KEY_SITE, "");
        final Context appContext = getApplicationContext();
        final long currentVersionCode = appVersionCode();
        try {
            updateExecutor.execute(() -> AppUpdater.cleanupStaleCache(appContext, currentVersionCode));
        } catch (RejectedExecutionException ignored) {
        }
        if (siteUrl.isEmpty()) showSetup(null);
        else openSite();
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREFS, MODE_PRIVATE);
    }

    // ---- 首次打开：输入网站地址 ----

    private void showSetup(String error) {
        dismissErrorDialog();
        dismissInstallPermissionDialog();
        cancelActiveUpdate(false);
        clearPendingBack();
        clearPendingSave();
        dismissJsDialog();
        clearFileCallback();
        exitFullscreen();
        resetKeepScreenOn();
        currentUrl = null;
        sitePageLoaded = false;
        pendingRenderRecover = false;
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        root.removeAllViews();

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        int padH = dp(BuildConfig.IS_TV ? 36 : 28);
        int padV = dp(28);
        box.setPadding(padH, padV, padH, padV);

        TextView title = text(getString(R.string.app_name), 28, Color.WHITE);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        box.addView(title);
        TextView intro = text(getString(R.string.setup_intro), 15, Color.parseColor("#a1a5c0"));
        intro.setPadding(0, dp(10), 0, dp(18));
        box.addView(intro);

        EditText input = new EditText(this);
        input.setId(View.generateViewId());
        input.setHint(R.string.setup_url_hint);
        input.setText(siteUrl);
        if (input.getText() != null && input.getText().length() > 0) {
            input.setSelection(input.getText().length());
        }
        input.setSingleLine(true);
        input.setTextColor(Color.WHITE);
        input.setHintTextColor(Color.parseColor("#6e7290"));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        input.setFocusable(true);
        input.setFocusableInTouchMode(true);
        if (BuildConfig.IS_TV) {
            input.setPadding(dp(16), dp(14), dp(16), dp(14));
            input.setBackground(createFocusBox("#1c1e33", "#c4b5fd", 3, "#121322", "#434766", 1, 10));
        } else {
            input.setPadding(dp(14), dp(12), dp(14), dp(12));
            input.setBackground(createFocusBox("#1c1e33", "#8b5cf6", 2, "#121322", "#434766", 1, 10));
        }
        box.addView(input, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView errorView = text(error == null ? "" : error, 14, Color.parseColor("#f87171"));
        errorView.setPadding(0, dp(8), 0, 0);
        box.addView(errorView);

        Button open = new Button(this);
        open.setId(View.generateViewId());
        open.setText(R.string.action_open);
        open.setAllCaps(false);
        open.setFocusable(true);
        open.setTextColor(Color.WHITE);
        open.setBackground(BuildConfig.IS_TV ? createTvButtonBackground() : createPhonePrimaryButtonBackground());
        input.setNextFocusDownId(open.getId());
        open.setNextFocusUpId(input.getId());
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        buttonParams.topMargin = dp(16);
        box.addView(open, buttonParams);

        boolean hasExistingSite = siteUrl != null && !siteUrl.isEmpty();
        if (hasExistingSite) {
            Button cancel = new Button(this);
            cancel.setId(View.generateViewId());
            cancel.setText(R.string.action_cancel);
            cancel.setAllCaps(false);
            cancel.setFocusable(true);
            if (BuildConfig.IS_TV) {
                cancel.setTextColor(Color.WHITE);
                cancel.setBackground(createTvButtonBackground());
            } else {
                cancel.setTextColor(Color.parseColor("#e2e4f0"));
                cancel.setBackground(createPhoneSecondaryButtonBackground());
            }
            open.setNextFocusDownId(cancel.getId());
            cancel.setNextFocusUpId(open.getId());
            LinearLayout.LayoutParams cancelParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48));
            cancelParams.topMargin = dp(10);
            box.addView(cancel, cancelParams);
            cancel.setOnClickListener(v -> openSite());
        }

        Runnable submit = () -> {
            String normalized = normalizeSiteUrl(input.getText().toString());
            if (normalized == null) {
                errorView.setText(R.string.setup_invalid_url);
                return;
            }
            String previousSite = siteUrl;
            siteUrl = normalized;
            prefs().edit().putString(KEY_SITE, siteUrl).apply();
            if (!normalized.equals(previousSite)) {
                resetUpdateStateAndCache();
            }
            openSite();
        };
        open.setOnClickListener(v -> submit.run());
        input.setOnEditorActionListener((v, actionId, event) -> {
            if (!shouldSubmitEditorAction(event != null,
                    event != null ? event.getAction() : -1,
                    event != null ? event.getRepeatCount() : 0)) {
                return true;
            }
            submit.run();
            return true;
        });

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        int boxWidth = BuildConfig.IS_TV
                ? computeTvSetupWidthPx(getResources().getDisplayMetrics().widthPixels, dp(520))
                : ViewGroup.LayoutParams.MATCH_PARENT;
        FrameLayout.LayoutParams boxParams = new FrameLayout.LayoutParams(boxWidth, ViewGroup.LayoutParams.WRAP_CONTENT);
        if (BuildConfig.IS_TV) {
            boxParams.gravity = Gravity.CENTER;
        }
        scroll.addView(box, boxParams);
        root.addView(scroll, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (BuildConfig.IS_TV) {
            input.requestFocus();
            box.post(() -> {
                if (input.isAttachedToWindow() && box.findFocus() == null) {
                    input.requestFocus();
                }
            });
        }
    }

    private void styleDialogButtonsForTv(AlertDialog dialog) {
        if (!BuildConfig.IS_TV || dialog == null) return;
        int[] ids = new int[]{
                AlertDialog.BUTTON_POSITIVE,
                AlertDialog.BUTTON_NEGATIVE,
                AlertDialog.BUTTON_NEUTRAL
        };
        Button firstVisible = null;
        for (int id : ids) {
            Button btn = dialog.getButton(id);
            if (btn == null || btn.getVisibility() != View.VISIBLE) continue;
            btn.setAllCaps(false);
            btn.setTextColor(Color.WHITE);
            btn.setBackground(createTvButtonBackground());
            btn.setPadding(dp(18), dp(10), dp(18), dp(10));
            ViewGroup.LayoutParams lp = btn.getLayoutParams();
            if (lp instanceof ViewGroup.MarginLayoutParams) {
                ((ViewGroup.MarginLayoutParams) lp).setMargins(dp(6), dp(4), dp(6), dp(4));
                btn.setLayoutParams(lp);
            }
            if (firstVisible == null) firstVisible = btn;
        }
        if (firstVisible != null) {
            firstVisible.requestFocus();
        }
    }

    private StateListDrawable createFocusBox(String focusedFill, String focusedStroke, int focusedStrokeDp,
                                               String defaultFill, String defaultStroke, int defaultStrokeDp,
                                               int radiusDp) {
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused},
                roundRect(focusedFill, focusedStroke, focusedStrokeDp, radiusDp));
        states.addState(new int[0],
                roundRect(defaultFill, defaultStroke, defaultStrokeDp, radiusDp));
        return states;
    }

    private StateListDrawable createTvButtonBackground() {
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused},
                roundRect("#8b5cf6", "#ffffff", 3, 10));
        states.addState(new int[]{android.R.attr.state_pressed},
                roundRect("#7c3aed", "#e9d5ff", 2, 10));
        states.addState(new int[0],
                roundRect("#2c2f4a", "#52577a", 1, 10));
        return states;
    }

    private StateListDrawable createPhonePrimaryButtonBackground() {
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_pressed},
                roundRect("#7c3aed", "#c4b5fd", 1, 10));
        states.addState(new int[]{android.R.attr.state_focused},
                roundRect("#8b5cf6", "#ffffff", 2, 10));
        states.addState(new int[0],
                roundRect("#8b5cf6", "#a78bfa", 1, 10));
        return states;
    }

    private StateListDrawable createPhoneSecondaryButtonBackground() {
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_pressed},
                roundRect("#3b3f63", "#6b709c", 1, 10));
        states.addState(new int[]{android.R.attr.state_focused},
                roundRect("#3b3f63", "#c4b5fd", 2, 10));
        states.addState(new int[0],
                roundRect("#1e2036", "#434766", 1, 10));
        return states;
    }

    private GradientDrawable roundRect(String fillColor, String strokeColor, int strokeDp, int radiusDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setShape(GradientDrawable.RECTANGLE);
        drawable.setCornerRadius(dp(radiusDp));
        drawable.setColor(Color.parseColor(fillColor));
        drawable.setStroke(dp(strokeDp), Color.parseColor(strokeColor));
        return drawable;
    }

    static final class ManagedDialog {
        final AlertDialog dialog;
        private final Runnable onDismiss;
        private final AtomicBoolean dismissed = new AtomicBoolean(false);

        ManagedDialog(AlertDialog dialog, Runnable onDismiss) {
            this.dialog = dialog;
            this.onDismiss = onDismiss;
        }

        void notifyDismissedOnce() {
            if (dismissed.compareAndSet(false, true) && onDismiss != null) {
                onDismiss.run();
            }
        }

        boolean isDismissNotified() {
            return dismissed.get();
        }
    }

    interface DialogDismisser {
        void dismiss(AlertDialog dialog);
    }

    static void dismissManagedSlot(AtomicReference<ManagedDialog> slot, DialogDismisser dismisser) {
        ManagedDialog entry = slot.getAndSet(null);
        if (entry == null) return;
        try {
            if (dismisser != null) {
                dismisser.dismiss(entry.dialog);
            }
        } catch (RuntimeException ignored) {
        } finally {
            entry.notifyDismissedOnce();
        }
    }

    private void dismissDialog(AtomicReference<ManagedDialog> slot) {
        dismissManagedSlot(slot, dialog -> {
            if (dialog != null && dialog.isShowing()) dialog.dismiss();
        });
    }

    private AlertDialog showManagedDialog(
            AtomicReference<ManagedDialog> slot,
            AlertDialog.Builder builder,
            Runnable onDismiss
    ) {
        if (isFinishing() || isDestroyed()) {
            dismissDialog(slot);
            if (onDismiss != null) onDismiss.run();
            return null;
        }
        dismissDialog(slot);
        final AlertDialog dialog;
        try {
            dialog = builder.create();
        } catch (RuntimeException e) {
            if (onDismiss != null) onDismiss.run();
            return null;
        }
        ManagedDialog entry = new ManagedDialog(dialog, onDismiss);
        slot.set(entry);
        dialog.setOnDismissListener(d -> {
            slot.compareAndSet(entry, null);
            entry.notifyDismissedOnce();
        });
        try {
            dialog.show();
            styleDialogButtonsForTv(dialog);
            return dialog;
        } catch (RuntimeException e) {
            slot.compareAndSet(entry, null);
            try {
                if (dialog.isShowing()) dialog.dismiss();
            } catch (Throwable ignored) {
            }
            entry.notifyDismissedOnce();
            return null;
        }
    }

    private void dismissErrorDialog() {
        dismissDialog(errorDialogRef);
    }

    private void dismissInstallPermissionDialog() {
        dismissDialog(installPermissionDialogRef);
    }

    private void dismissJsDialog() {
        dismissDialog(jsDialogRef);
    }

    static boolean shouldSubmitEditorAction(boolean hasEvent, int eventAction, int repeatCount) {
        if (hasEvent && eventAction != KeyEvent.ACTION_DOWN) return false;
        return !hasEvent || repeatCount == 0;
    }

    static boolean isHttpScheme(String scheme) {
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
    }

    static String classifyDownloadUrl(String rawUrl) {
        if (rawUrl == null) return "ignore";
        String url = rawUrl.trim();
        if (url.isEmpty()) return "ignore";
        int colon = url.indexOf(':');
        if (colon <= 0) return "ignore";
        String prefix = url.substring(0, colon).toLowerCase(Locale.ROOT);
        if ("blob".equals(prefix) || "data".equals(prefix)) return "unsupported_local";
        if (!isHttpScheme(prefix)) return "ignore";
        for (int i = 0; i < url.length(); i++) {
            char ch = url.charAt(i);
            if (ch <= 0x20 || ch == 0x7f || Character.isISOControl(ch)) return "ignore";
        }
        try {
            URI uri = new URI(url);
            if (!isHttpScheme(uri.getScheme())) return "ignore";
            String host = uri.getHost();
            if (host == null || host.isEmpty()) return "ignore";
            int port = uri.getPort();
            if (port != -1 && (port < 1 || port > 65535)) return "ignore";
            return "http";
        } catch (URISyntaxException e) {
            return "ignore";
        }
    }

    static boolean isValidSaveContent(String content) {
        if (content == null || content.isEmpty()) return false;
        if (content.length() > MAX_SAVE_FILE_BYTES) return false;
        return content.getBytes(StandardCharsets.UTF_8).length <= MAX_SAVE_FILE_BYTES;
    }

    static String normalizeSaveMimeType(String rawMimeType) {
        if (rawMimeType == null) return DEFAULT_SAVE_MIME_TYPE;
        String base = rawMimeType.trim().toLowerCase(Locale.ROOT);
        int semi = base.indexOf(';');
        if (semi >= 0) base = base.substring(0, semi).trim();
        if ("application/json".equals(base) || "text/plain".equals(base)) {
            return base;
        }
        return DEFAULT_SAVE_MIME_TYPE;
    }

    static String sanitizeSaveFileName(String raw) {
        if (raw == null) return DEFAULT_SAVE_FILE_NAME;
        String name = raw.replace('\\', '/');
        int slash = name.lastIndexOf('/');
        if (slash >= 0) name = name.substring(slash + 1);
        StringBuilder cleaned = new StringBuilder(name.length());
        for (int i = 0; i < name.length(); i++) {
            char ch = name.charAt(i);
            if (Character.isISOControl(ch) || ch == ':' || ch == '*' || ch == '?'
                    || ch == '"' || ch == '<' || ch == '>' || ch == '|') {
                continue;
            }
            cleaned.append(ch);
        }
        name = cleaned.toString().trim();
        while (name.startsWith(".") || name.startsWith(" ")) {
            name = name.substring(1);
        }
        while (name.endsWith(".") || name.endsWith(" ")) {
            name = name.substring(0, name.length() - 1);
        }
        if (name.isEmpty()) return DEFAULT_SAVE_FILE_NAME;
        if (name.length() > 120) {
            int dot = name.lastIndexOf('.');
            if (dot > 0 && name.length() - dot <= 16) {
                String ext = name.substring(dot);
                name = name.substring(0, 120 - ext.length()) + ext;
            } else {
                name = name.substring(0, 120);
            }
        }
        return name;
    }

    static boolean isPathInsideDirectory(File baseDir, File target) {
        if (baseDir == null || target == null) return false;
        try {
            String basePath = baseDir.getCanonicalPath();
            String targetPath = target.getCanonicalPath();
            if (!basePath.endsWith(File.separator)) {
                basePath = basePath + File.separator;
            }
            return targetPath.startsWith(basePath);
        } catch (IOException e) {
            return false;
        }
    }

    static String formatExceptionMessage(Throwable error) {
        if (error == null) return "";
        String message = error.getMessage();
        return message == null ? error.toString() : message;
    }

    private void showToast(String message) {
        if (message == null || message.isEmpty()) return;
        Runnable show = () -> {
            if (!isFinishing() && !isDestroyed()) {
                Toast.makeText(getApplicationContext(), message, Toast.LENGTH_LONG).show();
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) show.run();
        else main.post(show);
    }

    private void clearPendingSave() {
        synchronized (pendingSaveLock) {
            pendingSaveContent = null;
            pendingSaveFileName = null;
        }
    }

    static File resolveUniqueFallbackFile(File baseDir, String rawName) throws IOException {
        if (baseDir == null) throw new IOException("存储目录不可用");
        File canonicalBase = baseDir.getCanonicalFile();
        String safeName = sanitizeSaveFileName(rawName);
        File candidate = new File(canonicalBase, safeName).getCanonicalFile();
        if (!isPathInsideDirectory(canonicalBase, candidate)) {
            throw new IOException("文件名无效");
        }
        if (!candidate.exists()) return candidate;
        int dot = safeName.lastIndexOf('.');
        String stem = dot > 0 ? safeName.substring(0, dot) : safeName;
        String ext = dot > 0 ? safeName.substring(dot) : "";
        for (int index = 1; index <= 1000; index++) {
            String suffix = " (" + index + ")";
            int maxStemLen = Math.max(1, 120 - suffix.length() - ext.length());
            String trimmedStem = stem.length() > maxStemLen ? stem.substring(0, maxStemLen) : stem;
            File numbered = new File(canonicalBase, trimmedStem + suffix + ext).getCanonicalFile();
            if (!isPathInsideDirectory(canonicalBase, numbered)) {
                throw new IOException("文件名无效");
            }
            if (!numbered.exists()) return numbered;
        }
        throw new IOException("同名文件过多，请稍后重试");
    }

    private void writeSaveContentToUri(Uri targetUri, String fileName, String content) {
        final Context appContext = getApplicationContext();
        try {
            saveExecutor.execute(() -> {
                try {
                    OutputStream stream;
                    try {
                        stream = appContext.getContentResolver().openOutputStream(targetUri, "wt");
                    } catch (IllegalArgumentException | UnsupportedOperationException ignored) {
                        stream = appContext.getContentResolver().openOutputStream(targetUri);
                    }
                    if (stream == null) throw new IOException("无法打开目标文件");
                    try (OutputStream out = stream) {
                        out.write(content.getBytes(StandardCharsets.UTF_8));
                        out.flush();
                    }
                    showToast(MSG_SAVE_SUCCESS_PREFIX + fileName);
                } catch (Exception e) {
                    showToast(MSG_SAVE_FAILED_PREFIX + formatExceptionMessage(e));
                }
            });
        } catch (RejectedExecutionException e) {
            showToast(MSG_SAVE_FAILED_PREFIX + formatExceptionMessage(e));
        }
    }

    @SuppressLint("InlinedApi")
    private boolean trySaveToMediaStoreDownloads(Context appContext, String safeName, String safeMime, String content) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false;
        ContentResolver resolver = appContext.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
        values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri uri = null;
        try {
            uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) return false;
            try (OutputStream out = resolver.openOutputStream(uri, "w")) {
                if (out == null) throw new IOException("无法打开下载目录文件");
                out.write(content.getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            showToast(MSG_SAVE_FALLBACK_PREFIX + "下载/" + safeName);
            return true;
        } catch (Exception ignored) {
            if (uri != null) {
                try {
                    resolver.delete(uri, null, null);
                } catch (Exception ignoredDelete) {
                }
            }
            return false;
        }
    }

    private void saveFileFallbackToDownloads(String fileName, String mimeType, String content) {
        final Context appContext = getApplicationContext();
        final String safeName = sanitizeSaveFileName(fileName);
        final String safeMime = normalizeSaveMimeType(mimeType);
        try {
            saveExecutor.execute(() -> {
                try {
                    if (trySaveToMediaStoreDownloads(appContext, safeName, safeMime, content)) {
                        return;
                    }
                    File dir = appContext.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (dir == null) throw new IOException("存储目录不可用");
                    if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) {
                        throw new IOException("无法创建下载目录");
                    }
                    File target = resolveUniqueFallbackFile(dir, safeName);
                    try (FileOutputStream out = new FileOutputStream(target, false)) {
                        out.write(content.getBytes(StandardCharsets.UTF_8));
                        out.flush();
                    }
                    showToast(MSG_SAVE_FALLBACK_PREFIX + target.getAbsolutePath());
                } catch (Exception e) {
                    showToast(MSG_SAVE_FAILED_PREFIX + formatExceptionMessage(e));
                }
            });
        } catch (RejectedExecutionException e) {
            showToast(MSG_SAVE_FAILED_PREFIX + formatExceptionMessage(e));
        }
    }

    private void handleDownload(String url) {
        String kind = classifyDownloadUrl(url);
        if ("unsupported_local".equals(kind)) {
            showToast(MSG_DOWNLOAD_UNSUPPORTED);
            return;
        }
        if (!"http".equals(kind)) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url.trim()));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            // Android 11+ 未声明 <queries> 时 resolveActivity 可能返回 null，直接尝试打开并捕获 ActivityNotFoundException
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            showToast(MSG_DOWNLOAD_NO_BROWSER);
        } catch (Exception e) {
            showToast(MSG_DOWNLOAD_OPEN_FAILED);
        }
    }

    /** 补全协议、保留子路径并规范化末尾斜杠；不像网址时返回 null。 */
    static String normalizeSiteUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty() || value.contains(" ")) return null;
        boolean hasExplicitScheme = false;
        if (value.matches("(?i)^[a-z][a-z0-9+.-]*://.*")) {
            if (!value.matches("(?i)^https?://.*")) return null;
            hasExplicitScheme = true;
        } else {
            value = "https://" + value;
        }
        URI uri;
        try {
            uri = new URI(value);
        } catch (URISyntaxException e) {
            return null;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null) return null;
        scheme = scheme.toLowerCase(Locale.ROOT);
        if (!"http".equals(scheme) && !"https".equals(scheme)) return null;
        host = host.toLowerCase(Locale.ROOT);
        int rawPort = uri.getPort();
        if (rawPort == 0 || rawPort > 65535) return null;
        boolean hasExplicitPort = rawPort > 0;
        boolean isDomainOrIpv4 = host.contains(".");
        boolean isLocalhost = "localhost".equals(host);
        boolean isIpv6 = isIpv6Literal(host);
        boolean isSingleLabel = isSingleLabelHost(host);
        if (!isDomainOrIpv4 && !isLocalhost && !isIpv6
                && !(isSingleLabel && (hasExplicitScheme || hasExplicitPort))) {
            return null;
        }
        boolean isDefaultPort = (rawPort < 0)
                || ("http".equals(scheme) && rawPort == 80)
                || ("https".equals(scheme) && rawPort == 443);
        String port = isDefaultPort ? "" : ":" + rawPort;
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            path = "/";
        } else {
            if (!path.startsWith("/")) path = "/" + path;
            while (path.length() > 1 && path.endsWith("//")) {
                path = path.substring(0, path.length() - 1);
            }
            String lowerPath = path.toLowerCase(Locale.ROOT);
            if (lowerPath.endsWith("/index.html")) {
                path = path.substring(0, path.length() - "index.html".length());
            } else if (!lowerPath.endsWith(".html") && !path.endsWith("/")) {
                path = path + "/";
            }
        }
        return scheme + "://" + host + port + path;
    }

    private static boolean isSingleLabelHost(String host) {
        return host.matches("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$");
    }

    private static boolean isIpv6Literal(String host) {
        if (!host.startsWith("[") || !host.endsWith("]")) return false;
        String inner = host.substring(1, host.length() - 1);
        if (inner.isEmpty() || !inner.contains(":") || inner.contains(":::")) return false;
        int doubleColon = inner.indexOf("::");
        if (doubleColon >= 0 && inner.indexOf("::", doubleColon + 2) >= 0) return false;
        String[] halves = doubleColon >= 0 ? inner.split("::", -1) : new String[]{inner};
        int groups = 0;
        for (int h = 0; h < halves.length; h++) {
            String half = halves[h];
            if (half.isEmpty()) continue;
            String[] parts = half.split(":", -1);
            for (int i = 0; i < parts.length; i++) {
                String part = parts[i];
                if (part.isEmpty()) return false;
                boolean isLast = (h == halves.length - 1) && (i == parts.length - 1);
                if (isLast && part.contains(".")) {
                    if (!isIpv4Literal(part)) return false;
                    groups += 2;
                } else {
                    if (!part.matches("^[0-9a-f]{1,4}$")) return false;
                    groups += 1;
                }
            }
        }
        return doubleColon >= 0 ? groups < 8 : groups == 8;
    }

    private static boolean isIpv4Literal(String text) {
        String[] octets = text.split("\\.", -1);
        if (octets.length != 4) return false;
        for (String octet : octets) {
            if (!octet.matches("^[0-9]{1,3}$")) return false;
            int value = Integer.parseInt(octet);
            if (value > 255) return false;
        }
        return true;
    }

    private TextView text(String value, int sp, int color) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        return view;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    // ---- 网站 ----

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void openSite() {
        dismissErrorDialog();
        dismissJsDialog();
        clearPendingBack();
        clearFileCallback();
        exitFullscreen();
        resetKeepScreenOn();
        sitePageLoaded = false;
        pendingRenderRecover = false;
        if (webView != null) {
            root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        root.removeAllViews();
        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#07070d"));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        // 浏览器要先点一下才肯出声；App 里直接有声自动播放
        settings.setMediaPlaybackRequiresUserGesture(false);
        // 网站是 https，资源站的视频常是 http
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        // 网站据此识别 App；电视版再加 TV，网站会切换成遥控器操作的界面
        settings.setUserAgentString(settings.getUserAgentString() + " LibreTVApp/" + appVersion() + (BuildConfig.IS_TV ? " TV" : ""));
        webView.addJavascriptInterface(new Bridge(), "LibreTVApp");
        webView.setWebViewClient(new SiteClient());
        webView.setWebChromeClient(new Chrome());
        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> handleDownload(url));
        root.addView(webView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        currentUrl = siteUrl;
        webView.loadUrl(siteUrl);
    }

    private String appVersion() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "1";
        }
    }

    private long appVersionCode() {
        try {
            return AppUpdater.getLongVersionCodeCompat(getPackageManager().getPackageInfo(getPackageName(), 0));
        } catch (Exception e) {
            return 0L;
        }
    }

    private String appFlavor() {
        return BuildConfig.IS_TV ? "tv" : "phone";
    }

    private JSONObject updatePayload(String state, AppUpdater.UpdateInfo info, int percent, long bytesRead, long totalBytes, String error, boolean manual) {
        JSONObject payload = new JSONObject();
        try {
            payload.put("state", state);
            payload.put("flavor", appFlavor());
            payload.put("currentVersionCode", appVersionCode());
            payload.put("currentVersionName", appVersion());
            payload.put("manual", manual);
            if (info != null) {
                payload.put("versionCode", info.versionCode);
                payload.put("versionName", info.versionName);
                payload.put("size", info.size);
                payload.put("notes", info.notes);
                payload.put("updatedAt", info.updatedAt);
                payload.put("path", info.path);
            }
            if (percent >= 0) payload.put("percent", percent);
            if (bytesRead >= 0) payload.put("bytesRead", bytesRead);
            if (totalBytes >= 0) payload.put("totalBytes", totalBytes);
            if (error != null && !error.isEmpty()) payload.put("error", error);
        } catch (Exception ignored) {
        }
        return payload;
    }

    static String escapeJsJsonLiteral(String json) {
        if (json == null || json.isEmpty()) return "null";
        return json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    static String formatUpdateErrorMessage(Throwable error, boolean duringDownload) {
        if (error instanceof AppUpdater.HttpStatusException) {
            int code = ((AppUpdater.HttpStatusException) error).statusCode;
            if (code == 404) {
                return duringDownload
                        ? "更新包返回 404，如站点开启隐私模式可能需重新登录后再试"
                        : "当前站点未提供 App 更新清单（如站点开启隐私模式可能需重新登录）";
            }
            if (code == 401 || code == 403) {
                return "登录状态已失效（HTTP " + code + "），请重新登录后再试";
            }
        }
        return formatExceptionMessage(error);
    }

    private void callUpdatePage(JSONObject payload) {
        String json = escapeJsJsonLiteral(payload == null ? null : payload.toString());
        String script = "window.LibreTVAppUpdate && window.LibreTVAppUpdate.onState(" + json + ")";
        main.post(() -> {
            if (!isWebViewActive() || !isBridgeOriginAllowedOnMain()) return;
            webView.evaluateJavascript(script, null);
        });
    }

    private void savePendingInstall(AppUpdater.UpdateInfo info, String targetSiteUrl, String mode) {
        if (info == null || targetSiteUrl == null || targetSiteUrl.isEmpty() || mode == null) return;
        PendingInstallState state = new PendingInstallState(
                targetSiteUrl,
                info.versionCode,
                info.versionName,
                info.size,
                info.sha256,
                info.path,
                info.notes,
                info.updatedAt,
                System.currentTimeMillis(),
                mode
        );
        prefs().edit().putString(KEY_PENDING_INSTALL, state.toJson()).apply();
    }

    private PendingInstallState loadPendingInstall() {
        SharedPreferences p = prefs();
        String encoded = p.getString(KEY_PENDING_INSTALL, "");
        if (encoded != null && !encoded.isEmpty()) {
            return PendingInstallState.fromJson(encoded);
        }
        // 兼容升级前遗留的 10 键格式：迁移到单键后一次性清理旧键
        String mode = p.getString("pending_install_mode", "");
        if (mode == null || mode.isEmpty()) return null;
        PendingInstallState migrated = new PendingInstallState(
                p.getString("pending_install_site_url", ""),
                p.getLong("pending_install_version_code", -1L),
                p.getString("pending_install_version_name", ""),
                p.getLong("pending_install_size", -1L),
                p.getString("pending_install_sha256", ""),
                p.getString("pending_install_path", ""),
                p.getString("pending_install_notes", ""),
                p.getString("pending_install_updated_at", ""),
                p.getLong("pending_install_saved_at_ms", 0L),
                mode
        );
        SharedPreferences.Editor editor = p.edit().putString(KEY_PENDING_INSTALL, migrated.toJson());
        for (String legacyKey : LEGACY_PENDING_INSTALL_KEYS) {
            editor.remove(legacyKey);
        }
        editor.apply();
        return migrated;
    }

    private void clearPendingInstall() {
        prefs().edit().remove(KEY_PENDING_INSTALL).apply();
    }

    private void resetUpdateStateAndCache() {
        clearPendingInstall();
        updateCoordinator.clearCachedMetadata();
        final Context appContext = getApplicationContext();
        try {
            updateExecutor.execute(() -> AppUpdater.deleteUpdateCacheFiles(appContext));
        } catch (RejectedExecutionException ignored) {
        }
    }

    private void disconnectQuietly(AtomicReference<HttpURLConnection> connRef) {
        if (connRef == null) return;
        HttpURLConnection conn = connRef.getAndSet(null);
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Throwable ignored) {
            }
        }
    }

    private void cancelActiveUpdate(boolean notifyPage) {
        CancelSnapshot snapshot = updateCoordinator.cancelActive();
        clearPendingInstall();
        if (snapshot.prevCancelled != null) {
            snapshot.prevCancelled.set(true);
        }
        disconnectQuietly(snapshot.prevConn);
        dismissInstallPermissionDialog();
        if (notifyPage) {
            callUpdatePage(updatePayload("cancelled", snapshot.latestAvailable, -1, -1, -1, "", true));
        }
    }

    private String readWebCookie(String url) {
        if (url == null || url.isEmpty()) return "";
        try {
            String cookie = CookieManager.getInstance().getCookie(url);
            return cookie == null ? "" : cookie;
        } catch (Throwable ignored) {
            return "";
        }
    }

    private void requestInstallOrLaunch(AppUpdater.UpdateInfo info, String targetSiteUrl) {
        if (info == null || isFinishing() || isDestroyed()) return;
        if (targetSiteUrl == null || !targetSiteUrl.equals(siteUrl)) return;
        if (!activityResumed) {
            savePendingInstall(info, targetSiteUrl, PENDING_INSTALL_MODE_BACKGROUND);
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            callUpdatePage(updatePayload("permission_required", info, 100, info.size, info.size, "", true));
            AlertDialog.Builder builder = new AlertDialog.Builder(MainActivity.this)
                    .setTitle("需要允许安装更新")
                    .setMessage("请允许 LibreTV 安装来自此应用的应用更新，授权后将自动继续安装 v" + info.versionName + "。")
                    .setPositiveButton("去开启", (d, w) -> {
                        savePendingInstall(info, targetSiteUrl, PENDING_INSTALL_MODE_PERMISSION);
                        try {
                            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                    Uri.parse("package:" + getPackageName()));
                            startActivityForResult(intent, INSTALL_PERMISSION_REQUEST);
                        } catch (Exception primaryError) {
                            try {
                                Intent fallbackIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                                startActivityForResult(fallbackIntent, INSTALL_PERMISSION_REQUEST);
                            } catch (ActivityNotFoundException e) {
                                clearPendingInstall();
                                launchApkInstaller(info, targetSiteUrl);
                            } catch (Exception e) {
                                clearPendingInstall();
                                String msg = formatExceptionMessage(e);
                                callUpdatePage(updatePayload("error", info, -1, -1, -1, msg, true));
                                showToast("无法打开授权设置：" + msg);
                            }
                        }
                    })
                    .setNegativeButton("取消", (d, w) -> {
                        clearPendingInstall();
                        callUpdatePage(updatePayload("cancelled", info, -1, -1, -1, "", true));
                    })
                    .setOnCancelListener(d -> {
                        clearPendingInstall();
                        callUpdatePage(updatePayload("cancelled", info, -1, -1, -1, "", true));
                    })
                    .setCancelable(true);
            showManagedDialog(installPermissionDialogRef, builder, null);
            return;
        }
        clearPendingInstall();
        launchApkInstaller(info, targetSiteUrl);
    }

    private void launchApkInstaller(AppUpdater.UpdateInfo info, String targetSiteUrl) {
        if (info == null || isFinishing() || isDestroyed()) return;
        if (targetSiteUrl == null || !targetSiteUrl.equals(siteUrl)) return;
        if (!activityResumed) {
            savePendingInstall(info, targetSiteUrl, PENDING_INSTALL_MODE_BACKGROUND);
            return;
        }
        File apkFile = ApkUpdateProvider.getUpdateFile(getApplicationContext());
        if (!apkFile.isFile()) {
            String msg = "更新安装包不存在，请重新下载";
            callUpdatePage(updatePayload("error", info, -1, -1, -1, msg, true));
            showToast(msg);
            return;
        }
        try {
            Uri uri = ApkUpdateProvider.getUpdateUri(getApplicationContext());
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, ApkUpdateProvider.MIME_TYPE_APK);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(intent);
            callUpdatePage(updatePayload("installing", info, 100, info.size, info.size, "", true));
        } catch (Exception e) {
            String msg = "无法拉起系统安装器：" + formatExceptionMessage(e);
            callUpdatePage(updatePayload("error", info, -1, -1, -1, msg, true));
            showToast(msg);
        }
    }

    private interface BusyUpdateOperation {
        AppUpdater.UpdateInfo run(
                UpdateTask task,
                AtomicReference<AppUpdater.UpdateInfo> currentTargetRef,
                AtomicBoolean downloadingRef
        ) throws Exception;
    }

    private interface MainUpdateReadyHandler {
        void onReady(AppUpdater.UpdateInfo verifiedInfo);
    }

    private void runBusyUpdateTask(
            AppUpdater.UpdateInfo overrideAvailable,
            String cacheLookupSiteUrl,
            String targetSiteUrl,
            boolean clearPendingOnError,
            String errorToastPrefix,
            BusyUpdateOperation operation,
            MainUpdateReadyHandler readyHandler
    ) {
        final UpdateTask task = updateCoordinator.tryBeginBusy(overrideAvailable, cacheLookupSiteUrl);
        if (task == null) return;
        if (task.prevCancelled != null) task.prevCancelled.set(true);
        disconnectQuietly(task.prevConn);

        final AtomicReference<AppUpdater.UpdateInfo> targetRef = new AtomicReference<>(
                overrideAvailable != null ? overrideAvailable : task.cachedAvailable
        );
        final AtomicBoolean downloadingRef = new AtomicBoolean(false);
        try {
            updateExecutor.execute(() -> {
                try {
                    if (updateCoordinator.isStale(task)) return;
                    final AppUpdater.UpdateInfo verifiedInfo = operation.run(task, targetRef, downloadingRef);
                    if (verifiedInfo == null) return;
                    targetRef.set(verifiedInfo);
                    boolean siteMatches = targetSiteUrl != null && targetSiteUrl.equals(siteUrl);
                    if (!updateCoordinator.markVerifiedKeepingBusy(task, verifiedInfo, siteMatches)) {
                        if (clearPendingOnError && !siteMatches) {
                            clearPendingInstall();
                        }
                        return;
                    }
                    Runnable launchTask = () -> {
                        if (!updateCoordinator.finishBusyOnMain(task)) {
                            return;
                        }
                        if (isFinishing() || isDestroyed()) {
                            return;
                        }
                        readyHandler.onReady(verifiedInfo);
                    };
                    if (!main.post(launchTask)) {
                        updateCoordinator.releaseBusyIfCurrent(task);
                    }
                } catch (AppUpdater.UpdateCancelledException e) {
                    if (updateCoordinator.finishBusyOnCancelException(task)) {
                        callUpdatePage(updatePayload("cancelled", targetRef.get(), -1, -1, -1, "", true));
                    }
                } catch (Exception e) {
                    if (!updateCoordinator.finishBusyOnError(task)) return;
                    if (clearPendingOnError) clearPendingInstall();
                    AppUpdater.UpdateInfo failedInfo = targetRef.get();
                    String msg = formatUpdateErrorMessage(e, downloadingRef.get());
                    long totalBytes = failedInfo != null ? failedInfo.size : -1L;
                    callUpdatePage(updatePayload("error", failedInfo, -1, -1, totalBytes, msg, true));
                    showToast((errorToastPrefix == null ? "" : errorToastPrefix) + msg);
                }
            });
        } catch (RejectedExecutionException ignored) {
            updateCoordinator.releaseBusyIfCurrent(task);
        }
    }

    private void resumePendingInstallIfNeeded() {
        if (!activityResumed || isFinishing() || isDestroyed()) return;
        final PendingInstallState pending = loadPendingInstall();
        if (pending == null) return;
        final String currentSite = siteUrl;
        final long currentVersionCode = appVersionCode();
        final String status = classifyPendingInstall(pending, currentSite, currentVersionCode, System.currentTimeMillis());
        if (!"valid".equals(status)) {
            clearPendingInstall();
            if ("expired".equals(status)) {
                AppUpdater.UpdateInfo expiredInfo = pending.toUpdateInfo(appFlavor(), getPackageName());
                if (expiredInfo != null) {
                    updateCoordinator.restoreAvailableIfOpen(expiredInfo);
                    callUpdatePage(updatePayload("available", expiredInfo, -1, -1, expiredInfo.size, "", true));
                }
            }
            return;
        }
        final AppUpdater.UpdateInfo info = pending.toUpdateInfo(appFlavor(), getPackageName());
        if (info == null) {
            clearPendingInstall();
            return;
        }
        if (PENDING_INSTALL_MODE_PERMISSION.equals(pending.mode)
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            clearPendingInstall();
            updateCoordinator.restoreAvailableIfOpen(info);
            String msg = "未开启允许安装应用权限，请开启后重试";
            callUpdatePage(updatePayload("error", info, -1, -1, info.size, msg, true));
            showToast(msg);
            return;
        }

        final Context appContext = getApplicationContext();
        runBusyUpdateTask(
                info,
                null,
                pending.siteUrl,
                true,
                "",
                (task, targetRef, downloadingRef) -> {
                    callUpdatePage(updatePayload("verifying", info, 100, info.size, info.size, "", true));
                    File apkFile = ApkUpdateProvider.getUpdateFile(appContext);
                    if (!AppUpdater.verifyFileMatchesSha256(apkFile, pending.size, pending.sha256)) {
                        throw new IOException("更新包校验已失效，请重新下载");
                    }
                    AppUpdater.verifyArchiveMatchesInstalled(appContext, apkFile, currentVersionCode);
                    return info;
                },
                verifiedInfo -> {
                    if (!pending.siteUrl.equals(siteUrl)) {
                        clearPendingInstall();
                        return;
                    }
                    if (!activityResumed) {
                        savePendingInstall(verifiedInfo, pending.siteUrl, PENDING_INSTALL_MODE_BACKGROUND);
                        return;
                    }
                    clearPendingInstall();
                    requestInstallOrLaunch(verifiedInfo, pending.siteUrl);
                }
        );
    }

    static int effectivePort(URI uri) {
        if (uri == null) return -1;
        int port = uri.getPort();
        if (port > 0) return port;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if ("https".equals(scheme)) return 443;
        if ("http".equals(scheme)) return 80;
        return -1;
    }

    static boolean isSameSite(String baseUrl, String targetUrl) {
        if (baseUrl == null || targetUrl == null) return false;
        try {
            URI site = new URI(baseUrl);
            URI target = new URI(targetUrl);
            String scheme = target.getScheme();
            String siteScheme = site.getScheme();
            String host = target.getHost();
            String siteHost = site.getHost();
            if (scheme == null || siteScheme == null || host == null || siteHost == null) return false;
            int targetPort = effectivePort(target);
            int sitePort = effectivePort(site);
            return targetPort > 0
                    && targetPort == sitePort
                    && scheme.equalsIgnoreCase(siteScheme)
                    && host.equalsIgnoreCase(siteHost);
        } catch (URISyntaxException e) {
            return false;
        }
    }

    private boolean isSameSite(Uri uri) {
        return uri != null && isSameSite(siteUrl, uri.toString());
    }

    private boolean isWebViewActive() {
        return webView != null && !isFinishing() && !isDestroyed();
    }

    private boolean isBridgeOriginAllowed() {
        return isSameSite(siteUrl, currentUrl);
    }

    private boolean isBridgeOriginAllowedOnMain() {
        return webView != null && isSameSite(siteUrl, webView.getUrl());
    }

    static boolean hasControlChars(String value) {
        if (value == null) return true;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch <= 0x1f || ch == 0x7f || Character.isISOControl(ch)) return true;
        }
        return false;
    }

    private static String stripWwwPrefix(String host) {
        if (host == null) return "";
        String lower = host.toLowerCase(Locale.ROOT);
        if (lower.startsWith("www.") && lower.indexOf('.', 4) > 0) {
            return lower.substring(4);
        }
        return lower;
    }

    static boolean isRelatedSiteUpgrade(String baseUrl, String targetUrl) {
        if (baseUrl == null || targetUrl == null) return false;
        try {
            URI base = new URI(baseUrl);
            URI target = new URI(targetUrl);
            String baseScheme = base.getScheme();
            String targetScheme = target.getScheme();
            String baseHost = base.getHost();
            String targetHost = target.getHost();
            if (!isHttpScheme(baseScheme) || !isHttpScheme(targetScheme)
                    || baseHost == null || targetHost == null) {
                return false;
            }
            if ("https".equalsIgnoreCase(baseScheme) && "http".equalsIgnoreCase(targetScheme)) {
                return false;
            }
            if (!stripWwwPrefix(baseHost).equals(stripWwwPrefix(targetHost))) return false;
            return !isSameSite(baseUrl, targetUrl);
        } catch (URISyntaxException e) {
            return false;
        }
    }

    static String classifyExternalNavigation(
            String currentSiteUrl,
            String targetUrl,
            boolean isForMainFrame,
            boolean isRedirect
    ) {
        if (targetUrl == null) return "block";
        String trimmed = targetUrl.trim();
        if (trimmed.isEmpty() || hasControlChars(trimmed)) return "block";
        URI uri;
        try {
            uri = new URI(trimmed);
        } catch (URISyntaxException e) {
            return "block";
        }
        String scheme = uri.getScheme();
        if (scheme == null || scheme.isEmpty()) return "block";
        if (isHttpScheme(scheme) && isSameSite(currentSiteUrl, trimmed)) {
            return "allow_in_webview";
        }
        if (!isForMainFrame) {
            return "block";
        }
        if (isHttpScheme(scheme)) {
            String host = uri.getHost();
            int port = uri.getPort();
            if (host == null || host.isEmpty() || (port != -1 && (port < 1 || port > 65535))) {
                return "block";
            }
            if (isRedirect || isRelatedSiteUpgrade(currentSiteUrl, trimmed)) {
                return "prompt_site_redirect";
            }
            return "open_external";
        }
        if ("mailto".equalsIgnoreCase(scheme) && !isRedirect) {
            return "open_external";
        }
        return "block";
    }

    static boolean shouldAutoRecoverRenderProcess(long lastCrashAtMs, long nowMs) {
        return lastCrashAtMs <= 0L || nowMs - lastCrashAtMs >= RENDER_CRASH_LOOP_WINDOW_MS;
    }

    static boolean shouldShowSslErrorDialog(String siteUrl, String currentUrl, String errorUrl, boolean sitePageLoaded) {
        if (errorUrl == null || errorUrl.trim().isEmpty()) {
            return !sitePageLoaded && siteUrl != null && !siteUrl.trim().isEmpty();
        }
        String trimmed = errorUrl.trim();
        if (isSameSite(siteUrl, trimmed)) {
            return true;
        }
        return !sitePageLoaded && currentUrl != null && isSameSite(currentUrl, trimmed);
    }

    static String formatSslErrorDescription(int primaryError) {
        String reason;
        switch (primaryError) {
            case SslError.SSL_UNTRUSTED:
                reason = "网站 HTTPS 证书不受系统信任（如自签名证书）";
                break;
            case SslError.SSL_EXPIRED:
                reason = "网站 HTTPS 证书已过期";
                break;
            case SslError.SSL_IDMISMATCH:
                reason = "网站 HTTPS 证书与当前域名不匹配";
                break;
            case SslError.SSL_NOTYETVALID:
                reason = "网站 HTTPS 证书尚未生效，请检查设备系统时间";
                break;
            case SslError.SSL_DATE_INVALID:
                reason = "网站 HTTPS 证书日期无效，请检查设备系统时间";
                break;
            default:
                reason = "网站 HTTPS 证书校验失败";
                break;
        }
        return reason + "。为保障安全，App 不会跳过证书校验；若为局域网自建站点，请使用受信任证书或改用 HTTP 地址。";
    }

    private final class SiteClient extends WebViewClient {
        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            if (view == webView) {
                currentUrl = url;
                clearPendingBack();
                dismissErrorDialog();
                dismissJsDialog();
                resetKeepScreenOn();
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (view == webView) {
                currentUrl = url;
                if (isSameSite(siteUrl, url)) {
                    sitePageLoaded = true;
                }
            }
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            if (view == webView) currentUrl = url;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (request == null || request.getUrl() == null) return true;
            Uri uri = request.getUrl();
            String scheme = uri.getScheme() == null ? "" : uri.getScheme();
            if (isHttpScheme(scheme) && isSameSite(uri)) return false;
            String target = uri.toString();
            String action = classifyExternalNavigation(
                    siteUrl,
                    target,
                    request.isForMainFrame(),
                    request.isRedirect()
            );
            if ("prompt_site_redirect".equals(action)) {
                if (view == webView && !isFinishing() && !isDestroyed()) {
                    showSiteRedirectDialog(view, target);
                }
                return true;
            }
            if (!"open_external".equals(action)) {
                return true;
            }
            // 豆瓣、GitHub 等外站链接交给系统浏览器
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                intent.addCategory(Intent.CATEGORY_BROWSABLE);
                startActivity(intent);
            } catch (ActivityNotFoundException e) {
                if (view == webView && !sitePageLoaded && !view.canGoBack()) {
                    showSiteErrorDialog(view, target, "未找到可打开外部链接的应用");
                } else {
                    showToast("未找到可打开该链接的应用");
                }
            } catch (Exception e) {
                if (view == webView && !sitePageLoaded && !view.canGoBack()) {
                    showSiteErrorDialog(view, target, "无法打开外部链接");
                } else {
                    showToast("无法打开该链接");
                }
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view != webView || request == null || !request.isForMainFrame() || isFinishing() || isDestroyed()) return;
            Uri failedUri = request.getUrl();
            String failedUrl = failedUri != null ? failedUri.toString() : siteUrl;
            CharSequence description = error != null && error.getDescription() != null ? error.getDescription() : "";
            showSiteErrorDialog(view, failedUrl, description);
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
            if (view != webView || request == null || !request.isForMainFrame() || errorResponse == null
                    || isFinishing() || isDestroyed()) return;
            int statusCode = errorResponse.getStatusCode();
            if (statusCode < 400) return;
            Uri failedUri = request.getUrl();
            String failedUrl = failedUri != null ? failedUri.toString() : siteUrl;
            String reason = errorResponse.getReasonPhrase();
            String detail = "HTTP " + statusCode + (reason != null && !reason.trim().isEmpty() ? " " + reason.trim() : "");
            showSiteErrorDialog(view, failedUrl, detail);
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            if (handler != null) {
                handler.cancel();
            }
            if (view != webView || isFinishing() || isDestroyed()) return;
            String rawErrorUrl = error != null ? error.getUrl() : null;
            if (!shouldShowSslErrorDialog(siteUrl, currentUrl, rawErrorUrl, sitePageLoaded)) {
                return;
            }
            String failedUrl = rawErrorUrl != null && !rawErrorUrl.trim().isEmpty()
                    ? rawErrorUrl.trim()
                    : (siteUrl != null ? siteUrl : "");
            int primaryError = error != null ? error.getPrimaryError() : SslError.SSL_INVALID;
            showSiteErrorDialog(view, failedUrl, formatSslErrorDescription(primaryError));
        }

        @SuppressLint("NewApi")
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != webView) return true;
            clearPendingBack();
            dismissErrorDialog();
            dismissJsDialog();
            clearFileCallback();
            exitFullscreen();
            resetKeepScreenOn();
            currentUrl = null;
            sitePageLoaded = false;
            root.removeView(view);
            webView = null;
            try {
                view.destroy();
            } catch (Throwable ignored) {
            }
            if (isFinishing() || isDestroyed()) return true;
            if (!activityResumed) {
                pendingRenderRecover = true;
                return true;
            }
            boolean crashed = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && detail != null && detail.didCrash();
            long now = System.currentTimeMillis();
            boolean autoRecover = shouldAutoRecoverRenderProcess(lastRenderCrashAtMs, now);
            lastRenderCrashAtMs = now;
            if (autoRecover && siteUrl != null && !siteUrl.isEmpty()) {
                showToast(crashed ? "网页进程异常中断，正在重新加载…" : "系统内存紧张已回收网页进程，正在重新加载…");
                openSite();
            } else {
                String msg = crashed
                        ? "网页渲染进程多次异常中断，请点击重试或更换网站地址。"
                        : "系统内存紧张导致网页进程被回收，请点击重试或更换网站地址。";
                showRenderGoneDialog(msg);
            }
            return true;
        }
    }

    private void showSiteRedirectDialog(WebView view, String targetUrl) {
        final String suggestedUrl = normalizeSiteUrl(targetUrl);
        boolean canStayOnPage = sitePageLoaded || (view != null && view.canGoBack());
        String message = suggestedUrl != null
                ? "当前网站地址发生跨站跳转：\n" + targetUrl + "\n\n是否将网站地址更新为：\n" + suggestedUrl
                : "当前网站地址发生跨站跳转：\n" + targetUrl + "\n\n请检查或重新配置网站地址。";
        AlertDialog.Builder builder = new AlertDialog.Builder(MainActivity.this)
                .setTitle("网址发生跳转")
                .setMessage(message)
                .setNegativeButton(R.string.action_change_site, (d, w) -> {
                    if (!isFinishing() && !isDestroyed()) showSetup(null);
                })
                .setCancelable(canStayOnPage);
        if (suggestedUrl != null) {
            builder.setPositiveButton("更新并打开", (d, w) -> {
                if (isFinishing() || isDestroyed()) return;
                String prevSite = siteUrl;
                siteUrl = suggestedUrl;
                prefs().edit().putString(KEY_SITE, siteUrl).apply();
                if (!suggestedUrl.equals(prevSite)) {
                    resetUpdateStateAndCache();
                }
                openSite();
            });
        }
        if (canStayOnPage) {
            builder.setNeutralButton("留在本页", (d, w) -> {});
        }
        showManagedDialog(errorDialogRef, builder, null);
    }

    private void showRenderGoneDialog(String message) {
        AlertDialog.Builder builder = new AlertDialog.Builder(MainActivity.this)
                .setTitle("页面需要重新加载")
                .setMessage(message)
                .setPositiveButton(R.string.action_retry, (d, w) -> {
                    if (!isFinishing() && !isDestroyed() && siteUrl != null && !siteUrl.isEmpty()) {
                        openSite();
                    }
                })
                .setNegativeButton(R.string.action_change_site, (d, w) -> {
                    if (!isFinishing() && !isDestroyed()) showSetup(null);
                })
                .setCancelable(false);
        showManagedDialog(errorDialogRef, builder, null);
    }

    private void showSiteErrorDialog(WebView view, String failedUrl, CharSequence description) {
        boolean canGoBack = view.canGoBack();
        AlertDialog.Builder builder = new AlertDialog.Builder(MainActivity.this)
                .setTitle(R.string.error_open_site_title)
                .setMessage(getString(R.string.error_open_site_message, failedUrl, description))
                .setPositiveButton(R.string.action_retry, (d, w) -> {
                    if (isWebViewActive() && view == webView) view.reload();
                })
                .setNegativeButton(R.string.action_change_site, (d, w) -> {
                    if (!isFinishing() && !isDestroyed()) showSetup(null);
                })
                .setCancelable(canGoBack);
        if (canGoBack) {
            builder.setNeutralButton(ACTION_GO_BACK, (d, w) -> {
                if (isWebViewActive() && view == webView && view.canGoBack()) view.goBack();
            });
            builder.setOnCancelListener(d -> {
                if (isWebViewActive() && view == webView && view.canGoBack()) view.goBack();
            });
        }
        showManagedDialog(errorDialogRef, builder, null);
    }

    private final class Chrome extends WebChromeClient {
        private boolean showJsDialog(WebView view, String message, JsResult result, boolean confirmable) {
            if (result == null) return true;
            if (view != webView || isFinishing() || isDestroyed()) {
                result.cancel();
                return true;
            }
            final boolean[] settled = new boolean[1];
            AlertDialog.Builder builder = new AlertDialog.Builder(MainActivity.this)
                    .setTitle(R.string.app_name)
                    .setMessage(message == null ? "" : message)
                    .setPositiveButton("确定", (d, w) -> {
                        if (!settled[0]) {
                            settled[0] = true;
                            result.confirm();
                        }
                    })
                    .setCancelable(true);
            if (confirmable) {
                builder.setNegativeButton("取消", (d, w) -> {
                    if (!settled[0]) {
                        settled[0] = true;
                        result.cancel();
                    }
                });
            }
            showManagedDialog(jsDialogRef, builder, () -> {
                if (!settled[0]) {
                    settled[0] = true;
                    result.cancel();
                }
            });
            return true;
        }

        @Override
        public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            return showJsDialog(view, message, result, false);
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            return showJsDialog(view, message, result, true);
        }

        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            if (fullscreenView != null) {
                callback.onCustomViewHidden();
                return;
            }
            fullscreenView = view;
            fullscreenCallback = callback;
            if (webView != null) {
                webView.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
                webView.setFocusable(false);
                webView.setFocusableInTouchMode(false);
                webView.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            }
            root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            view.setFocusable(true);
            view.requestFocus();
            setSystemBarsHidden(true);
            root.requestApplyInsets();
            // 全屏看视频时横屏（跟随重力在两个横屏方向之间切换）
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        }

        @Override
        public void onHideCustomView() {
            exitFullscreen();
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            // 「导入配置」选择文件
            clearFileCallback();
            fileCallback = callback;
            try {
                startActivityForResult(params.createIntent(), FILE_CHOOSER_REQUEST);
                return true;
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                showToast(BuildConfig.IS_TV
                        ? "当前电视未内置文件选择器，请改用「从 URL 导入配置」"
                        : "未找到可用的文件选择器，请改用 URL 导入配置");
                return false;
            } catch (Exception e) {
                fileCallback = null;
                showToast("无法打开文件选择器，请改用 URL 导入配置");
                return false;
            }
        }
    }

    @SuppressWarnings("deprecation")
    private WindowInsets applySystemBarPadding(View view, WindowInsets insets) {
        if (insets == null) return null;
        if (fullscreenView != null) {
            view.setPadding(0, 0, 0, 0);
            return insets;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsets.CONSUMED;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            android.view.DisplayCutout cutout = insets.getDisplayCutout();
            int left = Math.max(insets.getSystemWindowInsetLeft(), cutout != null ? cutout.getSafeInsetLeft() : 0);
            int top = Math.max(insets.getSystemWindowInsetTop(), cutout != null ? cutout.getSafeInsetTop() : 0);
            int right = Math.max(insets.getSystemWindowInsetRight(), cutout != null ? cutout.getSafeInsetRight() : 0);
            int bottom = Math.max(insets.getSystemWindowInsetBottom(), cutout != null ? cutout.getSafeInsetBottom() : 0);
            view.setPadding(left, top, right, bottom);
            return insets.consumeSystemWindowInsets().consumeDisplayCutout();
        }
        view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
        return insets.consumeSystemWindowInsets();
    }

    private void exitFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        if (fullscreenCallback != null) {
            WebChromeClient.CustomViewCallback cb = fullscreenCallback;
            fullscreenCallback = null;
            try {
                cb.onCustomViewHidden();
            } catch (Throwable ignored) {
            }
        }
        if (webView != null) {
            webView.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
            webView.setFocusable(true);
            webView.setFocusableInTouchMode(true);
            webView.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
            webView.requestFocus();
        }
        setSystemBarsHidden(false);
        root.requestApplyInsets();
        setRequestedOrientation(BuildConfig.IS_TV ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    @SuppressWarnings("deprecation")
    private void setSystemBarsHidden(boolean on) {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller == null) return;
            if (on) {
                controller.hide(WindowInsets.Type.systemBars());
                controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            } else {
                controller.show(WindowInsets.Type.systemBars());
            }
        } else {
            window.getDecorView().setSystemUiVisibility(on
                    ? View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    : View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST) {
            if (fileCallback != null) {
                ValueCallback<Uri[]> cb = fileCallback;
                fileCallback = null;
                cb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            } else if (resultCode == RESULT_OK) {
                showToast("页面已重置，请重新导入配置");
            }
            return;
        }
        if (requestCode == SAVE_DOCUMENT_REQUEST) {
            String content;
            String fileName;
            synchronized (pendingSaveLock) {
                content = pendingSaveContent;
                fileName = pendingSaveFileName;
                pendingSaveContent = null;
                pendingSaveFileName = null;
            }
            if (resultCode != RESULT_OK || data == null || data.getData() == null) {
                return;
            }
            if (content == null) {
                showToast(MSG_SAVE_EXPIRED);
                return;
            }
            writeSaveContentToUri(data.getData(), sanitizeSaveFileName(fileName), content);
            return;
        }
        if (requestCode == INSTALL_PERMISSION_REQUEST) {
            // 部分国产 ROM / TV 的系统设置页为 singleTask，会在打开设置时立即回调 RESULT_CANCELED；
            // 权限授权结果与安装恢复统一在 onResume() 读取持久化待安装记录处理，并兼容 Android 11 杀进程重启。
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void clearPendingBack() {
        backRequestSeq++;
        pendingBack = false;
        if (pendingBackTimeout != null) {
            main.removeCallbacks(pendingBackTimeout);
            pendingBackTimeout = null;
        }
    }

    static boolean isBackKeyCode(int keyCode) {
        return keyCode == KeyEvent.KEYCODE_BACK || keyCode == KeyEvent.KEYCODE_ESCAPE;
    }

    static boolean shouldHandleBackKeyUp(int keyCode, boolean hasEvent, boolean tracking, boolean canceled) {
        return keyCode == KeyEvent.KEYCODE_BACK && hasEvent && tracking && !canceled;
    }

    @SuppressLint("NewApi")
    private void registerOnBackInvokedCallback() {
        android.window.OnBackInvokedCallback callback = () -> {
            if (!handleBackNavigation()) {
                finish();
            }
        };
        backInvokedCallback = callback;
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                callback
        );
    }

    @SuppressLint("NewApi")
    private void unregisterOnBackInvokedCallback() {
        if (backInvokedCallback instanceof android.window.OnBackInvokedCallback) {
            try {
                getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(
                        (android.window.OnBackInvokedCallback) backInvokedCallback
                );
            } catch (Throwable ignored) {
            }
        }
        backInvokedCallback = null;
    }

    private void fallbackBackNavigation(WebView target) {
        if (isFinishing() || isDestroyed()) return;
        if (fullscreenView != null) {
            exitFullscreen();
            return;
        }
        if (target == null || target != webView) return;
        if (target.canGoBack()) target.goBack();
        else finish();
    }

    private boolean handleBackNavigation() {
        if (isWebViewActive()) {
            if (pendingBack) return true;
            pendingBack = true;
            final int seq = ++backRequestSeq;
            final WebView target = webView;
            final Runnable timeout = () -> {
                if (seq != backRequestSeq) return;
                clearPendingBack();
                fallbackBackNavigation(target);
            };
            pendingBackTimeout = timeout;
            main.postDelayed(timeout, BACK_EVAL_TIMEOUT_MS);
            // 先让网页处理（关闭选集、设置面板，退出网页全屏），网页没处理再退出原生全屏、后退或退出 App
            try {
                target.evaluateJavascript("(function(){try{return window.LibreTVBack&&window.LibreTVBack()===true}catch(e){return false}})()", handled -> {
                    if (seq != backRequestSeq) return;
                    clearPendingBack();
                    if ("true".equals(handled)) return;
                    fallbackBackNavigation(target);
                });
            } catch (Throwable ignored) {
                if (seq == backRequestSeq) {
                    clearPendingBack();
                    fallbackBackNavigation(target);
                }
            }
            return true;
        }
        if (fullscreenView != null) {
            exitFullscreen();
            return true;
        }
        if (siteUrl != null && !siteUrl.isEmpty() && webView == null) {
            openSite();
            return true;
        }
        return false;
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (event == null) {
                if (handleBackNavigation()) return true;
            } else if (event.getRepeatCount() == 0) {
                event.startTracking();
                return true;
            }
            return super.onKeyDown(keyCode, event);
        }
        if (keyCode == KeyEvent.KEYCODE_ESCAPE) {
            if (event != null && event.getRepeatCount() > 0) return true;
            if (handleBackNavigation()) return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (shouldHandleBackKeyUp(keyCode, event != null,
                event != null && event.isTracking(),
                event != null && event.isCanceled())) {
            if (handleBackNavigation()) return true;
        }
        return super.onKeyUp(keyCode, event);
    }

    private void flushCookies() {
        try {
            CookieManager.getInstance().flush();
        } catch (Throwable ignored) {
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        activityResumed = true;
        if (pendingRenderRecover && webView == null && siteUrl != null && !siteUrl.isEmpty()) {
            pendingRenderRecover = false;
            showToast("网页进程已恢复，正在重新加载…");
            openSite();
        } else if (webView != null) {
            webView.onResume();
        }
        if (fullscreenView != null) {
            setSystemBarsHidden(true);
            if (root != null) root.requestApplyInsets();
        }
        resumePendingInstallIfNeeded();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && fullscreenView != null) {
            setSystemBarsHidden(true);
        }
    }

    @Override
    protected void onPause() {
        activityResumed = false;
        clearPendingBack();
        if (webView != null) webView.onPause();
        flushCookies();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        flushCookies();
        dismissErrorDialog();
        dismissInstallPermissionDialog();
        clearPendingBack();
        dismissJsDialog();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backInvokedCallback != null) {
            unregisterOnBackInvokedCallback();
        }
        activityResumed = false;
        clearFileCallback();
        exitFullscreen();
        currentUrl = null;
        main.removeCallbacksAndMessages(null);
        synchronized (pendingSaveLock) {
            saveClosed = true;
            pendingSaveContent = null;
            pendingSaveFileName = null;
        }
        CancelSnapshot snapshot = updateCoordinator.closeAll();
        if (snapshot.prevCancelled != null) {
            snapshot.prevCancelled.set(true);
        }
        disconnectQuietly(snapshot.prevConn);
        discoverGeneration.incrementAndGet();
        synchronized (discoverLock) {
            if (activeDiscover != null) {
                activeDiscover.cancel(true);
                activeDiscover = null;
            }
        }
        synchronized (dlnaInitLock) {
            dlnaDestroyed = true;
            if (dlna != null) dlna.close();
            if (discoverExecutor != null) discoverExecutor.shutdownNow();
            if (controlExecutor != null) controlExecutor.shutdownNow();
            if (stopExecutor != null) stopExecutor.shutdownNow();
        }
        saveExecutor.shutdown();
        updateExecutor.shutdownNow();
        if (webView != null) {
            if (root != null) root.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    // ---- 网页调用的接口：window.LibreTVApp ----

    private boolean ensureDlnaReady() {
        if (BuildConfig.IS_TV) return false;
        synchronized (dlnaInitLock) {
            if (dlnaDestroyed) return false;
            if (dlna == null) dlna = new DlnaClient();
            if (discoverExecutor == null) {
                discoverExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "libretv-dlna-discover"));
            }
            if (controlExecutor == null) {
                controlExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "libretv-dlna-control"));
            }
            if (stopExecutor == null) {
                stopExecutor = Executors.newSingleThreadExecutor(r -> new Thread(r, "libretv-dlna-stop"));
            }
            return true;
        }
    }

    private void callPage(String function, JSONObject payload) {
        String json = escapeJsJsonLiteral(payload == null ? null : payload.toString());
        String script = "window.LibreTVCast && window.LibreTVCast." + function + "(" + json + ")";
        main.post(() -> {
            if (!isWebViewActive() || !isBridgeOriginAllowedOnMain()) return;
            webView.evaluateJavascript(script, null);
        });
    }

    private final class Bridge {
        @JavascriptInterface
        public String version() {
            return isBridgeOriginAllowed() ? appVersion() : "";
        }

        @JavascriptInterface
        public String appUpdateCapabilities() {
            if (!isBridgeOriginAllowed()) return "";
            try {
                return new JSONObject()
                        .put("inAppUpdate", true)
                        .put("flavor", appFlavor())
                        .put("versionCode", appVersionCode())
                        .put("versionName", appVersion())
                        .toString();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void checkAppUpdate(boolean manual) {
            if (!isBridgeOriginAllowed()) return;
            flushCookies();
            main.post(() -> {
                if (!isWebViewActive() || !isBridgeOriginAllowedOnMain()) return;
                final String targetSiteUrl = siteUrl;
                final String manifestUrl = AppUpdater.resolveManifestUrl(targetSiteUrl);
                if (manifestUrl == null) {
                    if (manual) callUpdatePage(updatePayload("error", null, -1, -1, -1, "站点地址无效", true));
                    return;
                }
                final String cookie = readWebCookie(manifestUrl);
                final String ua = webView.getSettings().getUserAgentString();
                final String flavor = appFlavor();
                final String pkg = getPackageName();
                final long currentCode = appVersionCode();
                final UpdateTask task = updateCoordinator.tryBeginCheck(manual);
                if (task == null) return;
                if (task.prevCancelled != null) task.prevCancelled.set(true);
                disconnectQuietly(task.prevConn);
                if (manual) {
                    callUpdatePage(updatePayload("checking", null, -1, -1, -1, "", true));
                }
                try {
                    updateExecutor.execute(() -> {
                        try {
                            if (updateCoordinator.isStale(task)) return;
                            AppUpdater.UpdateInfo info = AppUpdater.fetchManifest(
                                    targetSiteUrl, flavor, pkg, cookie, ua, task.cancelled, task.conn);
                            boolean isNewer = AppUpdater.isNewerVersionCode(info.versionCode, currentCode);
                            if (!updateCoordinator.finishCheck(task, info, isNewer, targetSiteUrl.equals(siteUrl))) {
                                return;
                            }
                            if (isNewer) {
                                callUpdatePage(updatePayload("available", info, -1, -1, info.size, "", manual));
                            } else if (manual) {
                                callUpdatePage(updatePayload("up_to_date", null, -1, -1, -1, "", true));
                            }
                        } catch (AppUpdater.UpdateCancelledException ignored) {
                            updateCoordinator.finishCheckOnCancel(task);
                        } catch (AppUpdater.HttpStatusException e) {
                            if (updateCoordinator.finishCheckOnError(task) && manual) {
                                String msg = formatUpdateErrorMessage(e, false);
                                callUpdatePage(updatePayload("error", null, -1, -1, -1, msg, true));
                            }
                        } catch (Exception e) {
                            if (updateCoordinator.finishCheckOnError(task) && manual) {
                                callUpdatePage(updatePayload("error", null, -1, -1, -1, formatExceptionMessage(e), true));
                            }
                        }
                    });
                } catch (RejectedExecutionException ignored) {
                    updateCoordinator.finishCheckOnCancel(task);
                }
            });
        }

        @JavascriptInterface
        public void startAppUpdate() {
            if (!isBridgeOriginAllowed()) return;
            flushCookies();
            main.post(() -> {
                if (!isWebViewActive() || !isBridgeOriginAllowedOnMain()) return;
                final String targetSiteUrl = siteUrl;
                final String manifestUrl = AppUpdater.resolveManifestUrl(targetSiteUrl);
                final String cookie = manifestUrl != null ? readWebCookie(manifestUrl) : "";
                final String ua = webView.getSettings().getUserAgentString();
                final String flavor = appFlavor();
                final String pkg = getPackageName();
                final long currentCode = appVersionCode();
                final Context appContext = getApplicationContext();
                runBusyUpdateTask(
                        null,
                        targetSiteUrl,
                        targetSiteUrl,
                        false,
                        "更新失败：",
                        (task, targetRef, downloadingRef) -> {
                            AppUpdater.UpdateInfo target = task.cachedAvailable;
                            if (target == null) {
                                callUpdatePage(updatePayload("checking", null, -1, -1, -1, "", true));
                                target = AppUpdater.fetchManifest(
                                        targetSiteUrl, flavor, pkg, cookie, ua, task.cancelled, task.conn);
                                if (!AppUpdater.isNewerVersionCode(target.versionCode, currentCode)) {
                                    if (updateCoordinator.finishBusyUpToDate(task)) {
                                        callUpdatePage(updatePayload("up_to_date", null, -1, -1, -1, "", true));
                                    }
                                    return null;
                                }
                                if (!updateCoordinator.setLatestAvailableIfCurrent(task, target)) {
                                    return null;
                                }
                            }
                            final AppUpdater.UpdateInfo finalTarget = target;
                            targetRef.set(finalTarget);
                            downloadingRef.set(true);
                            final String apkCookie = readWebCookie(finalTarget.apkUrl);
                            AppUpdater.downloadAndVerifyApk(
                                    appContext,
                                    finalTarget,
                                    currentCode,
                                    targetSiteUrl,
                                    apkCookie.isEmpty() ? cookie : apkCookie,
                                    ua,
                                    task.cancelled,
                                    task.conn,
                                    new AppUpdater.ProgressListener() {
                                        @Override
                                        public void onProgress(long bytesRead, long totalBytes, int percent) {
                                            if (updateCoordinator.isStale(task)) return;
                                            callUpdatePage(updatePayload("downloading", finalTarget, percent, bytesRead, totalBytes, "", true));
                                        }

                                        @Override
                                        public void onVerifying() {
                                            if (updateCoordinator.isStale(task)) return;
                                            callUpdatePage(updatePayload("verifying", finalTarget, 100, finalTarget.size, finalTarget.size, "", true));
                                        }
                                    }
                            );
                            return finalTarget;
                        },
                        verifiedInfo -> {
                            if (!targetSiteUrl.equals(siteUrl)) {
                                return;
                            }
                            requestInstallOrLaunch(verifiedInfo, targetSiteUrl);
                        }
                );
            });
        }

        @JavascriptInterface
        public void cancelAppUpdate() {
            if (!isBridgeOriginAllowed()) return;
            main.post(() -> cancelActiveUpdate(true));
        }

        @JavascriptInterface
        public String siteUrl() {
            return isBridgeOriginAllowed() ? siteUrl : "";
        }

        @JavascriptInterface
        public void changeSite() {
            if (!isBridgeOriginAllowed()) return;
            main.post(() -> {
                if (isFinishing() || isDestroyed() || !isBridgeOriginAllowedOnMain()) return;
                showSetup(null);
            });
        }

        @JavascriptInterface
        public void keepScreenOn(boolean on) {
            if (!isBridgeOriginAllowed()) return;
            if (BuildConfig.IS_TV && !on) return;
            main.post(() -> {
                if (isFinishing() || isDestroyed() || !isBridgeOriginAllowedOnMain()) return;
                if (shouldKeepScreenOn(BuildConfig.IS_TV, on)) {
                    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } else {
                    getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        private void consumePendingSaveToDownloads(String fallbackName, String safeMime) {
            String fallbackContent;
            String resolvedName;
            synchronized (pendingSaveLock) {
                fallbackContent = pendingSaveContent;
                resolvedName = pendingSaveFileName != null ? pendingSaveFileName : fallbackName;
                pendingSaveContent = null;
                pendingSaveFileName = null;
            }
            if (fallbackContent != null) {
                saveFileFallbackToDownloads(resolvedName, safeMime, fallbackContent);
            }
        }

        @JavascriptInterface
        public boolean saveFile(String fileName, String mimeType, String content) {
            if (!isBridgeOriginAllowed() || isFinishing() || isDestroyed()) return false;
            if (!isValidSaveContent(content)) return false;
            final String safeName = sanitizeSaveFileName(fileName);
            final String safeMime = normalizeSaveMimeType(mimeType);
            synchronized (pendingSaveLock) {
                if (saveClosed || isFinishing() || isDestroyed() || !isBridgeOriginAllowed()) {
                    return false;
                }
                if (pendingSaveContent != null) {
                    showToast(MSG_SAVE_BUSY);
                    return true;
                }
                pendingSaveContent = content;
                pendingSaveFileName = safeName;
            }
            boolean posted = main.post(() -> {
                if (isFinishing() || isDestroyed() || !isBridgeOriginAllowedOnMain()) {
                    clearPendingSave();
                    return;
                }
                if (shouldUseDirectDownloadsSave(BuildConfig.IS_TV)) {
                    consumePendingSaveToDownloads(safeName, safeMime);
                    return;
                }
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(safeMime);
                intent.putExtra(Intent.EXTRA_TITLE, safeName);
                try {
                    startActivityForResult(intent, SAVE_DOCUMENT_REQUEST);
                } catch (ActivityNotFoundException e) {
                    consumePendingSaveToDownloads(safeName, safeMime);
                } catch (Exception e) {
                    clearPendingSave();
                    showToast(MSG_SAVE_FAILED_PREFIX + formatExceptionMessage(e));
                }
            });
            if (!posted) {
                clearPendingSave();
                return false;
            }
            return true;
        }

        /** 在局域网里查找电视，结果回调 LibreTVCast.onDevices({ devices, error }) */
        @JavascriptInterface
        public void discover() {
            if (!isBridgeOriginAllowed()) return;
            if (BuildConfig.IS_TV) {
                JSONObject result = new JSONObject();
                try {
                    result.put("devices", new JSONArray()).put("error", getString(R.string.error_tv_dlna_unsupported));
                } catch (Exception ignored) {
                }
                callPage("onDevices", result);
                return;
            }
            if (!ensureDlnaReady()) return;
            final DlnaClient client;
            final ExecutorService exec;
            synchronized (dlnaInitLock) {
                client = dlna;
                exec = discoverExecutor;
            }
            if (client == null || exec == null) return;
            int generation = discoverGeneration.incrementAndGet();
            synchronized (discoverLock) {
                if (activeDiscover != null) {
                    activeDiscover.cancel(true);
                    activeDiscover = null;
                }
                try {
                    activeDiscover = exec.submit(() -> {
                        if (generation != discoverGeneration.get() || Thread.currentThread().isInterrupted()) return;
                        JSONObject result = new JSONObject();
                        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                        WifiManager.MulticastLock lock = wifi == null ? null : wifi.createMulticastLock("libretv-dlna");
                        try {
                            if (lock != null) {
                                lock.setReferenceCounted(false);
                                lock.acquire();
                            }
                            List<DlnaClient.Device> devices = client.search(4000,
                                    () -> generation != discoverGeneration.get() || Thread.currentThread().isInterrupted());
                            if (generation != discoverGeneration.get() || Thread.currentThread().isInterrupted()) return;
                            JSONArray list = new JSONArray();
                            for (DlnaClient.Device device : devices) {
                                list.put(new JSONObject().put("id", device.id).put("name", device.name).put("model", device.model));
                            }
                            result.put("devices", list);
                        } catch (Exception e) {
                            if (generation != discoverGeneration.get() || Thread.currentThread().isInterrupted()) return;
                            try {
                                result.put("devices", new JSONArray()).put("error", getString(R.string.error_dlna_discover_failed, formatExceptionMessage(e)));
                            } catch (Exception ignored) {
                            }
                        } finally {
                            if (lock != null && lock.isHeld()) lock.release();
                        }
                        if (generation == discoverGeneration.get() && !Thread.currentThread().isInterrupted()) {
                            callPage("onDevices", result);
                        }
                    });
                } catch (RejectedExecutionException ignored) {
                }
            }
        }

        /** 投屏（兼容旧版 5 参数签名）；结果回调 LibreTVCast.onResult({ action, deviceId, ok, error }) */
        @JavascriptInterface
        public void control(String deviceId, String action, String url, String title, double seconds) {
            dispatchControl(deviceId, action, url, title, seconds, null);
        }

        /** 投屏（带请求序号）；结果回调 LibreTVCast.onResult({ action, deviceId, seq, ok, error }) */
        @JavascriptInterface
        public void control(String deviceId, String action, String url, String title, double seconds, int seq) {
            dispatchControl(deviceId, action, url, title, seconds, seq);
        }

        private JSONObject baseResult(String deviceId, String action, Integer seq) {
            JSONObject result = new JSONObject();
            try {
                result.put("action", action == null ? "" : action);
                result.put("deviceId", deviceId == null ? "" : deviceId);
                if (seq != null) result.put("seq", seq.intValue());
            } catch (Exception ignored) {
            }
            return result;
        }

        private void dispatchControl(String deviceId, String action, String url, String title, double seconds, Integer seq) {
            if (!isBridgeOriginAllowed()) return;
            if (BuildConfig.IS_TV) {
                JSONObject result = baseResult(deviceId, action, seq);
                try {
                    result.put("ok", false).put("error", getString(R.string.error_tv_dlna_unsupported));
                } catch (Exception ignored) {
                }
                callPage("onResult", result);
                return;
            }
            if (!ensureDlnaReady()) return;
            final DlnaClient client;
            final ExecutorService executor;
            final long order;
            String safeDeviceId = deviceId == null ? "" : deviceId;
            String safeAction = action == null ? "" : action;
            synchronized (dlnaInitLock) {
                client = dlna;
                executor = "stop".equals(safeAction) ? stopExecutor : controlExecutor;
                if (client == null || executor == null) return;
                order = client.beginControl(safeDeviceId);
                latestDeviceOrder.put(safeDeviceId, order);
            }
            try {
                executor.execute(() -> {
                    JSONObject result = baseResult(safeDeviceId, safeAction, seq);
                    try {
                        Long latest = latestDeviceOrder.get(safeDeviceId);
                        if (latest != null && order < latest) {
                            result.put("ok", false).put("error", "cancelled");
                            callPage("onResult", result);
                            return;
                        }
                        DlnaClient.Device device = client.find(safeDeviceId);
                        if (device == null) throw new IllegalStateException(getString(R.string.error_dlna_device_not_found));
                        boolean completed;
                        switch (safeAction) {
                            case "play": completed = client.play(device, url, title, seconds, order); break;
                            case "pause": completed = client.pause(device, order); break;
                            case "resume": completed = client.resume(device, order); break;
                            case "stop": completed = client.stop(device, order); break;
                            case "seek": completed = client.seek(device, seconds, order); break;
                            default: throw new IllegalArgumentException(getString(R.string.error_dlna_unknown_action, safeAction));
                        }
                        if (!completed) {
                            result.put("ok", false).put("error", "cancelled");
                        } else {
                            result.put("ok", true);
                        }
                    } catch (Exception e) {
                        try {
                            result.put("ok", false).put("error", formatExceptionMessage(e));
                        } catch (Exception ignored) {
                        }
                    }
                    callPage("onResult", result);
                });
            } catch (RejectedExecutionException ignored) {
            }
        }
    }
}
