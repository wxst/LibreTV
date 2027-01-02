# Changelog

All notable changes to this maintained LibreTV fork are documented here.

## 1.10.15 - 2027-01-02

### 修复与优化

- **子路径部署全链路适配与 PWA/路由收口（`js/config.js`、`js/api.js`、`js/password.js`、`js/index-page.js`、`js/douban.js`、`js/ui.js`、`js/config-manager.js`、`js/version-check.js`、`js/diagnostics.js`、`js/android-app.js`、`js/watch.js`、`js/player.js`、`js/quick-play.js`、`js/player-download.js`、`js/player-enhancements.js`、`js/app-cast.js`、`js/pwa-register.js`、`service-worker.js`、`manifest.json`、`offline.html`、`about.html`、`diagnostics.html`、`index.html`、`player.html`）**：新增 `SourceUtils.getAppBasePath()` 与 `SourceUtils.resolveAppPath()` 统一解析根路径与子路径部署（兼容 `/index.html`、`/player.html`、`/watch`、`/watch/`、`/s=...`、`/libretv/` 等），同步支持 `PROXY_URL`、`parseProxyUrl`、`isSameOriginAuthUrl` 与子路径 `/proxy/` 前缀校验（避免重复包裹）；`manifest.json` 改用相对路径 `./`，`service-worker.js` 按注册 scope 动态派生 `APP_SHELL_ASSETS` 与路由相对路径并保留 `VERSIONED_APP_ASSETS`；`pwa-register.js` 与 `offline.html` 剥离 `/watch/` 后缀并改用子路径 SW/首页链接，各子页顶部返回链接改用 `./`；`android-app.js`、`config-manager.js`、`ui.js`、`douban.js`、`index-page.js`、`password.js`、`version-check.js`、`diagnostics.js`、`watch.js` 与 `player.js`/`quick-play.js` 全量对齐子路径 API、鉴权、`/s=` 路由、`VERSION.txt` 及历史记录跳转。
- **首页键盘/表单/诊断与离线页 UX 增强（`js/app.js`、`js/douban-filter.js`、`js/diagnostics.js`、`diagnostics.html`、`offline.html`）**：新增 `/` 与 `Cmd/Ctrl+K` 搜索快捷键并在 `#settingsPanel`、`#historyPanel` 抽屉或模态框打开时屏蔽触发；补齐 `#configUrl` 与 `#addCustomApiForm` 回车提交（新增 `#customApiFormActions` 容器）并复用 `fetchVodDetail` 加载详情；`douban-filter.js` 选中标签自动 `scrollIntoView`（带降级回退）；`diagnostics.html`/`js/diagnostics.js` 新增「复制脱敏诊断摘要」（`buildDiagnosticsSummary`/`copyDiagnosticsSummary`，不泄漏密钥/Token/Cookie/认证 URL）；`offline.html` 监听 `online`/`offline` 状态变化更新提示条。
- **播放器手势、历史、快捷键、弹幕与安全去重（`js/mobile-fullscreen.js`、`js/player.js`、`js/player-enhancements.js`、`js/player-stats.js`、`js/danmaku.js`、`js/app.js`、`js/modal-accessibility.js`、`js/onboarding.js`、`js/ios-install.js`、`js/source-health.js`、`scripts/smoke-*.mjs`、`test/*`）**：`mobile-fullscreen.js` 拖动进度条期间 `input` 仅更新预览时间并在 `timeupdate` 保持预览值、`change` 提交跳转、`cancel` 复原状态；`player.js` 在 `video:ended` 清除 `?position=`、`pagehide`/`visibilitychange` 刷新播放历史、补齐 `copyLinks()` 降级回退与暂停态长按 `ArrowRight` 连发，统一 `PlayerEnhancements.formatMediaTime()`（支持 `h:mm:ss`）以及 `buildPlaybackRateControl`/`findCurrentHistoryIndex`/`getSourceDisplayName`；`danmaku.js` `mgtvEpisodes()` 支持最多 4 页翻页去重并在部分分片失败时不污染缓存；全站复用 `SourceUtils.isElementVisible()`、`SourceUtils.linkSignals()`、`window.isUiAuthBlocked()` 与 `updateJsonStorageEntry()` 消除重复逻辑；精简 `scripts/smoke-experience.mjs`、`scripts/smoke-quick-play.mjs` 与历史测试中的 `rawHttpRequest`/迁移版本读取样板。
- **回归测试（`test/v11015-web-subpath-ux.test.mjs`、`test/v11015-player-subpath-ux.test.mjs`）**：新增 Web 与播放器子路径/UX/去重回归测试套件，校验 6 个 HTML 页面零顶层词法重声明、子路径 PWA/代理/路由、抽屉快捷键守卫、脱敏诊断摘要、进度条拖动语义与芒果弹幕翻页去重。

## 1.10.14 - 2027-01-02

### 修复与优化

- **Android 原生生命周期、更新竞态、弹窗管理与构建签名加固（`android/app/build.gradle`、`MainActivity.java`、`AppUpdater.java`、`res/values*/styles.xml`）**：Phone 端新增 `resetKeepScreenOn()` 在 `onPageStarted`/`openSite`/`showSetup`/`onRenderProcessGone` 清理 `FLAG_KEEP_SCREEN_ON`（TV 保持常亮）；`UpdateTaskCoordinator.tryBeginCheck(manual)` 阻止并发更新检查静默抢占并在全部退出路径清理活动任务；全屏返回键优先询问 `window.LibreTVBack()` 再回退 `exitFullscreen()`，切站/配置/崩溃/销毁统一执行 `exitFullscreen()` 与 `clearFileCallback()`，并通过 `startTracking()` + `onKeyUp` 避免 `KEYCODE_BACK` 与 API 33+ `OnBackInvokedCallback` 双触发；新增 `ManagedDialog` / `showManagedDialog` / `dismissManagedSlot` 统一 6 处弹窗槽位，守卫 `isFinishing()`/`isDestroyed()` 并在 `dismiss()` 抛异常时仍同步一次结算 `JsResult`；`onReceivedSslError` 无条件调用 `handler.cancel()` 并限定当前/已配置站点提示；优化 TV 直写 Downloads 导出、配置页交互、API 28–29 `DisplayCutout` 适配（`values-v28/styles.xml` `shortEdges`）及旧 `LEGACY_PENDING_INSTALL_KEYS` 一次性清理；`AppUpdater.java` 复用 `MainActivity.hasControlChars()` 并移除冗余 `isSameSite` 检查；`android/app/build.gradle` 改用 `rootProject.file`/`layout.buildDirectory`、先解码并注册 `TempKeystoreCleanupService`、临时密钥限定 `0600` 权限并在失败时即刻删除。
- **DLNA 并发切播竞态修复（`DlnaClient.java`）**：移除冗余 `dlnaDeviceLocks`/`controlOrder`，改为同步按设备 `beginControl()` 与按设备 `pendingSeeks` 映射表，确保 `stop(tvA)` 仅中止目标设备 `play(tvA)` 而不影响其他设备的初始 seek。
- **更新清单单遍校验与切换站点弹窗体验（`scripts/sync-android-update.mjs`、`js/android-app.js`）**：`sync-android-update.mjs` 增加读前 `statSync` 的 `MAX_APK_BYTES` 门禁，合并为单次读取/单次 EOCD 解析（保留 ZIP64/AXML/APK Sig Block 42 校验），并将 `MAX_NOTES_LENGTH` 收紧至 `500` 对齐 `AppUpdater.java`；`js/android-app.js` 用带无障碍支持的 `#messageBoxModal` 替换 `changeSite` 原生 `window.confirm`（接入 `ui.js`/`modal-accessibility.js`/`tv-mode.js` 焦点与 `LibreTVBack` 关闭链路，并保留 `window.confirm` 降级回退）。
- **回归测试（`DlnaClientTest.java`、`MainActivityBridgeTest.java`、`test/v11011-android-sync.test.mjs`、`test/v11014-android-sync-ux.test.mjs`）**：补齐 DLNA 跨设备并发、弹窗销毁/异常结算、APK 单遍校验与切换站点弹窗测试。
- **发布 Android Phone/TV 壳 `1.2.8`（`versionCode 13`）签名 APK**：使用官方发布签名证书（SHA-256 `17af9ca2...1ea7d9`）重新构建并更新 `download/LibreTV.apk`（`131940` B，`1.2.8`，SHA-256 `74d9de93...999ad3`）与 `download/LibreTV-TV.apk`（`140644` B，`1.2.8-tv`，SHA-256 `38c51f44...1c2ced`），同步生成 `download/android-update.json`。

## 1.10.13 - 2027-01-02

### 修复与优化

- **服务端、独立 API、豆瓣与 Cloudflare 代理安全/RTT 修复（`server.mjs`、`server-api/*`、`functions/*`）**：`sendNotFound()` 默认附带 `Cache-Control: no-store`，CF `_middleware.js` / `api/auth/[[action]].js` 消除 `STEALTH_MODE=1` 下未知 `/api/auth/*` 的 JSON/纯文本 `404` 差异；`standalone.mjs` 仅在隐身模式拦截 `/js/hls-ad-filter.js` 并与 `node-api-adapter.mjs` 统一纯文本 `404`；`server.mjs` 复用 `isNullBodyStatus` 正确结束 `204`/`205`/`304` 响应、`isSearchRoute` 严格解码拦截异常 `%`/斜杠/`..`、`serveStaticFile` 避免失败降级 `404` 泄漏编码/缓存头；`catalog.mjs` 的 `findEpisode()` 识别零填充/括号与 `上/中/下/前/后` 分部限定词、`matchesEarlyHit()` 尊重 `kind`/`year`、`getItem()` 优先复用 `ac=videolist` 完整缓存记录；`server-api/http-utils.mjs` 与 `runtime-policy.mjs` 抽离零 `node:*` 共享工具（`waitRetryBackoff` 无 `.unref()`、`createTimeoutError`、`isJsonContentType`、`isValidProbeRange`、`sanitizeUrlForLog`、`MIN_API_KEY_LENGTH`），CF 代理 `DEBUG=true` 日志脱敏并清理冗余 `resolveKvCacheTtl()` 调用；`node-fetch.mjs` 安全捕获非法 `%` 代理认证信息，`proxy-headers.mjs` 归一化带空格 `s-maxage` 并夹紧超大 `max-age`；`douban.mjs` `filterPlayableWithBudget()` 凑满配额即止（不误标 `partial: true`）且单项超时不中断剩余预算；`stream.mjs` 增加按 `fetchText` 隔离的短期字节上限（4 MiB / 64 条 / 25s）播放列表缓存；`api.mjs` 共享 `/play?id=` 探测总预算，并为 `/similar?title=` 与 `/info?title=` 多重精确匹配返回 `409 needs_choice`。
- **首页、鉴权、豆瓣、源健康、诊断与 TV 导航修复（`js/password.js`、`js/ui.js`、`js/app.js`、`js/api.js`、`js/search.js`、`js/douban.js`、`js/source-*.js`、`js/diagnostics.js`、`js/version-check.js`、`js/config*.js`、`js/android-app.js`、`js/tv-mode.js`、`css/styles.css`、`css/modals.css`、`css/tailwind.css`）**：未认证分支统一执行 `clearSensitiveViews({ keepPasswordModal: true })` 并联动中止源健康/可用性探测与清空搜索状态（`resetSearchState()`），`renderWatchLater()`/`renderContinueWatching()` 增加鉴权门禁；`source-health.js`、`source-availability.js` 与 `diagnostics.js` 在 `401`/会话失效时立即中止并通知过期处理；`addToViewingHistory()` 切换集数时重置旧 `playbackPosition`；新增 `SourceUtils.buildVodApiUrl()` 正确合并自定义源查询参数并保留 `#hash`，`saveCustomApi()` 去除多余尾斜杠；`android-app.js` 手动检查更新时置位 `AUTO_CHECK_KEY` 防并发自动检查；`version-check.js` 在 `/api/auth/status` 异常时跳过远端版本请求；黄色过滤联动过滤并重渲染自动驾驶与基准测速提示、豆瓣成人推荐保留多源并发与中止传递、海报回填恢复错误/代理回退并清 `object-contain`、`resetTagsToDefault()` 收起筛选栏；提升 `#toast` 至 `z-index: 10020`（高于 `#passwordModal` 的 `10010`）并重建 `css/tailwind.css` 移除失效 `.z-\[80\]`、`exportConfig()` 异常保护与 `application/json` MIME、`hookInput()` 保留 bfcache 文本、`diagnostics.js` 首包嗅探扩至 `4096 B`、`playFromHistory` 防嵌套 `watch.html`、`config-manager.js` 校验 `episodeIndex >= 0`、`keydown` 忽略 IME 组合态、未排序源置末尾；`tv-mode.js` 对接 `AppCast.closePanel()`、快捷帮助关闭与免责弹窗回调；将 `.speed-indicator` 从 `css/modals.css` 迁入 `css/player.css`。
- **播放器、投屏、`QuickPlay`、弹幕与下载修复（`js/player.js`、`js/quick-play.js`、`js/cast-receiver.js`、`js/app-cast.js`、`js/danmaku*.js`、`js/player-download.js`、`js/player-recommendations.js`、`css/player.css`）**：`player.js`/`cast-receiver.js`/`quick-play.js` 遇同源 `401` 立即 `hls.stopLoad()` 或中止重试；`cast-receiver.js` 自动起播成功后恢复 `3s` 覆盖层淡出；`QuickPlay.resolveSwitchIndex()` 为两条快返回路径补 `playable()` 门禁，允许缺年份候选、仅对真实播放尝试递增重试并及时清 `episodeResolve`；`retryInterruptedPlayback()` 收敛 `loadedmetadata` 监听清理与 `clampPlaybackPosition()` 夹紧；`ArrowRight` `keyup` 补齐模态框守卫并在 `playEpisode`/`initPlayer` 终止残留 `stopArrowBoost()`；`pagehide` 调用 `LibreTVCast.keepScreenOn(false)` 释放屏幕常亮锁；`danmaku-panel.js`/`app-cast.js`/下载菜单补齐焦点保存归还、监听清理及 `Escape` 关闭，暴露 `window.AppCast.closePanel`；`restoreSound()` 避开可见模态/面板；直链下载保留真实扩展名；修正 `currentVideoTitle`、按 URL 类型设置原生投屏 MIME、解包嵌套 `player.html` 时回写 `url` 参数、`goBack()` 改用 `safeReturnPageUrl`、`doubanPoster()` 解耦调用方 `AbortSignal`、`loadQiyi()` 检查 `response.ok`、修正 `css/player.css` `body`/`html` 双倍顶部内边距并迁入 `.speed-indicator`。
- **运维脚本、模板与文档对齐（`scripts/*`、`.github/ISSUE_TEMPLATE/*`、`CONTRIBUTING.md`）**：`smoke-browser.mjs` 将 `/manifest.json` 与 `/service-worker.js` 检查移至登录后（适配 `STEALTH_MODE=1`）；`install-api.sh` 将 `switch_app_link` 延后至 `systemctl restart libretv-api` 之前以防配置失败留下坏链接；`evaluate-sources.mjs` 改用 `fileURLToPath` 对齐 `node >=20`；`deploy-vps.sh` 用 `EXIT` trap 清理临时文件并在覆盖非 `127.0.0.1` `HOST` 前输出告警；Issue 模板与 `CONTRIBUTING.md` 将旧平台描述替换为受支持的部署平台。
- **回归测试（`test/v11013-*.test.mjs`）**：新增服务端安全/RTT、Web 鉴权/UX、播放器/投屏/快捷播放与运维/环境变量漂移（`ALLOWED_KEYS`）4 套回归测试。

## 1.10.12 - 2027-01-02

### 修复与优化

- **服务端、点播 API、豆瓣、海报与 Cloudflare 代理抛光（`P2-06`、`server.mjs`、`server-api/*`、`functions/proxy/[[path]].js`）**：`/playlist` 响应头改用 `M3U8_CONTENT_TYPE`（含 `; charset=utf-8`）；`loadPlaylist` 增加 `5s` 全链路总预算（单跳随剩余预算夹紧并归一化 `TimeoutError`），`firstPlayable` 设 `6s` 上限且首批全超时提前降级，显式 `id` 直链 MP4 等视频文件快路径跳过 `12s` 跨站搜索；`poster.mjs` 2 个源站候选改 `Promise.any` 并发竞速（胜出即 `abort` 另一路）；`douban.mjs` `getSimilar`/标题解析复用 `inferDoubanKind`（保留纪录片/动漫/综艺）、`KIND_REGIONS.纪录片` 对齐 `REGIONS.movie`、`getSubjectInfo` `actors` 回退 `base.actors`、`playable=1` 小数评分区间批内降序且不跨页重排、`fetchSubjectSuggestFailOpen` 合并为 `fetchDoubanJson`（10 分钟缓存、并发合并、空 `[]` 不缓存）；`docs.mjs` 补齐无参路由 `400` 与 `Error` 扩展字段；`functions/proxy/[[path]].js` 透传非 `401`/`407` 的 4xx（`no-store`/HTML 中性化/安全头/不入 KV）并对幂等 `GET`/`HEAD` `502`/`503`/`504` 允许单次短退避重试（无 `.unref()` 防 Node 22 事件循环提前排空）；`server.mjs` `serveStaticFile` 未压缩分支实现 `Accept-Ranges: bytes` 与单段 `Range`（`206`/`416`、`If-Range` 校验、多段回退 `200`、兼容 `STEALTH_MODE=1`）。
- **播放器、投屏、弹幕、下载与移动端 UX（`P2-17`–`P2-28`、`player.html`、`cast.html`、`css/player.css`、`js/player*.js`、`js/app-cast.js`、`js/cast-receiver.js`、`js/danmaku.js`、`js/quick-play.js`、`js/mobile-fullscreen.js`、`js/watch.js`）**：`app-cast.js` 挂载锚点改为 `#playerStage || #playerContainer` 之后、补齐 `Escape`/`Tab`/冲突键 `stopPropagation`/焦点管理并收紧 `isControlSignatureError`；`cast-receiver.js` 同源 401 校验、HLS `canplay` seek 兜底及稳定播放 `3s` 后淡出状态与标题覆盖层；`player.js` / `player-enhancements.js` / `player-stats.js` 统一检测可见模态与浮层、补齐选集抽屉与帮助面板焦点管理、随恢复/`FRAG_LOADED` 清零 `_notFoundRetries`、非 WebKit 切直链 MP4 清理残余清晰度菜单、换源弹窗遵循黄色过滤并保留缺年份候选（标「年份未知」）与统一自定义源名、当前行优先显示已缓存集数、`pagehide` 补 `saveCurrentProgress()`、暂停态按 `→` 直接 `5s` 快进，并清理未读顶层 `selectedAPIs`/`customAPIs`、`savedPosition` 及首页专属 `modalIds`；`quick-play.js` 过滤无效地址保原集数索引；`danmaku.js` 首窗空保留回退 `best`、失败分片退避与 `LAZY_RETRY_MAX=3` 上限、非综艺芒果剧跳过 `variety/showlist`、`appendLazyItems` 改 `push` 且切换档位清旧缓存；`player-download.js` 修正跨域直链 MP4 提示、增加 `cancelling` 态防取消收尾重开面板并引入 `48 MB` 预读字节预算；`css/player.css` 隐藏态 `pointer-events: none` 与死样式清理、收敛重叠加载 spinner；`mobile-fullscreen.js` 点选集关闭 `art.setting`；`watch.js` 兼容子路径并在 `DOMContentLoaded` 更新 `#manual-redirect.href`。
- **首页、搜索、豆瓣、源健康、A11y 与前端瘦身（`P2-07`、`P2-09`、`P2-11`–`P2-16`、`index.html`、`diagnostics.html`、`css/styles.css`、`css/theme.css`、`js/app.js`、`js/ui.js`、`js/douban.js`、`js/source-*.js`、`js/password.js`、`js/search-filter.js`、`js/config-manager.js`、`js/config.js`、`js/tv-mode.js`、`js/pwa-register.js`、`js/modal-accessibility.js`）**：`remapCustomSourceStorage` 重算 `sourceHealthReport.summary` 并清理 `sourceAvailabilityV1` 中 `custom_*` 键，`saveCustomApi` 无条件刷新计数并在 URL/detail 变更清旧缓存；`clearLocalStorage` 禁确认/取消防双击重入并复用 `showImportReloadCountdown`（`3s` 倒计时且全关闭途径/遮罩/Esc 清定时器）；`checkMovieSource` 传 `{ maxPages: 1, signal }` 并对齐成人属性，`selectMovieSource` 局部更新 `#movieDetailBody` 不销毁 `#movieSourcePanel`；搜索历史/结果卡片拆离嵌套交互元素并补齐 `#searchArea` `focusout`、`#toast` 与通知区 `aria-live`、按钮 `aria-label` 与豆瓣切换 `aria-pressed`；`tv-mode.js` 放行 `textarea` 上下键与返回关更新横幅；`password.js` 抽 `forceHidePanel` 同步 `inert`；`search-filter.js` `kindOf` 先匹配 `/剧场版/ -> '电影'`；`config-manager.js` 加强 `sourceHealthReport.sources` 与 `customAPIs` 主机名校验；`douban.js` 列表重置清空 `SourceAvailability` 队列、`deleteTag` 筛选态不误重载、错误占位补 `[data-douban-retry]` 且「换一批」重置 `pageStart = 0`；清搜回焦 `#searchInput`、搜索归并记录失败封面（`WeakMap`）防多源替换乒乓回退、续看空集数显示 `第 N 集`、PWA 更新条样式并入 `css/theme.css`；统一 `SourceUtils.getSourceName`/`createStorageFlusher`/`isAuthReadyForApp`/`isElementVisible` 并清理 `css/styles.css` 重复规则。
- **脚本、Docker、CI 与文档对齐（`P2-39`、`P2-40`、`scripts/*`、`docker-entrypoint.sh`、`docker-compose.yml`、`.github/workflows/ci.yml`、`README.md`、`CONTRIBUTING.md`）**：新增 `scripts/smoke-helpers.mjs` 收敛 Chromium 启动/迁移版本读取/登录样板并取消硬编码 `/usr/bin/chromium`；`smoke-browser.mjs` 复用项目/全局 `playwright`（移除浮动 `npx`）并支持登录与 `pageerror`/关键 DOM 断言；`deploy-api.sh` 工作区脏告警、`bump-version.mjs --help` 补充安卓校验提示、`evaluate-sources.mjs` 显式缺值报错；`docker-entrypoint.sh` 改用镜像 Node 22 `new URL(...)` 解析代理 URL（保持 `0600`、协议白名单 `http|socks4|socks5`、注入防护与零密钥回显）；`docker-compose.yml` 补充 `SESSION_SECRET`/`STEALTH_MODE` 注释模板；CI 改为 `find js -type f -name '*.js' | sort`；`README.md`（修正 `REQUEST_TIMEOUT=8000` 并补齐环境变量与升级说明）和 `CONTRIBUTING.md` 对齐 CI 检查清单。
- **回归测试（`test/v11012-*.test.mjs`）**：新增服务端/API/CF 代理、播放器/投屏/弹幕/下载、首页/搜索/豆瓣/A11y 与 Docker/脚本 4 套回归测试。

## 1.10.11 - 2027-01-02

### 修复与优化

- **Android 子路径更新、失败缓存清理与过期状态解锁（`P1-10`/`P1-11`/`P1-12`，`AppUpdater.java`、`MainActivity.java`、`js/android-app.js`）**：`AppUpdater.resolveApkUrl()` 将 `/download/` 优先挂载到 `baseDirPath`（对齐 `js/android-app.js` 并拦截 `..`/`\`/`%2e`/`%2f`/`%5c`/query/fragment/多级路径与跨站 URL）；错误收尾清零 `latestAvailableUpdate` 而取消或 `installing` 分支保留缓存支持零重下重装；新增零 `org.json` 依赖的 `PendingInstallState`（`pending_install_v2` 兼容迁移并清理旧 10 键）及 `classifyPendingInstall()`，区分 TTL 过期（解锁 UI 并回推 `available`）与已升级/换站（静默清除）。
- **WebView 外链/重定向拦截、返回键超时与渲染进程崩溃恢复（`P1-13`/`P1-14`，`MainActivity.java`）**：`SiteClient.shouldOverrideUrlLoading()` 仅放行 `http`/`https` 与非重定向 `mailto` + `CATEGORY_BROWSABLE`，拦截子框架跨源拉起，主框架跨源重定向及 `http→https`/`www` 升级弹单实例 `showSiteRedirectDialog`（防叠窗与 Activity 销毁守卫），`ActivityNotFoundException` 按加载状态降级弹窗或 Toast；返回键 JS 超时/异常安全兜底 `canGoBack() ? goBack() : finish()`；API 26+ `onRenderProcessGone()` 先拆离销毁旧 WebView，后台延迟至 `onResume` 恢复，前台 10s 崩溃窗口防死循环并切 `showRenderGoneDialog`。
- **安全区、预测返回、桥接转义、DLNA 并发与安全加固（`P2-29`–`P2-34`，`AndroidManifest.xml`、`ApkUpdateProvider.java`、`DlnaClient.java`、`MainActivity.java`、`strings.xml`）**：非全屏消费 insets 修复 Android 15 双倍安全区；对称注册/注销 API 33+ `OnBackInvokedCallback`，TV Manifest 补齐 `allowBackup="false"` 与 `keyboard|navigation`；`callUpdatePage`/`callPage` 转义 `\u2028`/`\u2029`；`normalizeSiteUrl` 裁 `/index.html` 且保留其他 `.html`；关闭 `setAllowFileAccess`/`setAllowContentAccess`、未知来源授权无 URI 降级并清理旧 `.part`；DLNA 统一锁序防死锁、per-device 串行 + generation/order 复验、单遍 XML 数字实体反转义、拒空/非 LAN `controlURL`、`Double.isFinite` `clock()` 及 `finally { disconnect(); }`。
- **Android/TV UX 体验优化与瘦身（`MainActivity.java`、`js/android-app.js`）**：`showSetup` 改用 `ScrollView` 并支持取消返回；TV 弹窗高对比度焦点、`js/android-app.js` TV 焦点停靠 `.android-app-update-box`（`tabindex="-1"`）并在重启用后回焦检查按钮；全屏禁底聚焦、`onResume` 重施沉浸态与 `KEYCODE_ESCAPE`；TV 无选择器导入 Toast、`MediaStore.Downloads` 导出、隐身 `404`/`401`/`403` 提示、TV 懒初始化 DLNA 并抽取 `runBusyUpdateTask`。
- **APK 签名块与清单严格校验及测试同步（`P2-35`，`scripts/sync-android-update.mjs`、`test/v11011-android-sync.test.mjs`、`test/v1108-android-update-ui-ci.test.mjs`）**：基于纯 `node:crypto/fs/path/url/zlib` 新增 `inspectApkSigningBlock` + `readApkManifestMetadata` 深度校验；新增 `test/v11011-android-sync.test.mjs` 并补齐 `ApkUpdateProviderTest`/`AppUpdaterTest`/`DlnaClientTest`/`MainActivityBridgeTest`/`MainActivityUrlTest` 回归用例；将 `test/v1108-android-update-ui-ci.test.mjs` 的实仓 APK 版本断言改为动态对齐 `android/app/build.gradle` 与 `download/android-update.json`。
- **发布 Android Phone/TV 壳 `1.2.7`（`versionCode 12`）签名 APK**：使用官方发布签名证书（SHA-256 `17af9ca2...1ea7d9`）重新构建并更新 `download/LibreTV.apk`（`128920` B，`1.2.7`，SHA-256 `e49ff4f6...177824`）与 `download/LibreTV-TV.apk`（`137512` B，`1.2.7-tv`，SHA-256 `4d6221da...13b2cc`），同步生成 `download/android-update.json`。

## 1.10.10 - 2027-01-02

### 修复与优化

- **隐身模式跨运行时闭环与代理边界加固（`P1-01`/`P2-05`，`server-api/runtime-policy.mjs`、`server-api/hls-rewrite.mjs`、`server-api/proxy-headers.mjs`、`server-api/standalone.mjs`、`functions/*`）**：新增零 `node:*` 依赖的共享策略与辅助模块；`functions/_middleware.js` 全覆盖 `/VERSION.txt`、`/manifest.json`、`/service-worker.js`、`/about(.html)`、`/cast(.html)`、`/watch(.html)`、`/offline(.html)`、`/player(.html)`、`/diagnostics(.html)`、`/s=<q>` 与 `/download/*`（未登录 `404` + `no-store`，已登录剥离条件头返 `private, no-store`）；`api/auth` 补齐 `stealth: true`、未登录 `logout` 不发 `Set-Cookie` 与中性错误文案；`api/v1` 在 `onRequestOptions` 及 `OPTIONS` 前拦截 `stealthMode && apiKey.length < 16`；`functions/proxy` 无 `CORS_ORIGIN` 时将未登录非 `GET/HEAD` 收口 `404`，统一 144 B 前缀嗅探（伪 M3U8 首块 `502` 取消流）及 `limitStreamBytes` 精确 `2 MiB` 边界即时取消；`standalone.mjs` 透传 `STEALTH_MODE` 与中性文案。
- **HLS 去广告误删、隐式 ByteRange 与多 `KEYFORMAT` 回切修复（`P1-02`/`P2-01`/`P2-02`，`js/hls-ad-filter.js`）**：豁免同目录共享前后缀递增编号分片（如 `seg0.ts..seg1019.ts`、`%03d` 溢出），保留对固定零填充短广告与跨站广告的识别；预扫描追踪隐式 `#EXT-X-BYTERANGE` 偏移，删片或非紧邻时补写 `@origOffset`，无法推导时保守返回原清单（`unchanged`）；移除死分支并抽取 `syncEmittedKeys()` 修复多 `KEYFORMAT` 切换回明文/单格式时漏发 `METHOD=NONE`。
- **服务端反代源头、鉴权状态码与 API 容错/冷切集对齐（`P1-03`/`P1-04`/`P2-03`/`P2-04`，`server.mjs`、`server-api/node-api-adapter.mjs`、`server-api/douban.mjs`、`server-api/catalog.mjs`、`server-api/api.mjs`）**：`server.mjs` 在 `TRUST_PROXY=auto/1/private` 且上游 `Host` 为内部地址时采纳 `X-Forwarded-Host`，非内部公网 `Host` 与公网 IP 仍优先于伪造 `XFH`；`node-api-adapter.mjs` 将非 ASCII `Authorization`/`X-API-Key` 交由鉴权层返回 `401` 而非 `405`；`douban.mjs` 在 `/api/v1/browse?playable=1` 遇超时/中止/`upstream_unavailable` 时返回 `null` 并标记 `partial: true`；`catalog.mjs` `episodeNumber` 剔除分辨率词，`api.mjs` `/play` 支持 `fallback_episode` 在冷缓存换线时精确对齐分集。
- **鉴权清屏层级、豆瓣隐藏态与源健康调度加固（`P1-05`/`P1-06`/`P1-07`/`P1-08`/`P2-10`，`js/password.js`、`js/douban.js`、`js/source-health.js`、`css/*`、`index.html`、`player.html`、`diagnostics.html`）**：抽取共享 `clearSensitiveViews` 兼容无 `#modal`/`#modalContent` 或 `window.closeModal` 的页面（如诊断页），并将 `#passwordModal` 层级统一为 `10010`（同步 `css/tailwind.css`）；`douban.js` 在 `#doubanArea` 隐藏态清理旧成人卡片与计数；`source-health.js` 阻断未登录探测、遇 `401` 立即中止队列且不覆写旧报告，`scheduleAutomatic` 经 `whenAuthReady` 每会话调度一次，成人源探测统一 `?ac=videolist&pg=1`，且 `benchmarkTargetIds` / `renderBenchmarkNotice`（补 Toast 文本守卫）遵守黄滤开关。
- **快速起播中止拆分、诊断重跑与子路径 APK 下载修复（`P1-09`/`P2-08`/Web `P1-10`/`P2-31`，`js/quick-play.js`、`js/diagnostics.js`、`js/android-app.js`）**：`quick-play.js` 拆分 `discoverController` 与 `detailController` 及 `abortActiveSelection(markStopped)`，在途 `select()` 卡住时切 `manual()` 仍保留 `prepare()` 等待手选候选并新建详情请求，外部 `stop()` 唤醒挂起 Promise 立即退出，`onPlaying()` 仅中止自动发现，回退 `detailFor()` 校验 `outerSignal?.aborted`；`diagnostics.js` 在 4 项状态全部渲染完成后才记录 `lastDiagnosticsAuthKey`，确保 `passwordVerified`/强刷中断重跑完整刷新全部项目，且代理探测校验首 `512 B` 为非 HTML 有效 JSON/`list`；`android-app.js` 重写子路径下载卡链接、支持相对 `download/*.apk` 并补 `credentials: 'same-origin'`。
- **部署/安装/更新脚本加固（`P1-15`/`P2-36`/`P2-37`/`P2-38`，`scripts/deploy-vps.sh`、`scripts/install-api.sh`、`scripts/libretv-update.sh`）**：`deploy-vps.sh` 补齐 6 个受支持环境变量键并仅告警未知键名（不回显值），首页自检放行安全渲染的 `window.__ENV__.PASSWORD_PROTECTED`/`AUTH_MODE` 与无关 64-hex，同时静默拦截未替换模板变量、明文/派生 `PASSWORD_HASH`；`install-api.sh` 记录 `prev_target` 并在重启/`is-active`/`/api/v1/filters` 失败时原子回切，延后旧版本清理并保护当前与回滚版本；`libretv-update.sh` 固定合并 `REMOTE_HEAD` 消除 TOCTOU，`health_check()` 安全解析 IPv6/通配 `HOST`。
- **回归测试**：新增 `test/v11010-server-hls.test.mjs`、`test/v11010-web-player.test.mjs`、`test/v11010-ops-scripts.test.mjs`，并同步 `test/v1109-player-ux.test.mjs`、`test/v1109-web-ops.test.mjs`、`test/v197-player.test.mjs`、`test/v197-web.test.mjs`。

## 1.10.9 - 2027-01-02

### 修复与优化

- **弹幕懒加载增量缓存与防失败/中止污染（`js/danmaku.js`）**：保留 `streamState` 闭包并在芒果/爱奇艺 `loadAround()` 追加分片时为新 `result.raw` 重绑 `incrementalRawMeta`，恢复增量 `thin()` 的 `WeakMap` 缓存；`mgtvEpisodes()`、`fetchQiyiChunks()`（含 404 分支）、`fetchMgtvMinutes()` 与 `pool()` `onEach` 补充 `!signal?.aborted` 与完整成功校验，防止失败或中止请求污染缓存；`parseIqiyiXml()` 复用 `decodeEntities()`。
- **投屏接收端非 HLS 重试、防误静音与精确 Seek（`js/cast-receiver.js`）**：移除 `onLoadedMetadata` 内过早的 `recovery.progress()`，改为仅在非 HLS 收到 `playing` 且 `timeupdate` 相对恢复点/起播基线实际推进 `>0.5s` 后清零重试计数（`applyNonHlsSeek` 同步更新基线，`error`/`retryNonHls` 重置追踪）；`tryStartCastPlayback()` 复用 `PlayerEnhancements.shouldMuteAfterPlayRejection`（保留独立回退 `NotAllowedError` 判断）；`applyNonHlsSeek()` 移除过早 `applied > 0` 标记，保留 `<= 2s` 容差与 `canplay` 兜底。
- **下载器 ByteRange 校验、直链流超时重试与面板内取消确认（`js/player-download.js`）**：`parseByteRange()` 拒绝 `length <= 0` 或非法 `start`；`fetchBytes()` 校验范围参数、`Content-Range` 精确匹配、返回字节长度及预检 `signal?.aborted`；`showSaveFilePicker` 直链 MP4 流写补充 15s 连接超时重试、分块读空闲超时、`finally` 安全 `reader.cancel()` 与中止后跳过 `writer.close()`；移除原生 `confirm()` 改为面板内 `继续下载` / `确认取消？` 二次确认按钮，并在无 `showSaveFilePicker` 的 HLS 内存缓冲下载时提示内存占用风险。
- **源健康请求路由、自定义源隔离与显式空源列表（`js/api.js`、`js/source-health.js`、`js/source-availability.js`）**：`api.js` 标记 `window.__libretvApiFetchInstalled` 且 `handleApiRequest()` 仅在 `source === 'custom'` 时读取自定义源参数；`source-health.js` `fetchApiJson()` 优先经 `fetch()` + 12s `linkSignals` 超时走拦截器（保留旧桩回退），`fetchVodDetail()` 在 `!response.ok` 时解析 JSON `msg` 错误文案；`source-availability.js` `selectedSources()` 保留显式空数组 `[]` 不再回落默认源。
- **播放器手势、快捷键、`QuickPlay` 与画质增强加固（`js/mobile-fullscreen.js`、`js/player.js`、`js/quick-play.js`、`js/video-enhance.js`）**：移动端全屏长按 3x 的 `touchend`/`touchcancel` 改挂 `playerElement` 与 `window` 捕获阶段并与滑动手势互锁防卡死；顶层模态框可见时屏蔽 `handleKeyboardShortcuts()`，`Escape` 补关弹幕面板，`keyup`/`blur` 无条件复位 `arrowBoostRate` 并清理输入框 `arrowHoldTimer`；`QuickPlay` `detailFor()` 透传 `401` 且回退分支将内部 8s 超时转为 `504`（不与外部中止混淆），`prepare()` 遇 `401`/中止/`manual` 即时退出重试同时保留多版本手选失败后展示报错与展开单源按钮继续选源；`setupVideoEnhance()` 同步 ArtPlayer `setting` 勾选状态，`VideoEnhance.isSupported()` 缓存结果并立即调用 `WEBGL_lose_context.loseContext()` 释放探测上下文。
- **播放页历史、换源、性能、统计面板与推荐收敛（`js/player.js`、`js/player-stats.js`、`js/player-recommendations.js`、`player.html`）**：`resetCurrentHistoryProgress()` 对齐 `showIdentifier` 匹配，播放结束先清 `saveHistoryTimer` 且非连播时退出 `fullscreenWeb`，`resolvePlayableEpisodeFromDetail()` 透传 `401`；换源弹窗按 `versionRank` 从同源批次择优并过滤已删 `custom_*` 与未知源；节流 `pruneVideoProgressStorage()`，触屏与低配设备跳过第二套 HLS 进度预览实例，清理死函数 `isLandscapeVideo()`；推荐模块补 `signal?.aborted` / `isConnected` 守卫、封面失败直回占位图并暴露 `abort()`（`pagehide` 触发）；统计面板改进焦点归还可见性检测并复用 DOM 行与 `<canvas>`，`player.html` `#modal` 补点击遮罩调用 `closeModal()`。
- **Web 过滤排序、TV 返回键/抽屉无障碍、首屏就绪与运维脚本（`js/app.js`、`js/password.js`、`js/tv-mode.js`、`js/index-page.js`、`scripts/libretv-update.sh`）**：抽取无副作用 `sortSearchResultsStably()` 在 `search()` 与 `yellowFilterToggle` 切换时统一稳定排序，`saveStringAsFile()` 非原生回退延迟 `1000ms` 调用 `revokeObjectURL()`；`LibreTVBack()` 补关 `.player-stats-panel` 与 `.player-shortcut-help`，`password.js` 与 `tv-mode.js` 抽屉关闭回退分支补齐 `inert`；`index-page.js` `runWhenReady()` 移除固定 `300ms` 延迟改为就绪即执行并短轮询兜底；`scripts/libretv-update.sh` `syntax_check()` 补充校验 `js/customer_site.js`、`js/hls-ad-filter.js`、`js/search-filter.js`、`js/douban-filter.js`，`PORT` 解析对齐 `install-api.sh`（支持前导空白、`export`、引号与端口范围校验）。
- **回归测试**：新增 `test/v1109-danmaku-stream.test.mjs`、`test/v1109-player-ux.test.mjs`、`test/v1109-web-ops.test.mjs`，并同步 `test/v1103-download-cast.test.mjs`（非 HLS 未实际播放推进时第 2 次重试 `2000ms` 退避）与 `test/v1105-android-bridge.test.mjs`（延迟 `revokeObjectURL`）。

## 1.10.8 - 2027-01-02

### 修复与优化

- **Android 应用内更新签名校验、权限恢复与竞态加固（`AppUpdater.java`、`MainActivity.java`）**：兼容 Android 9/10 `GET_SIGNATURES` 回退与单签 APK v3 证书轮换，收紧清单解析（`schema` 溢出、Unicode 转义、大整数与代理项 `notes`）、子路径下载及 `Accept-Encoding: identity`，确保失败/取消时原子替换与 `.part` 清理；引入 `UpdateTaskCoordinator` 统一协调 `updateBusy` / `updateGeneration` / 每任务取消与连接，在 `resumePendingInstallIfNeeded()` 与 `startAppUpdate()` 验签通过后保持 `updateBusy` 跨越 `main.post(...)` 交接窗口，阻断 Android 11 授权重启期间并发自动检查抢占并妥善处理站点变更与投递失败兜底；补齐 `AppUpdaterTest.java` 与 `MainActivityBridgeTest.java` 回归测试。
- **DLNA 发现并发去重与非阻塞校验（`DlnaClient.java`、`DlnaClientTest.java`）**：SSDP/描述拉取阶段改为语法级 `candidateLocationUrl` 预筛避免阻塞 DNS，并发描述设备并保留顺序与去重，在调用描述器前强制校验私有局域网 IPv4 且支持取消中断。
- **更新前端旧壳/隐身站引导、焦点转移与旧 WebView CSS（`js/android-app.js`、`index.html`、`css/theme.css`）**：识别 `<= 1.2.3` 旧壳与隐身站 `1.2.4`，隐藏失效/404 直链按钮并给出系统浏览器或 U 盘覆盖安装中文引导，兼容 `/` 与 `/sub/` 子路径及严格 `safeApkPath`；完善 `installing`/`permission_required`/横幅 `error` 重试与关闭恢复、焦点自动转移与 TV 版文案（移除「投屏」）；在 `css/theme.css` 补齐 `.lt-btn.hidden, .lt-btn[hidden] { display: none; }` 修复旧 WebView 按钮显隐问题，并同步 TV 权限注释与文档。
- **纯 Node AXML APK 校验与 CI `android-update:check` 护栏（`scripts/sync-android-update.mjs`、`.github/workflows/ci.yml`、`README.md`）**：基于 `node:zlib` 零外部依赖解析 APK 内嵌 `AndroidManifest.xml`（支持 STORE/DEFLATE 与 UTF-16LE/UTF-8），强制校验 `package`/`versionCode`/`versionName` 与 `android/app/build.gradle` 一致，修复 CLI 缺值报错与无效日期报告；在 CI `version:check` 后接入 `npm run android-update:check` 并新增 `test/v1108-android-update-ui-ci.test.mjs`。
- **发布 Android Phone/TV 壳 `1.2.6`（`versionCode 11`）签名 APK**：使用官方发布签名证书（SHA-256 `17af9ca2...1ea7d9`）编译更新 `download/LibreTV.apk`（`120460` B，`1.2.6`）与 `download/LibreTV-TV.apk`（`129340` B，`1.2.6-tv`），同步生成 `download/android-update.json` 并放宽 `test/v1106-android-updater.test.mjs` 版本基线断言（由 `test/v1108-android-update-ui-ci.test.mjs` 锁定 `1.2.6` / `11`）。

## 1.10.7 - 2027-01-02

### 修复与优化

- **HLS 去广告 fMP4 `#EXT-X-MAP`/`#EXT-X-KEY` 与外部 CDN `/proxy/` 修复（`js/hls-ad-filter.js`）**：将 `#EXT-X-MAP` 移出 `SEGMENT_TAG` 并新增 `PLAYLIST_STATE_TAG`，禁止 `pending` 吞并状态标签；统一以 `pendingState` 与 `headerFallback` 有序追踪 `#EXT-X-KEY`/`#EXT-X-MAP`，新增 `hasMapApplicableEncryption`、`emitMapEntry` 与 `emitNoneKey`，修复 4 类 fMP4 故障（中插广告续接明文 `init.mp4` 补发 `METHOD=NONE`、显式 IV 加密 `init.mp4` 保留原序、片头 `#EXT-X-MAP` 位于 `#EXT-X-KEY`/`#EXT-X-MEDIA-SEQUENCE` 之前不丢标签且无重复序号、片头三方广告 key 在首个保留分片 `#EXT-X-PROGRAM-DATE-TIME` + `METHOD=NONE` 场景下不泄漏）。同时收紧 `unwrapProxy` 仅解码 `https?://` 目标，在无 `location`（Node/Worker）环境下保留外部 CDN 自身 `/proxy/` 路径。
- **豆瓣上游错误透传与同整数档小数评分固定窗口分页（`server-api/douban.mjs`）**：`resolveDoubanSubjectByTitleYear` 新增默认 `failOpen = false`，仅 404 返回 `null`，上游 5xx/超时/200 限流错误体继续抛出使 `/api/v1/similar?title=` 与 `/api/v1/info?title=` 准确返回 `502 upstream_unavailable`；同整数档小数评分区间（`singleFractionalScoreBand && !playable`）改为固定扫描 4 页 / 96 条窗口按评分降序切片并复用 10 分钟 `doubanJsonCache`，避免翻页重复、高分遗漏与额外请求。
- **目录早期命中与海报兜底缓存加固（`server-api/catalog.mjs`、`server-api/poster.mjs`）**：`catalog.mjs` 共享 `toExcludedSet`，`matchesEarlyHit` 对齐过滤 `options.excluded` 并对齐 `graceMs: 0` 下无年份条目的判定，避免已排除源触发 `GRACE` 或假命中误触发全部 `FALLBACK_SOURCES`。`poster.mjs` 新增受限短 TTL `fallbackDoubanCache`（10 分钟 / 500 条 / 64 KiB）及 `loadDoubanFallbackForSize`，使跨 `width` 非并发请求直接复用豆瓣缩放图免重等死源（显式传 `{ failOpen: true }` 维持 404 收敛）；`fetchSingleImage` 透传 `ssrfBlocked`，`fetchValidatedImage` 跳过 SSRF 403 去 Referer 重试。
- **OpenAPI 响应码、CF 错误响应缓存与 Node 前置校验（`server-api/docs.mjs`、`functions/_middleware.js`、`server.mjs`）**：`docs.mjs` 按路由显式声明 `NOT_FOUND_ROUTES` / `UPSTREAM_ROUTES`（`/api/v1/poster` 移除 `502`，`/api/v1/search`、`/api/v1/browse`、`/api/v1/charts` 移除 `404`）；`functions/_middleware.js` 将 `includeNoStore = response.status >= 400` 移出 `if (isPureStaticHtml)`，使非 HTML 路径 4xx/5xx 强制 `Cache-Control: no-store` 且不影响 200/304 缓存；`server.mjs` `streamUpstreamResponse` 在构建 zlib 解码管道前通过 `buildDecoderChain(null, encodingHeader)` 完成 `502`/`413` 前置校验并保留 `502 > 413` 优先级、`?probe=1`、`HEAD` 与 Keep-Alive 行为。
- **内部请求与流读取去重及回归测试（`server-api/http-utils.mjs`、`server-api/node-fetch.mjs`）**：抽取 `readMessageStreamWithLimit` 与 `fetchBufferedUpstream` 收敛重复骨架，保留原有导出签名、`too_large`/`ssrfBlocked`/`status` 错误字段、取消与 Keep-Alive 语义；新增 `test/v1107-api-douban.test.mjs` 与 `test/v1107-hls-net-cf.test.mjs` 回归测试。

## 1.10.6 - 2027-01-01

### 新功能

- **Android Phone/TV 应用内自更新（`1.2.5` / `versionCode 10`）**：新增零外部依赖只读 `ApkUpdateProvider`（`${applicationId}.updateprovider`）与纯 Java `AppUpdater`，支持鉴权就绪后每会话自动检查同源 `/download/android-update.json`、携带登录态 Cookie 后台下载 APK（手动逐跳同源校验并禁止 HTTPS→HTTP 降级，上限 `50 MiB`）、流式 SHA-256 与精确字节数校验、以及 `PackageManager` 包名 / `versionCode` / 签名证书 SHA-256 双重校验。
- **安装未知应用权限引导与一键覆盖安装**：Android 8+ 安装前自动检测 `canRequestPackageInstalls()` 并引导开启权限，返回后二次校验文件 SHA-256 并拉起系统安装器完成覆盖安装；启动时自动清理过期缓存与 `.part` 残留。
- **前端更新 UI 与旧壳平滑升级**：`index.html` 与 `js/android-app.js` 在设置页 App 卡片和首页顶部横幅提供检查更新、下载进度、取消与本会话稍后提醒；对旧版 `1.2.3`/`1.2.4` 壳自动同源读取更新清单并引导下载升级至 `1.2.5`。
- **更新清单与隐身模式兼容**：新增 `scripts/sync-android-update.mjs` 与 `npm run android-update:check` 生成/校验 `download/android-update.json`；沿用 `/download/` 路径，在 `STEALTH_MODE=1` 下对未登录请求返回 `404`。
- **发布签名 APK**：使用官方发布签名证书重新构建并更新 `download/LibreTV.apk`（`114148` B，`1.2.5`）与 `download/LibreTV-TV.apk`（`122992` B，`1.2.5-tv`）。

## 1.10.5 - 2026-12-31

### 修复与优化

- **发布 Android Phone/TV 壳 `1.2.4`（`versionCode 9`）签名 APK**：使用官方发布签名证书重新构建并更新手机版 `download/LibreTV.apk`（`1.2.4`）与电视版 `download/LibreTV-TV.apk`（`1.2.4-tv`）。
- **`MainActivity` 与下载/导出桥接加固**：`showSetup` 弹窗输入框回车防双提交；接入 `DownloadListener`（含 `CATEGORY_BROWSABLE` 启动与异常兜底）与原生 `LibreTVApp.saveFile` 导出配置桥接，使用单线程 `saveExecutor` 串行化 SAF 与 TV 降级写盘（`resolveUniqueFallbackFile` 目录越界校验与同名自动编号去重），并在 `pendingSaveLock` / `saveClosed` 下收紧 `onDestroy()`/`saveFile()` 竞态、区分取消与重建状态失效提示（`MSG_SAVE_EXPIRED`）；`onReceivedHttpError` 错误页支持返回上一页；`discover()` 补充异常兜底与协议大小写兼容。
- **Web 配置导出原生桥接与回归测试**：`js/app.js` `saveStringAsFile` 优先调用 `LibreTVApp.saveFile` 原生桥接；新增 `MainActivityBridgeTest.java` 与 `test/v1105-android-bridge.test.mjs` 并同步 `test/v197-cast.test.mjs`。

## 1.10.4 - 2026-12-31

### 修复与优化

- **抽屉无障碍与双抽屉切换、稍后看实时刷新与搜索筛选栏防重建**：`index.html`、`css/styles.css` 与 `js/ui.js` 为 `#settingsPanel` / `#historyPanel` 接入 `inert` 与关闭态延迟 `visibility: hidden`（移除 `#historyPanel` 冲突的 `transition-transform duration-300` 防止截断滑出动画），`js/modal-accessibility.js` 包裹 IIFE 并新增 `DRAWER_CONFIGS` 与 `isAnyDrawerOpen()` 支持 Esc 关闭、打开聚焦、关闭归还焦点及双抽屉直切时继承 `previousFocus`；`js/douban.js` 与 `js/app.js` 在加入「稍后看」后立即刷新 `window.renderWatchLater?.()`，搜索筛选栏结构签名剔除高频 `count` 改为原地更新计数。
- **设置面板折叠、自定义源全量重映射、黄滤重筛与未完结源状态**：`index.html` 将自定义 API、路由器直连规则、设置密码收敛为默认折叠的原生 `<details>`（`<summary tabindex="0">` 保证 TV 遥控器可达）；`js/app.js` 修复 `selectAllAPIs(false)` 同步清空自定义源勾选、`removeCustomApi()` 通过 `remapCustomSourceStorage()` 全量清理/重映射测速/健康/基准/自动调度（含 `disabled` 与 `replacement`）/稍后看及历史记录（全局重映射 `source=`/`source_code=` 并在命中被删源时移除条目）、切换 `yellowFilterToggle` 基于 `rawSearchResults` 即时重筛，并通过 `hasActiveSearchSnapshot` + `activeSearchCompletedSources` + `fromSearchResults` 准确区分已完成未命中与请求中/新增源；`js/ui.js` 补齐 `isUiAuthBlocked()` 与历史中文源名/自定义源名映射（`resolveHistorySourceName`）。
- **全站主题色、占位图与页脚对齐**：将 `index.html`、`player.html`、`watch.html`、`about.html`、`diagnostics.html`、`cast.html` 与 `manifest.json` 主题色统一为 `#07070d`（与 `--lt-bg` 对齐），`about.html` 页脚对齐 `index.html` 并重编 `css/tailwind.css`；`js/douban.js` 新增 `buildPosterImageHtml()` 在空封面时渲染占位图，`service-worker.js` 移除 `/diagnostics.html` 冗余静态列表项（保留 `DYNAMIC_HTML_PATHS` 动态策略）。
- **播放页瘦身、弹幕性能与播放器可用性/画质/统计加固**：`player.html` 剥离 56KB `js/source-health.js` 改为加载轻量 `js/source-ranking.js`（2.9KB，共享读取 `sourceHealthHistoryV1`/`sourceBenchmarkV1`）；`js/danmaku.js` 将 `DecompressionStream` 守卫下沉至 `loadQiyi()`（不影响 QQ/芒果 JSON 弹幕）、未知时长爱奇艺改为有界 3 分片懒加载、消除 `partialChunks.flat()` 并经 `WeakMap` 分片缓存实现增量 `thin()`、芒果与爱奇艺 `loadAround()` 统一在余量 `< 120s` 时预取；`js/source-availability.js` 将 `pending` 升级为引用计数订阅与共享 `AbortController` 防单卡取消误杀并发请求；`js/video-enhance.js` 增加 `onModeChange`/`art.setting.update()` 同步与 `MutationObserver` 同步暂停态亮度滤镜；`js/player-stats.js` 补齐 `tabindex="-1"`、打开聚焦、`Escape` 拦截与关闭归还焦点（新增 `test/v1104-player-danmaku.test.mjs`、`test/v1104-pwa-a11y.test.mjs`、`test/v1104-web-app-ux.test.mjs`）。
- **配置纳管、全局重声明根治与样板/死常量清理**：`js/config-manager.js` 纳管 `sourceHostsV1` 导入导出与严格校验（继续排除 `settingsPasswordV1`，同步 `test/v195-web-simplify.test.mjs`），并将顶层 `MAX_DOUBAN_TAG_LENGTH` 重命名为 `CONFIG_MAX_DOUBAN_TAG_LENGTH` 根治与 `js/douban.js` 的全局词法重声明 `SyntaxError`（补齐全部 HTML 页面按实际 `<script src="js/...">` 顺序同上下文零冲突回归测试）；`js/password.js` 导出 `window.whenAuthReady(cb)` 并在 `await waitForPasswordReady()` 后传入 `{ waited }` 供 `js/version-check.js` 精确同步隐身状态；`js/modal-accessibility.js` 导出 `window.isElementVisible()` 供 `index-page`/`onboarding`/`ios-install`/`version-check` 复用；`js/config.js` 清理零引用死常量并暴露 `window.createImagePlaceholder`。

## 1.10.3 - 2026-12-31

### 修复与优化

- **`js/api.js` 请求信号/超时/状态码加固与统一 `fetchVodDetail`**：为 `handleApiRequest()` 及特殊源详情请求透传外部 `AbortSignal` 并接入 10s 超时守卫（`createApiRequestGuard` / `resolveApiErrorStatus`），`window.fetch` 拦截器将 `new Response` 状态码严格收紧至 `200..599` 且排除 `204/205/304`；统一抽离 `fetchVodDetail()` 供播放器与 `QuickPlay` 复用，并在搜索、详情及特殊源等 4 处拦截空自定义源。
- **播放器历史进度、换源弹窗、`QuickPlay` 与推荐延迟加载**：`js/player.js` 在电影/末集自然播完时正确记录 `completed` 并新增 `resetCurrentHistoryProgress()`，`art.video` `play` 事件复位 `videoHasEnded` 使原页重播/拖回重看可正常落盘并清除 `completed`；换源弹窗（`showSwitchResourceModal` / `testVideoSourceSpeed`）限制页数、复用 `resourceSwitchDetailCache`、展示 `.resource-version-tag` 版本标并保留单集进度；延迟推荐区块加载（`scheduleRecommendationsLoad` / `clearDeferredRecommendationsLoad`），`js/player-recommendations.js` 补充信号联动与请求序号防竞态；`js/quick-play.js` 完善自动播放评分、`onPause` 清理、取消信号联动与 `resolveSwitchIndex()`（新增 `test/v1103-player-core.test.mjs`）。
- **投屏切设备/抑制本地起播与下载器韧性修复**：`js/app-cast.js` 在切换不同 `deviceId` 时先向旧设备发送 best-effort `stop`（防重复且不阻塞新设备起播）；`js/player.js` 投屏激活切集与 `openAppCast()` 回调同步清除 `art.video.autoplay` / `autoplay` 属性 / `art.option.autoplay`，退投切集后按 `!castingActive` 恢复；`js/cast-receiver.js` 非 HLS 重试保留并恢复 `resumePosition`，代理 `HEAD` 探错增加 5000ms `AbortController` 超时并在切换/`pagehide` 清理监听；`js/player-download.js` 增加单分片 15000ms 超时（`SEGMENT_TIMEOUT_MS`）、密钥请求失败时清理 `keys` 缓存、在 URI 变更/非 range 分片/`#EXT-X-DISCONTINUITY` 时重置 `EXT-X-BYTERANGE` `rangeEnd`、直链 `<a download>` 补充 `target="_blank"`/`rel="noopener noreferrer"` 并放宽 `!remuxer.started` 探测窗口至前 3 段（同步 `test/v197-cast.test.mjs`，新增 `test/v1103-download-cast.test.mjs`）。
- **TV 遥控器豆瓣卡片、鉴权过期/并发锁、诊断页限页与离线页自包含**：`js/douban.js` 为外层 `.douban-card` 绑定确认点击并给内部 `[data-quick-entry]`/`[data-watch-later]` 补 `stopPropagation()` 防双触发；`js/tv-mode.js` 对 `.douban-card` 等卡片受控放行父子导航（上下键进出操作子按钮、左右键跨卡片浏览）；`js/password.js` 在 `handleAuthExpired()` 同步关闭 `#settingsPanel` 与 `#historyPanel`，并为 `handlePasswordSubmit()` 增加 `passwordSubmitting` 并发提交锁；`js/search.js` `searchByAPIAndKeyWord()` 兼容 `{ onBatch, maxPages, signal }` 与已中止信号短路；`js/source-health.js` 诊断探测传 `{ maxPages: 1 }`、校验 `getDetailApiParamsForSource()` 非空、`fetchWithTimeout()` 在读体完成后才清理超时、空响应体判不可用、`runSourceHealthCheck()` 接入 `withSharedProbeLock('diagnostics', ...)`、`searchOk && !ok` 记为 `'degraded'` 且 `weeklySwaps()` 在旧源 `family` 无剩余成员时释放 `taken`；`offline.html` 移除外部 CSS/JS 改为完全内联暗色自包含（`#07070d`）并重编 `css/tailwind.css`（同步 `test/libretv-defaults.test.mjs`、`test/static-css.test.mjs`、`test/v199-web-simplify.test.mjs`，新增 `test/v1103-web-auth-tv.test.mjs`）。

## 1.10.2 - 2026-12-31

### 修复与优化

- **HLS 去广告 AES-128 IV 与密钥隔离修复**：`js/hls-ad-filter.js` 跟踪 `#EXT-X-MEDIA-SEQUENCE` 与原始分片序号 `origSeq`，仅删前置广告时同步更新/补写 `#EXT-X-MEDIA-SEQUENCE`；删中段广告导致序号偏移时，为无显式 `IV=` 的 `AES-128`/`SAMPLE-AES`（`KEYFORMAT="identity"`）偏移分片精确补写 `IV=0x<32位hex(origSeq)>`，跳过非 `identity` DRM 密钥（如 FairPlay/Widevine）；隔离丢弃广告块私有 `#EXT-X-KEY` 并保留/补回正片有效密钥（含跨子域、分离 CDN 与 `data:`/`skd://` 头部候选密钥）（新增 `test/v1102-net-hls.test.mjs`）。
- **Node Keep-Alive 连接池、隐身防护与 `node-net-utils.mjs` 统一**：`server-api/node-fetch.mjs` 与 `server.mjs` 新增幂等 `releaseTransport()`，严格以 `readableEnded`（移除 `*.complete` 误判）确认完整消费后归还 `http(s).globalAgent` Keep-Alive 池，一次性 `TunnelHttpsAgent` 仍显式销毁，`HEAD` 分支改为向 `buildDecoderChain(null, ...)` 传空仅校验编码（不分配 zlib 实例，避免 `Z_BUF_ERROR`）并补齐 `aborted`/`close` 清理挂钩；新建 `server-api/node-net-utils.mjs` 统一 `server.mjs` 与 `server-api/standalone.mjs` 的 IP 归一化与 `TRUST_PROXY`（`auto`/`loopback`/`private`/IP/CIDR 及非法值 fail-closed）；`server-api/node-api-adapter.mjs` 改用 `mergeCorsHeaders` 合并 `Vary`；`server.mjs` 为 `/api/v1` `fetchBinary` 透传 `config.userAgent` 并将 `/player.html` 纳入 `STEALTH_MODE=1` 保护。
- **Cloudflare Pages `/proxy/` 读体超时与头清理**：`functions/proxy/[[path]].js` 为显式 M3U8 读体与前缀嗅探循环挂上 `combineSignal(FETCH_TIMEOUT_MS, request.signal)`（超时/取消即刻 `reader.cancel()` 并清理，进入非 M3U8 二进制直通前解除计时器）；移除不可达的非 M3U8 KV 读取分支；非 `identity` 解压后同步剥离失效的 `ETag`/`Content-MD5`/`Accept-Ranges`。
- **点播 API 豆瓣发现、`/poster` 去重/预算与文档对齐**：`server-api/http-utils.mjs` 抽取按 scope/fetcher 隔离的共享引用计数 `createInFlightCoalescer`；`server-api/douban.mjs` 修复同整数档小数评分区间分页扫描与 `TAG_ONLY_GENRES` 标签型 `genre` 误杀，捕获上游 404 返回 `{ notFound: true }`，拒收且不缓存 HTTP 200 业务错误体并跳过空列表长缓存，`playable=1` 改为 `graceMs: 0` 命中即停并中止慢源；同步修复 `getPeopleWorks`（`kind=动漫` 兼容 `动画`、外文影人预筛、`person.name` 补齐、固定 `[0, 50]` 消除翻页漂移）及过滤分页 `has_more` 边界；`server-api/poster.mjs` 修复带 `request.signal` 并发去重失效、收紧备选源超时至 `2200ms`、共用源站直取键 `i:${id}` 并保持豆瓣兜底 `ws`/`wm` 分桶；`server-api/catalog.mjs` 合并保留多源备选海报 URL；`server-api/api.mjs` 校验 `/people` `douban_id`（非法返 `400`）、兼容 `kind="剧集"` 并修复 404 文案 `null` 插值；`server-api/docs.mjs` 补齐 `poster_path` 清单、移除 `/api/v1/filters` 误标 `404`/`502`、修正豆瓣 `502` 描述、补 `contentEncoding: 'binary'` 与 Guide 错误码表（新增 `test/v1102-api-douban.test.mjs`）。
- **运维脚本、Smoke 版本同步与 CI 复用**：`scripts/install-api.sh` 新增 `merge_env_file()` 在升级重写 `$CONF` 时保留其他自定义变量/注释/空行（去重 `API_KEY`/`HOST`/`PORT`、`umask 077` + `chmod 600` 原子写且不回显明文）并新增零上游成本 `GET /api/v1/filters` HTTP 200 自检；`scripts/libretv-update.sh` 改为读取 `UPDATE_BRANCH` 或当前分支并校验游离 HEAD/非法分支名；`scripts/smoke-experience.mjs` 与 `scripts/smoke-quick-play.mjs` 改为从 `js/config.js` 动态解析 `DEFAULT_API_MIGRATION_VERSION`；`.github/workflows/ci.yml` 改用 `npm run version:check`（新增 `test/v1102-ops-scripts.test.mjs`）。

## 1.10.1 - 2026-12-31

### 新增与优化

- **点播 API 找片与推荐 5 个新接口**：新增 `GET /api/v1/charts`（11 个豆瓣榜单：Top250、正在热映、实时热门电影、一周口碑电影榜、近期热门剧集、实时热门电视、华语/全球口碑剧集榜、热门综艺、热门动画、热门纪录片，不带 `name` 时列清单，支持 `family=1`）、`GET /api/v1/similar`（传 `douban_id` 或 `title` + `year` 查相似片）、`GET /api/v1/people`（基于 `search/movie` + `movie/{id}/credits` + `celebrity/{id}/works` 与 fail-open `subject_suggest` 按演员/导演查作品，同名影人返回 `409 candidates` + `people_path`，支持 `role`/`kind`/`sort`/`min_rating`/`family`）、`GET /api/v1/info`（独立于片源返回简介、别名、片长、导演、演员、评分与人数、海报与相似链接）、`GET /api/v1/filters`（零上游请求返回各 `kind` 可用类型、地区、年代、排序及榜单清单）。
- **实测驱动的 `/api/v1/browse` 边界修复**：修复 `sort=score` 搭配小数 `max_rating`（如 `8.5–9.2`）时被前 120+ 条更高分片挡住的问题（改为并发合并 `[floor(min), floor(max)]` `sort=S` 与 `[floor(max), ceil(max)]` `sort=U`）；修复上游混入 `type: 'chart'` 非片目卡片导致返回数量少于 `limit` 的问题（自动补抓凑齐 `limit`）；同步更新 `/api/v1/guide`、`/api/v1/openapi.json`、`README.md` 与 `test/v110-discovery.test.mjs`。

## 1.10.0 - 2026-12-31

### 新增与优化

- **点播 API 海报服务 `/api/v1/poster` 与全接口 `poster_path`**：新增零 `node:*` 依赖的 `server-api/poster.mjs`（24 MiB LRU 缓存）与 Node/Web 统一 SSRF 防护二进制抓取（`fetchBinary` / `fetchWebBinary`，逐跳重定向与内网校验）；`search`、`detail`、`play`、`409 choices`、`browse` 统一返回 `poster_path`（无图返回 `null`）；`/api/v1/poster` 仅接收 `id` 或 `douban_id` 及可选 `width=160..600`（豆瓣自动切换 `s_ratio_poster` / `m_ratio_poster`），严格校验 JPEG/PNG/WebP 真实文件头、2 MiB 上限与 6 秒超时，资源站图片失败时按片名与年份严格匹配豆瓣海报兜底，取不到返回 `404 poster_unavailable`（`200` 响应缓存 `private, max-age=3600`）。
- **点播 API `/api/v1/browse` 增强**：新增零 `node:*` 依赖的 `server-api/douban.mjs`（8 MiB JSON LRU + 并发请求去重）；支持 `min_rating`/`max_rating`（0–10 可带小数，向豆瓣传整数 `score_range` 后服务端精确过滤并自动翻页补齐 `limit`）、逗号分隔多 `genre`（AND）与 `exclude_genre`、`kind` 新增 `动漫` 与 `纪录片`、`family=1`（过滤恐怖/惊悚/情色/犯罪/同性及已知成人向动画与作品）、`playable=1`（限并发与预算校验片源，超时返回已确认部分并标明 `partial: true`）；每条新增返回 `douban_id`、`kind`、`rating_count`、`genres`、`directors`、`actors`、`intro`（仅取条目自身简介首句）、`poster_path`；同步更新 `/api/v1/guide`、`/api/v1/openapi.json`、`README.md` 与 `test/v110-poster-browse.test.mjs`。

## 1.9.9 - 2026-12-31

### 修复与优化

- **后端配置漂移与安全头/CORS/静态 I/O/CF ABR 代理收敛（V21）**：`Dockerfile`（`REQUEST_TIMEOUT=8000`）、`.env.example` 与 `docker-compose.yml` 与 `server.mjs` 对齐；6 处入口（`server.mjs`、`server-api/standalone.mjs`、`functions/_middleware.js`、`functions/api/auth/[[action]].js`、`functions/api/v1/[[path]].js`、`functions/proxy/[[path]].js`）统一接入 `applyBaselineSecurityHeaders()`（`api/auth` 补齐 `X-Frame-Options: DENY`，`proxy` 保持 `frameOptions: null` 与 `PROXY_CONTENT_SECURITY_POLICY`），并通过 `mergeCorsHeaders`/`applyProxyCorsHeaders` 跨平台安全合并去重 `Vary`、冻结 `proxyNoStoreHeaders`；`server.mjs` `resolveAllowlistedFile` 改为异步 `fs.promises.realpath` + 白名单/符号链接越界校验 + `fs.promises.stat` 透传；`functions/proxy/[[path]].js` 移除冗余 `processMasterPlaylist` 改走 `rewriteM3u8Playlist` 与 `M3U8_MAX_BYTES`（新增 `test/v199-backend-simplify.test.mjs`）。
- **播放器与测速工具收敛及死代码清理（V11）**：`js/config.js` `SourceUtils` 统一导出 `parseProxyUrl`、`linkSignals`、`isSameOriginAuthUrl`、`isDirectPlayableUrl`（别名 `isPlayableMediaUrl`）与 `escapeHtml`；收紧 `normalizeBaseOrigin` 与 3 处回退仅接受 `http:`/`https:` 并拦截非法协议与跨源路径，`linkSignals` 提前中止/超时即刻清理并限制 `timeoutMs <= 2147483647`；清理 `closeVideoPlayer` 与 `/api/special` 残留并确保 `initPlayerChrome()` 按 `art` 实例绑定一次（新增 `test/v199-player-simplify.test.mjs`）。
- **Web 守卫统一与 CSS 去重瘦身（V32）**：`js/password.js` 导出 `window.requireAuth`/`window.isAuthReady`，`js/ui.js` 导出 `window.isElementVisible`/`window.isPanelOutsideClickBlocked`，供 `app.js`/`ui.js`/`ios-install.js`/`onboarding.js` 复用；`css/styles.css` 清理失效与重复样式（保留 `@keyframes fadeIn`/`fadeOut`），以 `css/theme.css` 作为开关样式唯一真源、`css/player.css` 作为 `.position-restore-hint` 唯一真源（新增 `test/v199-web-simplify.test.mjs`）。
- **VPS 部署加固与发版自动化工具（V41–V42）**：`scripts/deploy-vps.sh` 将 `.env` 收紧为 `root:root` `0600`，强化 `REPO_URL`/`BRANCH` 参数校验与 `--` 分隔符，并修复 `--single-branch` 已有仓库切换远程/非 `main` 分支；新增 `scripts/bump-version.mjs` 与 `version:bump` / `version:check` 脚本统一同步并校验 6 个版本元数据文件（含 `Date.UTC` 日历校验与 `--scaffold-changelog`），`test/libretv-defaults.test.mjs` 改为动态跨文件校验并同步 `README.md`/`android/README.md`；使用新工具完成 `1.9.9`（build `202612311745`）发版并重编检查 `css/tailwind.css`（新增 `test/v199-ops-release.test.mjs`）。

## 1.9.8 - 2026-12-31

### 修复与优化

- **Node 代理语义对齐与独立 API 加固（V19–V20）**：`server-api/proxy-headers.mjs` 补齐 `access-control-allow-methods`/`headers`/`expose-headers` 剥离并新增兼容 Web `Headers` / Node `ServerResponse` 的 `applyBaselineSecurityHeaders()` 接入 `server-api/standalone.mjs` 全路由与错误页；`server.mjs` 仅在压缩/M3U8/`?probe=1` 时剥离校验/Range 响应头，超 2 MiB M3U8 统一返 `413`、伪 M3U8 统一返 `502` 并统一销毁流与解码器防泄漏；`server-api/api.mjs` `play()` 换线冷缓存命中直走 `runFallbackByTitle()`，`server-api/catalog.mjs` `probeSourceTiers` 默认 `writeCache: false` 不污染用户 LRU（新增 `test/v198-backend.test.mjs`）。
- **播放器重连、下载、历史、弹幕、换源排序与加载体验（V06–V10）**：设置 `Artplayer.RECONNECT_TIME_MAX = 0` 禁用内置重连并清除死守卫 `window.isSwitchingVideo`；`js/player-download.js` 修复相对 `/proxy/` base 解析、非 `http(s)://` 与跨源 `//` 拦截、取消前等待写入完成及脚本失败节点清理；`saveToHistory()` 透传 `year`/`kind`/`episodeName`，`clearPlaybackTimers()` 统一清理进度定时；`js/danmaku-panel.js` 暴露 `window.closeDanmakuPanel()` 归还焦点（修复 `player.js` 顶层提升覆盖）；换源列表温和重排保焦点与滚动位置，画质菜单区分同高不同码率；`setPlayerLoading` 空安全化并优化 10s 慢加载切换按钮与错误主按钮自动聚焦（新增 `test/v198-player.test.mjs`）。
- **Web 表单、豆瓣定时器、无障碍开关、TV 焦点与清理文案（V09①, V27–V31）**：`js/tv-mode.js` 返回键优先调用 `window.closeDanmakuPanel()` 并带隐藏回退；`js/douban.js` 保护 `.finally()` 请求时序并统一清理自动加载定时器；`importConfigFromUrl()` 增加 15s 超时、10 MiB 上限与关闭中止，`showImportBox` 增加可聚焦选择按钮与可取消倒计时并隔离弹窗内查询 ID；`updateSelectedAPIs()` 在保留隐藏内置成人源时正确显示数量且在全不选/全选普通资源时一并清空；`js/ui.js` `storage` 监听补齐 `event.key === null`；补全开关 `label[for]`、焦点框（含 TV 模式）、移除自定义源表单裁切、完善清理文案与标签管理局部重绘，并将 `version-check.js` 徽章改为原生 `<a>`（新增 `test/v198-web.test.mjs`）。
- **PWA、Service Worker 与投屏接收端韧性（V38–V40）**：`service-worker.js` `cacheFirst` 增加 `!response.redirected` 保护；`js/cast-receiver.js` 维护 `castSourceGeneration` 与 `cleanupCastSource()` 清理非 HLS 监听并接入有界网络重试（代理 `401`/`403`/`404` 立即终止）；`js/pwa-register.js` 在 `controllerchange` 中绝不自动强刷，仅在已受控页面更新时弹出单例可关闭提示条，仅点击「立即刷新」按钮触发 `window.location.reload()`（新增 `test/v198-pwa-cast.test.mjs`）。

## 1.9.7 - 2026-12-31

### 修复

- **播放器全屏、切集、自动播放/静音状态与触控手势（V01–V05）**：拆分修复 `css/player.css` 中被误合并的全屏隐藏选择器并补强 `test/player-discovery.test.mjs`；非 WebKit 切集改走 `switchEpisodeSource()` 与 `loadM3u8IntoVideo()`（单调 `episodeSwitchToken`、`currentHls === hls` 守卫、清理旧 HLS/`blob:`/`source[data-native-cast]` 并在 `runProgrammaticPause()` 内先停播再销毁，保留续播与倍速）；统一将 `#modal` 与 `.player-interrupted-notice` 纳入 `PLAYER_INTERACTIVE_EXCLUDED_SELECTOR`，`player.html` `#passwordModal` 升至 `z-[80]`；补齐 `initialAutoplayAttempted`/`userPaused` 与程序化暂停守卫，修复 `restoreSound` 拦截 `M` 键二次翻转及误触发；关闭 Artplayer 内置手势并改长按监听为 `{ passive: true }` + CSS 禁止误选中（新增 `test/v197-player.test.mjs`）。
- **后端、Cloudflare Pages 边缘、代理、隐身模式与 API（V12–V18）**：`functions/_middleware.js` 移出 `/favicon.ico` 并将非白名单静态路径的 HTML 回退取消流并返 `404`（兼容 `HEAD`）；`functions/proxy/[[path]].js` 改为 `inspectM3u8Prefix` 前缀 `<=144B` 流式嗅探与透传、`?probe=1`/`MAX_RECURSION` 统一 `502`、收窄 KV `try/catch` 并经 `once(cleanup)` 释放流锁与信号监听；`clampProxyRangeHeader` 将非 probe 开放及超窗闭合单段 `Range` 限宽至 `min(16 MiB, proxyMaxBytes)` 并保留上游 `416` 的 `Content-Range`；`server.mjs` 对齐 `PRE_RENDERED_PAGES` 的 `no-store`，协商 `br`/`gzip` 时禁用 `If-Modified-Since` 防错配 `304`；隐身模式 `logout` 无 Cookie 不发 `Set-Cookie`、未鉴权且无 `CORS_ORIGIN` 的 `/proxy/*` 非 GET/HEAD 返 `404`；强化 `getClientIp` 与 `getExpectedRequestOrigin`；`server-api/api.mjs` `episode=latest` 先排 `excluded` 再取最大集数，`server-api/hls-rewrite.mjs` 补齐 `parseMasterVariants` 的 `[:,]\s*`（新增 `test/v197-backend.test.mjs`）。
- **Web 首页、鉴权、设置、增量搜索、豆瓣与历史导航（V22–V26）**：`index.html`/`diagnostics.html` `#passwordModal` 升至 `z-[80]` 并调整 `tv-mode.js` `activeLayer()` 弹窗优先级，`password.js` 登出同步中止首页与播放页测速；引入 `editingCustomApiIndex` 与 `submitCustomApiForm()` 完整维护自定义源新增/编辑/删除重映射；搜索结果改按 `getSearchGroupKey()` 增量 DOM 协调（保序、复用卡片与海报回退态、保护焦点）；`douban.js` 透传 `item.type` 并将 `resolveDoubanItemKind` 贯穿可用性/QuickPlay/稍后看，统一 `normalizeVideoMeta` 类别优先级；修复 TV 返回键关闭 `#messageBoxModal`、`index-page.js` 入口搜索传 `skipHistory: true` 及 `initDouban()` 在激活搜索入口时跳过首屏闪现（新增 `test/v197-web.test.mjs`）。
- **投屏与 Android `1.2.3`（`versionCode 8`，V33–V37）**：`js/app-cast.js` 透传 `seq`/`deviceId` 并兼容旧版 APK 5 参数回退与严格结果校验；`MainActivity.java` 保留 5/6 参数双重载并拦截同设备过期 `stop`，拆分 `discoverExecutor`/`controlExecutor`/`stopExecutor` 并在 `onDestroy` 统一取消回收，增强主帧 HTTP 错误去重弹窗与 `pendingBack` 1000ms 看门狗；`DlnaClient.java` 支持取消、4 并发 `describeLocations` 与命名空间安全 `parseDescription`（新增 `test/v197-cast.test.mjs` 与 `DlnaClientTest.java`）。使用官方发布签名证书重新构建并更新手机版 `download/LibreTV.apk`（`1.2.3`）与电视版 `download/LibreTV-TV.apk`（`1.2.3-tv`）。

## 1.9.6 - 2026-12-31

### 修复

- **修复触屏/移动端点击视频中央大播放按钮无反应**：将 `.art-state` 与 `.art-mini-state` 纳入 `PLAYER_SURFACE_INTERACTIVE_SELECTOR`（并将 `.art-state` 纳入 `LONG_PRESS_EXCLUDED_SELECTOR`），防止 `setupPlayerSurfaceToggle()` 的捕获阶段点击监听拦截 Artplayer 原生播放事件；补充 `.art-video-player.art-mask-show .art-state` 指针样式（新增 `test/v196-center-play.test.mjs`）。
- **修复自动播放与静音回退均被拦截时误留静音和假提示**：`tryStartPlayback()` 改为仅在静音 `play()` 实际成功后才显示「已静音自动播放」提示；若静音自动播放同样被浏览器拦截（如微信内置浏览器），自动恢复 `muted = false` 以确保用户点按中央播放按钮时直接有声起播。

## 1.9.5 - 2026-12-30

### 变更与修复

- **后端共享适配、CORS/204/探测修正、压缩协商与 CF 304**：新增 `server-api/node-api-adapter.mjs` 与零 `node:*` 依赖的 `server-api/web-fetch.mjs` 统一 Node 与独立 API 的 `/api/v1` 适配及 Web `fetch` 语义（`clearTimeoutOnHeaders` 保护长流与整包超时），`functions/_middleware.js` 与 `functions/api/auth/[[action]].js` 复用共享头/限长读取助手；`functions/proxy/[[path]].js` 对 `204`/`205`/`304` 主动取消上游流并传空体；`server-api/catalog.mjs` 为 `querySource` 增加 `bypassCache` 并在测速/刷新路径跳过缓存；Node 与 CF 代理共享 `buildProxyCorsHeaders`/`appendVaryValue` 完整支持 `CORS_ORIGIN` 预检与响应头；`server.mjs` 升级默认 UA 至 `Chrome/122.0.0.0`、调整重试退避并为 `>=1024B` 文本资产启用 `br`/`gzip`、区分编码 ETag、`304` 与无体 `HEAD`，CF 中间件恢复纯静态 HTML（`about`/`watch`/`cast`/`offline`）的 `304` 与短期缓存（新增 `test/v195-backend-simplify.test.mjs`）。
- **前端首页、配置校验、跨标签同步与样式瘦身**：`js/config-manager.js` 补齐 `CONFIG_STORAGE_KEYS` 全部 25 键的结构校验并默认 fail-closed；`js/password.js` 与 `index.html` 监听 `storage` 同步跨标签 `settingsPasswordV1` 变更、拆分加密与存储异常报错、增加防连点与忘记密码重置提示并移除 `#siteStatus`；`js/app.js` 兼容 `.JSON` 导入、仅成功时关闭导入窗、补全 `popstate` 历史导航并移除损坏的 `showVideoPlayer`/`closeVideoPlayer`；`js/ui.js` 修复导入判空与样式、为 Toast 增加去重与队列上限；`js/api.js` 合并特殊源详情请求逻辑；清理 `js/douban.js`、`css/modals.css`、`css/styles.css`、`css/theme.css`（含 `.player-loading-container` 与 `.controls-locked`）死代码/冗余毛玻璃并重新构建 `css/tailwind.css`（新增 `test/v195-web-simplify.test.mjs`）。
- **播放器、选源与 Service Worker 精简**：`service-worker.js` 将 `APP_SHELL_ASSETS` 精简为 6 项、`install` 改用 `Promise.allSettled` 容忍单文件瞬时失败，并避免版本化 JS/CSS/页面在网络异常时跨版本回退；`js/watch.js` 仅对双编码前缀解码并去除冗余 `back` 参数；`player.html`、`js/player.js`、`css/player.css` 移除失效锁屏/未用状态与死规则；`js/video-enhance.js` 在 DPR=1 掉帧时直接关闭增强；`window.SourceUtils` 统一导出 `parseProxyUrl` 与 `linkSignals` 供 `source-health.js`、`source-speed.js`、`hls-ad-filter.js`、`player-enhancements.js`、`player-recommendations.js` 复用并强化 `probePlayableUrl` 校验（新增 `test/v195-player-sw.test.mjs`）。
- **CI、脚本与测试基础设施卫生**：`.github/workflows/ci.yml` 补充 Android `tvDebug` 单测/lint/构建、按 PR/push 基线对比 `git diff --check` 并将 `npm audit --audit-level=high` 覆盖 devDependencies；`scripts/evaluate-sources.mjs` 新增并导出 `stripBom`/`firstPlaylistUri` 修复空播放列表与 BOM 边界并加 `isMain` 保护；`scripts/install-api.sh` 自检循环显式等待 `401`/`200`；新增共享 `test/helpers/server.mjs` 并重构 5 个既有测试文件复用（新增 `test/v195-ops-scripts.test.mjs`）。

## 1.9.4 - 2026-12-30

### 变更与修复

- **共享 HLS 重写模块与 Node `/proxy/` M3U8 对等**：新增零 `node:*` 依赖的 `server-api/hls-rewrite.mjs` 并重构 `server-api/stream.mjs` 与 `functions/proxy/[[path]].js` 复用统一解析/重写逻辑；`server.mjs` 对解压后 `<= 2 MiB` 的 `#EXTM3U` 响应（非 `HEAD`/`Range`/`?probe=1`）按重定向后 `finalUrl` 重写分片/子列表/`#EXT-X-KEY`/`#EXT-X-MAP`/`#EXT-X-MEDIA` 为 `/proxy/` 并限流缓存头 `<= 60s`，超限或非 M3U8 回退流式透传（新增 `test/v194-node-hls-parity.test.mjs`）。
- **首页、触屏与 TV 遥控体验**：`js/ui.js`、`js/douban.js`、`css/styles.css`、`css/theme.css` 与重新构建的 `css/tailwind.css` 让删除操作在触屏/窄屏/TV 模式下常显并为历史记录补全键盘可达性；`js/app.js` 测速面板改为按 `data-source-code` 就地更新、`loadMovieSourceDetail` 失败可重试并向播放器透传 `year`/`kind`/`episodeName`；`js/index-page.js`、`js/onboarding.js`、`js/ios-install.js`、`js/modal-accessibility.js` 实现「使用声明 → 首次引导 → iOS 安装提示」串行排队并完善 `firstRunGuideModal` 焦点圈定（新增 `test/v194-frontend-ux.test.mjs`）。
- **播放器预览、源探测去重与投屏韧性**：`js/player.js` 与 `css/player.css` 为进度条预览补齐 200ms 防抖、状态守卫与失败降级纯时间气泡；`js/source-health.js` 与 `js/source-availability.js` 在 `scheduleAutomatic()` 复用 `benchmark` 结果消除冗余探测，增加排序、单卡 6 源上限、6s 超时与 `pagehide` 取消；`js/app-cast.js` 与 `js/cast-receiver.js` 补全 `stop()` 强制本地断开、跟播仅追最新剧集、密码保护下同源 `/proxy/` 提示、`loadedmetadata` 后起播定位与有限次 fatal HLS 恢复（新增 `test/v194-player-ux.test.mjs`）。

### Android `1.2.2`（`versionCode 7`）

- `MainActivity` 修复错误弹窗去重与多处生命周期清理、返回键长按/重入防抖、TV 首次设网址高对比焦点框与内网单标签/IPv6 主机名支持，并在 TV 版屏蔽 DLNA 探测/控制调用；补齐 `strings.xml` 文案迁移、自适应单色图标与 `AndroidManifest.xml` 重复明文配置清理（新增 `MainActivityUrlTest`）。
- 使用官方发布签名证书重新构建并发布手机版 `download/LibreTV.apk`（`1.2.2`）与电视版 `download/LibreTV-TV.apk`（`1.2.2-tv`）。

## 1.9.3 - 2026-12-30

### 修复

- **代理、鉴权、缓存与独立 API 可靠性**：Node 与 Cloudflare Pages 代理（`server.mjs`、`functions/proxy/[[path]].js`、`server-api/proxy-headers.mjs`）统一将上游 `401`/`407` 映射为 `502`（不透传、不重试）；CF 代理 API 请求强制 `no-store` 并跳过 KV，取消无条件 `max-age=86400`，M3U8 响应头与 KV TTL 限制 `<= 60s`；Node 代理同步绑定上游流事件并在背压挂设 `PROXY_IDLE_TIMEOUT` 销毁保护；`functions/_middleware.js` 收敛仅放行 `/api/auth` 与 `/api/v1`，`functions/api/v1/[[path]].js` 补全安全响应头；`TRUST_PROXY` 支持 `private` 及 IP/CIDR 列表（`net.BlockList`）与多跳 XFF 剥离，`GET /api/auth/status` 仅在 `stealthMode && authenticated` 返回 `stealth: true`；`server-api/catalog.mjs` 与 `server-api/api.mjs` 修复主层过滤后为空未补查备源、宽限计时与换源吞错问题。
- **首页、设置、认证与 TV 遥控体验**：`js/ui.js`、`js/password.js`、`js/tv-mode.js`、`js/app.js` 统一同步面板 `.show` 与 `aria-hidden`，修复 `#passwordModal` 显隐与 TV 返回键层级穿透；关闭 `#settingsPanel` 统一清空设置密码明文，外部点击改用 `composedPath()` 防止误关；`playFromHistory` 增加序号、`AbortController` 与防连点，写回前重读合并历史且 `/api/detail` 返回 `401` 时仅触发 `handleAuthExpired()` 不跳转；`js/version-check.js` 在隐身节点下补查会话并抑制版本请求与徽章。
- **播放器与选源核心**：`js/player.js` 与 `js/player-download.js` 仅对同源 `/proxy/` 或 `/api/` 的 `401` 触发登出，`safeReturnPageUrl` 过滤回跳地址并透传 `returnUrl`，非 WebKit `art.switch` 切集重置提示/弹幕与加载超时，启动期致命 HLS 错误复用 `createPlaybackRecovery` 并修复 `bufferAppendError` 重复恢复；`js/config.js`、`js/source-health.js`、`js/source-availability.js`、`js/quick-play.js`、`js/player-recommendations.js` 与 `js/app.js` 统一接入 `isYellowFilterEnabled()`，`choose()` 保留未探测分组，手动 `optimize` 中止并等待在途 `weekly` 后重跑。
- 新增 `test/v193-backend.test.mjs`、`test/v193-web-ui.test.mjs`、`test/v193-player-sources.test.mjs` 回归测试，并同步更新 `test/v18-hardening.test.mjs`、`test/v182-hardening.test.mjs` 与 `test/libretv-defaults.test.mjs`。

## 1.9.2 - 2026-12-30

### 变更

- **设置密码统一改为默认关闭、由用户在设置面板内自行管理**：移除 `ADMINPASSWORD` / `ADMINPASSWORD_HASH` 环境变量与 `/api/auth/admin-login` 机制（`server-api/auth.mjs`、`server.mjs`、`functions/_middleware.js`、`functions/api/auth/[[action]].js` 统一忽略任何遗留环境变量，避免 Cloudflare Pages 等旧配置意外锁住设置）；在 `index.html` 设置面板新增「设置密码」卡片，`js/password.js`、`js/ui.js` 与 `js/tv-mode.js` 支持按当前设备添加、修改、关闭与立即锁定设置密码，以随机盐 SHA-256 哈希保存于 `localStorage`（`settingsPasswordV1`，不随配置导入导出泄露），退出登录或会话过期时自动重新锁定。
- 保留 `v1.9.1` 全部「一键优选」响应性与禁用态修复，更新 `.env.example`、`docker-compose.yml`、`README.md` 与 `test/v191-fixes.test.mjs`。

## 1.9.1 - 2026-12-30

### 修复与恢复

- **一键优选响应性修复**：`js/source-health.js` 点击「一键优选」后立即禁用按钮、标记 `aria-busy="true"` 并切换为 `正在测速 0/N…`；后台首次/每周测速已在运行时不再静默吞掉点击，而是直接附着显示实时进度并在完成时提示；后台每日体检占锁时手动点击会立即中止体检优先让路（被中止的体检不写回历史或状态）；测速单个源不可达（返回 `null`）时立刻快速失败并加 8s 单次超时，不再串行空等 3 轮关键词；撤销按钮补齐 `stopPropagation()` 避免误关设置面板；`css/theme.css` 为 `.lt-btn:disabled` 与 `[aria-busy="true"]` 补齐灰显禁用态并屏蔽 hover 位移/发光。
- **恢复可选的独立设置密码（`ADMINPASSWORD` / `ADMINPASSWORD_HASH`）**：`server-api/auth.mjs` 新增独立 Cookie `libretv_admin_session` 与域分离 HMAC 签名（`purpose = 'admin'`），避免站内会话令牌跨用途重放，HTML 仅注入布尔值 `window.__ENV__.ADMIN_PASSWORD_PROTECTED`；Node `server.mjs` 与 Cloudflare Pages `functions/api/auth/[[action]].js` 同步新增 `POST /api/auth/admin-login`（要求已登录站内会话、独立 IP 滑窗限流、4 KiB 限制）、在 `/api/auth/status` 返回 `adminConfigured`/`adminAuthenticated`（`STEALTH_MODE=1` 未登录时隐藏 `adminConfigured`）并在 `/api/auth/logout` 同时清除两个 Cookie；`js/password.js`、`js/ui.js` 与 `js/tv-mode.js` 支持设置面板独立验证弹窗（保留取消按钮、支持遥控返回键与 ESC、不隐藏豆瓣区域、关闭设置面板不弹密码框）；未配置 `ADMINPASSWORD` 时行为与之前一致。
- 同步更新 `.env.example`、`docker-compose.yml`、`README.md` 与 `test/v191-fixes.test.mjs` 回归测试。

## 1.9.0 - 2026-12-30

### 架构精简与模块整合

- **后端去重与传输统一**：新增零依赖跨运行时 `server-api/http-utils.mjs`（统一 `combineSignal`、CORS、`isAllowedLogoutOrigin`、`isHttpsWebRequest` 与流式文本限长读取）及 `server-api/rate-limit.mjs`（统一滑窗限流与锁定 IP 保留驱逐）；`server-api/proxy-headers.mjs` 统一 Node 与 CF Pages 的过滤头、安全头、缓存归一化与 Referer 映射；`server-api/node-fetch.mjs` 统一 Node 代理/重定向/SSRF/解压传输并赋予独立点播 API `HTTP(S)_PROXY`/`NO_PROXY`/`BLOCKED_HOSTS` 支持，精简 `server.mjs` 与 `functions/proxy/[[path]].js` 大量重复与死代码。
- **前端与资源模块合并**：将 `js/source-autopilot.js` 与 `js/source-benchmark.js` 合并入 `js/source-health.js`（单锁、单启动调度器，移除死代码 `unselectFailedSources`），将 `js/episode-context.js` 与 `js/player-errors.js` 并入 `js/player-enhancements.js`，并在 `js/config.js` 统一 `getDetailApiParamsForSource` 与可播链接正则；删除已冗余的 `css/index.css` 及被 `css/theme.css` 覆盖的旧样式规则，替换 `js/ui.js` 超大内联 SVG 并清理 `js/app.js`/`js/version-check.js` 重复逻辑。
- **Service Worker 与按需加载**：从 SW 预缓存清单移除所有 `/libs/*`（改为运行期纯 `cacheFirst`），将 `libs/sha256.min.js` 改为仅在无 `crypto.subtle` 环境下由 `js/password.js` 按需懒加载。

### Android `1.2.1`（`versionCode 6`）

- `MainActivity` 补全 `onResume`/`onPause` 转发与 `onDestroy` 资源清理（终止工作线程、关闭 DLNA 定时器、安全销毁 `WebView`），为所有 `LibreTVApp` JS 桥接方法增加同源校验（`isSameSite`），并防护已销毁/关闭中页面的回调异常。
- `DlnaClient` 强制限制 SSDP `LOCATION` 与 HTTP/SOAP 目标仅解析为 RFC1918 私网 IPv4 且禁用重定向（防止局域网 SSRF），将起播跳转重试移至独立守护定时线程池。
- 重新构建并发布官方签名手机版 `download/LibreTV.apk`（`1.2.1`）与电视版 `download/LibreTV-TV.apk`（`1.2.1-tv`），同时在 `android/app/build.gradle` 增加临时解码密钥清理钩子。

### P3 体验、安全与运维增强

- **API 与代理细化**：Node 与 CF `/api/auth/logout` 增加 `Origin`/`Sec-Fetch-Site` CSRF 校验（跨站返回 `403`）；Node `/proxy/*` `?probe=1` 与 CF 对齐实现精确 `2 MiB` 干净截断（`200`）并在未压缩 `200`/`206`/`HEAD` 上保留 `Content-Length`；`server-api/api.mjs` 修复 `/api/v1/browse` 空页 `has_more`、无年份地区解析与 `play_path` 边界；`server-api/catalog.mjs` 拦截纯标点查询；`server-api/stream.mjs` 优先显式分辨率变体；CF 代理收紧 `[:,]BANDWIDTH=` 匹配并拒绝非 M3U8 响应体（`502`）；`server-api/node-fetch.mjs` 完善 `NO_PROXY` IPv6 方括号与端口解析。
- **页面性能、无障碍与存储健壮性**：`player.html` 将 `window.__ENV__` 移至 `<head>` 并为全部外链脚本启用 `defer`（同步覆盖 `diagnostics.html`）；`js/modal-accessibility.js` 将焦点陷阱与键盘无障碍扩展至全部 7 个弹窗；`js/source-availability.js` 与 `js/source-hosts.js` 实现源签名缓存键、循环内 `isWanted` 中断与防抖写入/`pagehide` 落盘；`js/player.js` 拒绝 `blob:` 回跳并改用 `SourceSpeed.linkSignals`；`js/experience.js` 补全存储写入异常兜底；`js/index-page.js` 与 `js/ios-install.js` 在鉴权就绪后再触发弹窗/提示；拆分 `manifest.json` 图标 `any`/`maskable` 用途并更新 `about.html` 隐私说明与 2026 版权年份。
- **运维、Docker、CI 与文档**：`scripts/install-api.sh` 改为原子软链切换发布目录，`scripts/libretv-update.sh` 增加 `/server.mjs`（`404`）与 `/proxy/*`（`401`）冒烟校验并与 `scripts/deploy-vps.sh` 统一 `root:libretv` 只读权限；`docker-compose.yml` 强制要求设置 `PASSWORD`，精简 `.dockerignore`，更新 `.env.example` 与 `README.md`；`package.json` 声明 `engines.node >=20`；`.github/workflows/ci.yml` 增加 `npm audit --omit=dev --audit-level=high` 与 Android `lintPhoneDebug assemblePhoneDebug`；修复 `test/v18-hardening.test.mjs` Linux CI 偶发 CONNECT 502 抖动并新增 `test/v19-features.test.mjs`。

## 1.8.2 - 2026-12-29

### 安全加固（Node 与 Cloudflare Pages）

- **Cloudflare Pages 边缘防护**：`functions/_middleware.js` 跳过 `/proxy/*` 与 `/api/*`、按 Web 运行时白名单拦截非公开源码与路径穿越（`/server.mjs`、`package.json`、`android/`、`scripts/` 等返回 `404`）、按精确媒体类型判断 `text/html`（防止 `image/svg+xml; note=text/html` 覆写 `sandbox` CSP）、在 HTML 路由剥离 `If-None-Match`/`If-Modified-Since` 并输出 `no-store` 与基线安全头、修复 `isHttpsRequest` `||` 逻辑。
- **代理响应头与流边界**：新增跨运行时 `server-api/proxy-headers.mjs`，Node `server.mjs` 与 CF `functions/proxy/[[path]].js` 统一剥离 `Strict-Transport-Security`/`WWW-Authenticate`/`NEL`/`Report-To`/`Reporting-Endpoints`/`Referrer-Policy`/`Permissions-Policy`/`Cross-Origin-*` 及 hop-by-hop 头并在写入上游头后重申本站安全头；CF `/proxy/*` 增加 2 MiB 流式文本/KV 限长（`413`）、跳过 `no-store`/`private` 写入 KV、收头即撤 15s 超时避免误杀长流、支持 `onRequestOptions`（`204`）、`HEAD` 透传与非 GET/HEAD/OPTIONS 返回 `405`；CF `/api/v1` 补齐 `isValidPublicUrl`、手动跳转校验与 `CORS_ORIGIN`/`OPTIONS`；CF `/api/auth` 对齐 `SESSION_SECRET.trim()` 与空体 `400`。
- **Node 服务端与 SSRF/隐身模式**：修复 `server-api/node-fetch.mjs` 超限压缩流与取消挂起并增加 `Content-Length` 预检；`server-api/stream.mjs` 在分片与 `#EXT-X-KEY`/`#EXT-X-MAP` `URI` 中剔除 `file://`/`ftp://`/`gopher://` 等非 HTTP(S) 协议（保留 `URI="data:..."`）；`server-api/ssrf.mjs` 封禁 Teredo（`2001:0000::/32`）与 `192.88.99.0/24`、`allowProxychainsDns` 仅限非 IP 域名、`publicLookup` 校验 `BLOCKED_IP_PREFIXES`，双端统一剥离上游 URL 凭据与 `#hash`；`server.mjs` 拆分收头/流式空闲超时（背压暂停不误断）、配置 `headersTimeout`/`requestTimeout`/`keepAliveTimeout` 与 `/api/v1` 并发帽、`STEALTH_MODE=1` 隐藏 `/manifest.json`/`/service-worker.js`/`/cast|watch|offline.html`/`/s=*` 及未配置 `API_KEY` 的 `/api/v1`，并在缺少 `SESSION_SECRET` 时输出启动告警；`server-api/standalone.mjs` 增加 `CORS_ORIGIN`/`OPTIONS` 与 `CONNECT` 套接字错误保护。

### 播放器、选源与网页端核心修复

- **播放与下载稳定性**：`js/player.js` 切集不再误删目标集进度、`errorCount` 仅计启动阶段致命错误、网络错误改为指数退避并在 `401` 时隐藏 `#player-loading`、清理静音提示与旋转计时器并规范化跨源集名匹配；`js/player-download.js` 校验 Range `206` 与 `Content-Range`、`401`/`403`/`404` 停止重试且 `401` 触发 `handleAuthExpired`、强制校验 `#EXT-X-KEY`/`#EXT-X-MAP` `URI`、fMP4 强制保存 `.mp4` 并在无文件选择器时对直链 MP4 走浏览器直下；修复 `js/video-enhance.js`（WebGL 上下文丢失重建与 `texSubImage2D`）、`js/quick-play.js`、`js/danmaku.js`（芒果分片防毒化与 `HH:MM:SS` 解析）、`js/player-enhancements.js`（保留 `/proxy/` 前缀与 10 MiB 预加载上限）、`js/hls-ad-filter.js`（`locate` 解包 `/proxy/`）及 `js/mobile-fullscreen.js`（`touchcancel` 不误 seek）。
- **源测速与自动运维**：`js/source-benchmark.js` 与 `js/source-autopilot.js` 增加断网守卫避免清零历史测速、通过共享锁串行化测速与自动巡检、`weeklySwaps` 尊重用户 `kept` 保留列表、决策前重读最新状态；`js/source-speed.js` 避免二次包 `/proxy/` 并嗅探 `#EXTM3U`；`js/source-health.js` 补全 `body.cancel()`、`401` 回调与存储异常兜底。
- **网页端安全与体验**：`js/config-manager.js` 与 `js/ui.js` 新增 `sanitizeHistoryUrl` 严格过滤历史记录播放链接（阻断 `javascript:`/`data:`/`blob:`/`//` 注入），修复自定义源历史详情请求与 `401` 处理；`js/password.js` 登出清理敏感视图、区分网络错误重试按钮、保留密码原始空白并规范 `authReady` 时序；`js/version-check.js` 移出 `player.html` `<head>` 并在未登录/隐身模式下跳过 GitHub 远端检测；同步修复 `service-worker.js`（纯 `cacheFirst` + 核心预缓存 `addAll`）、`js/onboarding.js`、`js/app.js`、`js/douban.js`、`js/diagnostics.js`、`js/tv-mode.js` 并重新构建 `css/tailwind.css`。
- 同步更新 `VERSION.txt`、`package.json`、`package-lock.json`、`js/config.js` 与 `service-worker.js` 至 `1.8.2` / `202612291544`，并新增 `test/v182-hardening.test.mjs` 回归测试。

## 1.8.1 - 2026-12-29

### Android

- 使用官方发布签名证书重新构建并更新手机版 `download/LibreTV.apk`（`io.github.wxst.libretv`，`1.2.0` / `versionCode 5`）与电视版 `download/LibreTV-TV.apk`（`io.github.wxst.libretv.tv`，`1.2.0-tv` / `versionCode 5`），包含 `MainActivity` 的 `CookieManager.flush()` 登录态持久化修复。
- 同步更新 `VERSION.txt`、`package.json`、`package-lock.json`、`js/config.js` 与 `service-worker.js` 至 `1.8.1` / `202612291335`。

## 1.8.0 - 2026-12-29

### 安全与服务端加固

- 新增零依赖 `server-api/ssrf.mjs`（Node 与 Cloudflare Workers 共用）：修复 `192.0.0.0/16` 误拦（收窄为 `192.0.0.0/24`、`192.0.2.0/24`、`198.51.100.0/24`、`203.0.113.0/24`）、IPv6 嵌入私有地址与 `%zone`、尾部点号域名绕过；默认清空 `BLOCKED_IP_PREFIXES` 以放行 Cloudflare 节点地址。
- `server.mjs` 与 `server-api/auth.mjs`：修复 `HTTPS_PROXY` CONNECT 隧道复用与 TLS SNI/IP-SAN 校验并防止隧道泄漏；修复 64 位十六进制 `PASSWORD` 登录永久 `401`；增加 `SESSION_SECRET` 与 `COOKIE_SECURE` 配置、并发登录限流（每 IP 在途 `<= 2` 回 `429`）、请求体 `5s` 超时（`408`）与保留锁定 IP 的批次清理；强制代理响应 `Cache-Control: private`/`no-store`、精确 MIME 过滤 `image/svg+xml`、流式 `?probe=1` 2 MiB 上限、`HEAD`/`Range`/`206` 处理、安全响应头（CSP/HSTS/Referrer-Policy/Permissions-Policy，移除 `X-XSS-Protection`）、弱 `ETag`/`304`、非 GET 方法 `405` 及可选 `STEALTH_MODE=1` 隐藏非公开路径。
- `Dockerfile` 固定 `node:22-alpine` 与非 root `USER node`，`docker-entrypoint.sh` 安全解码 `PROXY_URL` 凭据并以 `0600` 写入配置。
- Cloudflare Pages `functions/`：`/proxy/*` 改用共享 `ssrf.mjs`、流式透传二进制响应、修复 KV 缓存键与头信息并保留 `#EXT-X-MEDIA` 轨道；`/api/auth/*` 增加 `Content-Type: application/json`（`415`）、`4 KiB` 上限（`413`）、`HEAD /api/auth/status` 与防并发覆盖的 15 次/15 分钟限流；`_middleware.js` 剥离改写后过期 `ETag`/`Content-Length` 并补齐安全响应头。

### 接口、播放器与前端修复

- `server-api/api.mjs`、`stream.mjs`、`catalog.mjs`、`standalone.mjs`：锚定 `switch_line_path` 为 `id`+`index` 并携带 `fallback_*` 参数、兼容分类 `'其他'`、限制 `exclude` 长度 `<= 400`、修复 `max_height` 早退与失败线路二次拉取、容错畸形 M3U8 URI、增加 16 MiB/60 条缓存与并发去重、非阻塞启动探测并对 `TRACE`/`TRACK`/`CONNECT` 返回 `405`。
- 播放器与周边模块：统一 `PlayerUrlUtils`（支持编码后的 `/proxy/...m3u8`），对齐会话 Cookie 预加载与全局 `401` 重认证（避免 `#player-loading` 卡死），修复 `goBack()` 开放重定向、`switchToResource` 参数编码、弹幕芒果窗口节流、fMP4 分片 `#EXT-X-MAP` 过滤与下载、WebGL 资源释放及 `cast-receiver` 地址校验。
- 网页端与清理：修复豆瓣自定义标签 DOM XSS 与导入清洗；新增设置页「退出登录」按钮；将 `window.__ENV__` 移至 `<head>` 并全部启用 `<script defer>`；移除已废弃的 `js/proxy-auth.js` 与 `js/sha256.js`；清理无效 CSS 与动态 HTML 预缓存。

### Android、CI、运维脚本与依赖

- Android `MainActivity` 在 `onPause`/`onDestroy` 安全调用 `CookieManager.flush()`，抽出纯 Java URL 辅助函数并新增 `MainActivityUrlTest`（`versionCode` `5` / `versionName` `'1.2.0'`）；`.github/workflows/ci.yml` 增加 `android-test` 任务。
- 加固 `scripts/{smoke-experience,smoke-quick-play}.mjs`（真实会话 Cookie 登录）、`libretv-update.sh`（去掉 `/tmp` 锁回退、回滚后执行健康检查）、`deploy-vps.sh`（移除重复 `HOST`/`PORT` 行并保留 `STEALTH_MODE`/`SESSION_SECRET`）、`deploy-api.sh`（安全转义临时目录）及 `install-api.sh`（`0.0.0.0`/`::` 自检回环地址）。
- 通过 `npm audit fix` 升级 `postcss-selector-parser` 至 `6.1.6`（`npm audit` 零漏洞）。

## 1.7.1 - 2026-12-28

### 修复

- 独立点播 API（`server-api/standalone.mjs`）：启动与定时探测改为向 `probeSourceTiers` 传入 `fetchText`，修复 1.7.0 中因遗漏参数导致全部资源站探测失败、回落到默认源列表的问题；补充 CLI 启动回归测试。

## 1.7.0 - 2026-12-28

### 架构与依赖精简

- `server.mjs` 重写为零运行时依赖实现（仅使用 Node 内置模块与 `server-api/*`），移除 `express`、`axios`、`cors`、`dotenv`（`package.json` `dependencies` 为空），同步精简 `package-lock.json` 与 `Dockerfile`（运行镜像不再执行 `npm ci` 或包含 `node_modules`）。
- 完整保留 1.6.0 安全加固，并修复反向代理场景下 `X-Forwarded-For` / `X-Forwarded-Proto` 取最右非空项（防止伪造请求头绕过限速）、以及拒绝不支持的 `Content-Encoding`（如 `zstd` 返回 `502` / 抛错）。
- 修复 `docker-entrypoint.sh` 的 `PROXY_URL` 解析，支持可选凭据（`user:pass@`）与方括号 IPv6 地址，错误信息不再输出凭据。

### 接口稳定性与性能

- `server-api/api.mjs` 改进 `switch_line_path` 为无状态 `title` + `exclude`（原源失效时仍可切换线路）并补充旧 `id` + `exclude` 回退与参数校验。
- `server-api/node-fetch.mjs`、`server-api/catalog.mjs`、`server-api/api.mjs` 与 `functions/api/v1/[[path]].js` 支持 `AbortController` 及时取消落败探测与超时请求，仅在调用方显式指定时发送 `Referer`，规范化 `Content-Encoding` 并在流式读取时强制执行 12 MiB 上限。
- 独立 API 启动探测拆分为主备镜像分层（`probeSourceTiers`，每家族最快源优先），并增强 `server-api/standalone.mjs` 失败重试与 `SIGTERM`/`SIGINT` 优雅退出。

### 前端与运维

- 统一 `source-health.js`、`source-autopilot.js`、`source-benchmark.js` 的选源写入路径，单次诊断失败不再静默修改已选源。
- 移除 `watch.html` 的 2.8s 人为等待，点击播放直达 `player.html`，并严格校验 `watch.js` 跳转参数 `returnUrl`/`back` 同源性。
- 修复 `createImagePlaceholder` SVG 文本转义、`api.js` 过期默认源回退、`source-hosts.js` 分流规则误标 `DIRECT`、`version-check.js` 12 小时缓存及 Service Worker `mux-mp4.min.js` 预缓存与 `event.waitUntil`。
- 新增 `scripts/deploy-vps.sh` 与 `scripts/libretv-update.sh`（非 root `libretv` 用户、保留既有环境变量、零依赖每日安全自动更新与失败回滚）；补充动态 CI 语法检查与版本一致性校验；修复 Android `MainActivity` 子路径/端口比较与 `DlnaClient` 1 MiB 响应上限。

## 1.6.0 - 2026-12-28

### 安全加固

- 认证迁移为服务端签名的 `HttpOnly; SameSite=Lax` 会话 Cookie（新增零依赖 `server-api/auth.mjs`，基于 Web Crypto HMAC-SHA256，Node 与 Cloudflare Pages 共用；新增 `/api/auth/status`、`/api/auth/login`、`/api/auth/logout`）。网页 HTML 不再注入密码或哈希，`/proxy/*` 不再接受 `?auth=` 查询参数或依赖本地存储里的哈希。
- Node 服务端加固：`server.mjs` 支持 `HOST` 绑定、禁用 `x-powered-by`、移除全局宽松 CORS（`/api/v1` 独立配置，`/proxy/*` 默认同源且 `Dockerfile`/`.env.example` 不再默认通配 `CORS_ORIGIN=*`）、静态文件改为严格白名单并拦截路径穿越与隐藏文件；`/proxy/*` 增加每 IP 限速、50 MiB 流式体积上限、客户端断开即取消上游请求、仅重试网络错误与 5xx、以及嵌套 `cause` 的 SSRF 拦截识别。
- `server-api/node-fetch.mjs` 扩展 IPv4/IPv6 SSRF 拦截（压缩 IPv4 映射 IPv6、`::ffff:0:0/96`、`::/96`、`64:ff9b::/96`、`240.0.0.0/4`、`%zone` 后缀）并对异常重定向地址安全报错。
- Cloudflare Pages 边缘函数：`/proxy/*` 改为严格校验会话 Cookie、补齐 `.m4s`/`.key`/`application/octet-stream` 二进制透传与 `Range` 转发、剥离上游 CORS 头并对齐私有地址 SSRF 拦截。
- 前端修复：`/api/*` 拦截器仅拦截 `/api/search`、`/api/detail`、`/api/special`；修复已登录用户进入 `player.html` 时 `passwordVerified` 事件重复触发导致播放器二次初始化；修复诊断页会话检测。

### 清理

- 移除未验证的 Vercel / Netlify / Render 遗留平台配置及未使用的 `node-fetch` 依赖。

## 1.5.0 - 2026-12-28

### 变更

- 境内服务器上的点播 API 改为直连资源站，不再经海外网站中转（海外站的域名在境内常常连不上）。`scripts/deploy-api.sh 服务器` 一条命令完成安装或更新。
  - 启动时自动探测能用的资源站，每半小时更新；每一家先用最快的一个，同一家的镜像当备用线路。
  - 去掉 1.4.0 的 `RELAY_URL`、`RELAY_KEY` 和 `/api/v1/source`。
- `play` 前四条线路都不行时，会接着试后面四条。

### 修复

- 分类为「剧情片」的电影不再被当成剧集，网页的类型筛选和 API 都受影响。

## 1.4.0 - 2026-12-28

### 新增

- 点播 API 可以单独部署到境内服务器（`scripts/deploy-api.sh`）：搜索经海外的网站查询，播放列表和去广告由境内服务器处理，解决海外部署经常取不到播放列表、去不了广告的问题。
  - 不含网页，不依赖 npm 包；服务器不用预装 Node 或 Docker。默认只监听本机，key 自动生成。
  - 新增 `/api/v1/source`，供境内服务器中转查询，只能查内置的资源站，同样需要请求头里的 key。

## 1.3.0 - 2026-12-28

### 新增

- 点播 API（`/api/v1`）：给语音助手等程序用的只读接口，可以搜索、看简介和分集、按片名和集数取播放地址、换线路、浏览热门与分类。
  - 只接受 GET；key 只认请求头，写在网址里一律拒绝。使用单独的环境变量 `API_KEY`（至少 16 位），不设置则关闭。
  - `/api/v1/guide` 是给 agent 看的使用说明，`/api/v1/openapi.json` 可直接生成工具。
  - 播放列表会先去广告。资源站不让服务器所在地区访问时，返回原始地址并标明 `verified: false`。
  - Cloudflare Pages 和 Node / Docker 可用；不包含成人资源站。

## 1.2.62 - 2026-12-10

### 修复

- 去广告：如果某一集的正片本身被切成几段一样长的片段，不会再被误认成“重复出现的广告片”而删掉（只有时长不整齐、反复出现的短片段才算广告）。

### 验证

- 用好莱坞往事的真实播放列表逐个核对：过滤后保留的片段顺序和原片完全一致，每个片段和它的时长一一对应，没有打乱。
- 在各资源站共 807 个真实播放列表上对比新旧规则：多删掉的都是已知的广告片段，没有删到正片。
- 在浏览器里实际播放并在开头、中间、结尾跳转，画面连续、片段按顺序加载。

## 1.2.61 - 2026-12-10

### Fixed

- Ad breaks are now removed even when the ad files are named exactly like the episode's own (same directory, same 32-character names).
  - Example: 好莱坞往事 on 优质资源 had five 16–18 s ads, at 8:16, 30:12, 60:30, 100:47 and at the end. 非凡 has the same kind.
  - A short break (≤ 60 s, next to stretches of the episode of at least 2 minutes) now counts as an ad when either:
    - the same clip comes back: another short break has the same segment lengths. The ads are the same few clips spliced in again and again under new names.
    - its frame rate differs: the episode's segment lengths are all whole frames at one rate (for example 23.976 fps), and none of the break's are (for example a 30 fps ad).
  - A short part of the episode itself (same frame rate, not repeated) is kept.
- Long films and dramas with more than 6 ad breaks kept all their ads, because the filter gave up above 6 breaks. The limit is now 12, and the 30 %-of-runtime cap still applies.
  - Several sites splice the same 17.6 s clip in 7–9 times per episode.
  - Checked on playlists from all reachable sources: every new removal is a known ad clip, and no episode content was removed.

## 1.2.60 - 2026-11-12

### Added

- Danmaku settings panel (`js/danmaku-panel.js`), modelled on the "弹幕工具箱" of video sites. It opens from the 弹幕 item in the playback settings and sits inside the player, so it also works in fullscreen.
  - Four vertical bars, which you can drag, tap, or adjust with the arrow keys:
    - 行数: 1–4 lines, ¼ screen, half screen, ¾ screen or the full screen.
    - 不透明度: 20–100 %.
    - 速度: five steps.
    - 字号: five steps.
  - The other settings in the panel:
    - Density: 稀疏 / 适中 / 密集 / 完整. 完整 is new and shows up to 12 comments a second.
    - A show / hide switch.
    - 彩色弹幕: on or off.
    - 恢复默认设置.
  - The choices are remembered on the device. The panel also shows where the comments came from and how many are shown.
  - On a TV, the up / down keys adjust a bar and left / right move between bars. The back key closes the panel.

### Fixed

- Danmaku drifted out of sync on some resource sites.
  - Some resource sites splice ~20 s ad clips into the video. Their file names look like the episode's own files, so the ad filter keeps them, and the comments fell behind by the length of each ad.
  - The player now compares the playlist's sections with the platform's own runtime (Mango TV gives it) and finds the short sections that add up to the extra length. Comments then skip those sections.
  - Example: on one site 第5期上 is 55 s longer than Mango's 68:16, from three ads of 19.6 + 17.4 + 19.6 s.
  - If no such sections add up to within 3 s of the difference, nothing is guessed and the comments keep the platform's timing. The panel says how many seconds of ads were skipped.
- iPhone fullscreen now shows danmaku.
  - The iPhone's system fullscreen player cannot show anything from the page. So while danmaku is on, the fullscreen button uses the page's own fullscreen instead.
  - When the phone is held upright, the player is turned 90° so the video still fills the screen sideways. The progress bar, swipe gestures, double tap and the danmaku panel all follow the turned direction.
  - With danmaku off (or none found for the episode), the button still uses the system fullscreen. The playback settings offer both (网页全屏 / 系统全屏).
  - From the home-screen web app, there is no browser bar at all.

## 1.2.59 - 2026-11-12

### Fixed

- Danmaku for variety shows, Mango TV first. 后会友期 now loads its Mango TV comments (23,659 for 第4期上).
  - For variety shows, 360 lists each episode separately on every platform (第3期上, 加更版, 抢鲜版…) instead of giving one link, and the code only understood the single-link form used by films and series. So variety comments were never found.
  - Resource sites name the same episode in many ways, such as 第20261029期上, 20261029第3期上, 20261029上, 第3期上 and 20261022-01. The player now passes the episode name, and `js/danmaku.js` reads the air date, issue number, 上 / 下 and edition (正片 / 加更 / 抢鲜 / 沉浸版 / 花絮) from it, then picks the best-matching platform episode.
  - Two episodes on the same day are told apart by order (-01 / -02, or 上 → first, 下 → last) or by the closest running time. A name with nothing to go on (just 抢鲜版) is left unmatched rather than guessed.
  - Mango TV: the full episode list (`pcweb.api.mgtv.com/episode/list`) and each month's air dates (`variety/showlist`) are fetched through the proxy.
  - 沉浸版 episodes use the separate 沉浸版 programme.
  - Checked against the real 后会友期 listings of five resource sites: all episode names that carry a date or number map to the right Mango episode.

## 1.2.58 - 2026-10-31

### Added

- Android TV app (`download/LibreTV-TV.apk`, package `io.github.wxst.libretv.tv`): the `tv` Gradle flavor of the same shell.
  - It appears on the TV home screen with a 320×180 banner, always runs landscape and keeps the screen on.
  - It needs only the internet permission (no casting), and it can be installed next to the phone app.
- TV mode on the site (`js/tv-mode.js`). It turns on in the TV app (its User-Agent ends in ` TV`), in known TV browsers (Android TV, Fire TV, BRAVIA, Mi TV/Box and others), or with `?tv=1`; `?tv=0` turns it off.
  - On pages, the direction keys move focus to the nearest button or card in that direction, inside the open panel when there is one. Focus has a large glow that is visible from the sofa, and OK clicks the focused element.
  - Playback fills the screen as soon as it starts:
    - OK: play / pause.
    - Left / right: ±10 s.
    - Up: episodes (focus lands on the current one).
    - Down / menu: playback settings.
    - Media keys: play, pause, rewind, fast-forward, next and previous episode.
  - The player uses the desktop layout (no touch layer, larger danmaku), and the cast and download buttons are hidden.
- Back key (both apps): the page handles it first through `window.LibreTVBack()`. It closes the playback settings, episodes, cast panel, dialogs, settings or history, then exits web fullscreen. Only after that does the app go back or close.
- Download card: the settings show both 下载手机版 and 下载电视版 on Android phones, Android TV and desktop (for sideloading by USB), and highlight the one that fits the current device. iPhone keeps its home-screen hint.
- Both apps are now 1.1.0 (versionCode 4), with the same signing key.

### Fixed

- The 历史 / 设置 buttons in the top bar wrapped their labels into a vertical column at widths around 960 px (for example a TV browser or a narrow window).

## 1.2.57 - 2026-10-31

### Added

- 一键优选 (Settings → 数据源设置): every source is timed on the viewer's own network.
  - Each source gets one search plus a short download of a real video segment (about 1 s, at most 1 MB, using the new quick mode of `SourceSpeed.probeEpisodeUrl`).
  - The fastest 6 normal sources are then selected. Mirrors of one network keep only their fastest member, custom sources are kept, and adult sources are re-picked only when some were selected.
  - The result lists every source's speed. 「撤销这次调整」 restores the previous selection.
- Automatic runs:
  - Once in the background on first visit.
  - A weekly re-test afterwards. It only swaps a selected source that failed or is over 3× slower than an unselected one of the same kind, and says so in Settings, with undo.
- Safeguards:
  - If fewer than 3 sources are playable (most likely a flaky network), sources that at least answer searches fill the selection.
  - On mobile data or Save-Data, only searches are timed.
  - A run that reaches nothing changes nothing.
- The settings source list is sorted by quality (measured speed, then the daily health check) and shows each source's speed. Automatic playback source choice and fallback also prefer faster sources.
- Sources:
  - New libraries: 爱蛋资源, 优质资源.
  - New backup mirrors: 量子资源 (影视工厂), 无尽资源（备用）, 魔都资源（备用）, 新浪资源 (极速 family).
  - Adult: 百万 and 丝袜 were removed (connections reset). Added 奥斯卡, 辣椒, 乐播, 奶香, 鲨鱼, 森林 and 杏吧, plus backup mirrors for 黄色仓库 and 玉兔. Each was checked by downloading a real video segment. souav, 滴滴 and 黑料 answer searches but their videos fail, so they are not added.
  - The defaults migration (`20261031-sources-v4`) drops removed sources from saved selections. It no longer re-adds the defaults for users who have optimised.

### Fixed

- Danmaku:
  - HTML entities such as `&#128014;` are decoded (🐎).
  - Platform emote codes such as `[狗头]`, `[吃瓜]`, `[呆住]`, `[马年大吉]` and two-part `[打卡-打][打卡-卡]` become matching emoji (about 80 known codes plus keyword hints). Unknown codes are dropped, and comments left empty are skipped. Plain brackets like `[0]` stay.
- Speed test: a sample that arrived in a single burst (small file or cache) reported impossible rates such as 333 MB/s. It is now timed from the request.
- The settings button to the diagnostics page is now labelled 诊断页. The new 一键优选 button sits in the source settings.

## 1.2.56 - 2026-10-31

### Fixed

- Android app 1.0.2:
  - On Android 15, apps are drawn edge to edge, so the site's top bar sat under the status-bar icons, and the bottom could hide behind the navigation bar or keyboard. The page now leaves room for the status bar, navigation bar, display cutout and keyboard. Fullscreen video still uses the whole screen.
  - The TV search (SSDP `M-SEARCH`) is sent on every LAN network interface instead of only the system default. Some phones route multicast to mobile data or a VPN, so TVs on the same Wi-Fi never heard the search. Mobile-data and VPN interfaces are skipped.
  - Same signing key, so it installs over 1.0.1.
- When no device is found, the cast panel now says that Apple TV and Mac speak only AirPlay, not DLNA. The README FAQ says the same and suggests an open-source DLNA receiver for testing on a Mac.

## 1.2.55 - 2026-10-31

### Changed

- Android app 1.0.1 asks for two permissions instead of four. It keeps `INTERNET` (the site, playback and cast commands) and `CHANGE_WIFI_MULTICAST_STATE` (finding TVs on Wi-Fi). `ACCESS_NETWORK_STATE` and `ACCESS_WIFI_STATE` were declared but never used, so they are gone. Both remaining permissions are normal install-time permissions with no prompts. Same signing key, so it installs over 1.0.0. The README and `android/README.md` list the permissions and why they are needed.

## 1.2.54 - 2026-10-31

### Added

- Android app (`android/`, published as `download/LibreTV.apk`, about 80 KB). It is a thin shell: a full-screen WebView opens your own LibreTV site, so site updates reach the app without reinstalling. The site address is entered once on first launch and can be changed later from the site's settings. It adds what an Android browser cannot do:
  - **Casting to a TV (DLNA)**. The player shows a 投屏 button. It finds TVs and boxes on the same Wi-Fi that accept DLNA (乐播, built-in TV casting, most Xiaomi / Huawei / Hisense / TCL / Skyworth sets) via SSDP, and tells the chosen one to play the episode over SOAP (`SetAVTransportURI` / `Play` / `Pause` / `Seek` / `Stop`). The TV fetches the stream itself and the phone can lock.
    - A bar under the player offers pause / resume, another device and stop casting.
    - The phone's own playback pauses while casting; switching episodes follows on the TV; the cast starts at the current position.
    - Plain `java.net`, no third-party SDK.
  - Video starts with sound (no tap needed), fullscreen switches to landscape and hides the system bars, and the screen stays on while playing.
  - Links to other sites open in the system browser, and 导入配置 can pick files.
- Site: `js/app-cast.js` (the device picker and cast bar, only active inside the app through `window.LibreTVApp`). The home settings show an App 设置 card inside the app (site address, version, 更换网站地址) and a 下载安卓 App card in Android browsers.
- README: an 安卓 App section, FAQ entries for installing and for troubleshooting casting, and `android/README.md` with build and signing instructions. The signing key is not in the repository.

Checked:
- The DLNA client against a simulated renderer: SSDP discovery finds it, and play with a start position, pause, resume, seek and stop arrive in order with the URL and title escaped correctly.
- 4 JVM unit tests for the description parsing, metadata escaping, seek format and SSDP headers.
- The web flow with a simulated app bridge: search, pick, local pause, the cast bar, pause, episode follow and stop.
- Android lint reports 0 errors, and the release APK's signature verifies.
- It has not yet been tried on a real phone and TV.

## 1.2.53 - 2026-10-31

### Fixed

- The footer's build time did not match the visitor's local time. The `VERSION.txt` stamp was shown as written, and recent stamps were not even the real release time. Stamps now record the release time in UTC, and the footer converts them to the visitor's time zone: this release reads 15:xx in Beijing and 00:xx in Los Angeles.

## 1.2.52 - 2026-10-31

### Added

- iPhone / iPad: how to install the site as an app. iOS has no install button or prompt; web apps are added from the browser's share menu.
  - The home page shows a one-time hint at the bottom ("知道了" hides it for good). The settings panel keeps the same instructions at the top.
  - The wording follows the browser: Safari's share button, Chrome / Edge / Firefox's share button next to the address bar, and in WeChat / QQ / Weibo / DingTalk's built-in browsers, a note to open the page in Safari first.
  - Nothing is shown on other devices or when the site was already opened from the home screen.

### Changed

- Muted autoplay: browsers, iPhone most of all, only allow video with sound after a tap on the current page, and the tap on the home page does not carry over to the player page, so playback starts muted. A 「🔇 点按开启声音」 button now sits on the picture instead of a toast that disappeared. A tap on the button, a tap anywhere on the page or any key restores the sound; the button tap does not also pause the video. Scroll gestures are deliberately not used, since iPhone pauses a video unmuted without a tap.
- README FAQ: installing on iPhone, why iPhone fullscreen cannot force landscape, and why videos may start muted.

## 1.2.51 - 2026-10-31

### Fixed

- iPhone: the fullscreen button only enlarged the player inside the page, with Safari's address bar and toolbars still showing. iPhone Safari cannot put a page element fullscreen (Android and iPad can), only the video itself, so the button now opens the system video player in real fullscreen (`webkitEnterFullscreen`).
  - The system player does not show the site's comments (弹幕) or gesture layer. For those, player settings → 网页全屏 (only shown on such devices) still offers the in-page fullscreen.
  - 画质增强 draws on a canvas over the video, which the system player does not show, so it pauses while in system fullscreen and comes back on exit.
  - Android, iPad and desktop are unchanged.

## 1.2.50 - 2026-10-31

### Security

- Dependency upgrades for GitHub's Dependabot alerts (50 alerts across 10 npm packages; `npm audit` now reports 0):
  - `axios` 1.9.0 → 1.21.0 (high), with its `follow-redirects` 1.16.2 (moderate) and `form-data` 4.0.6 (critical).
  - Through `express` 5.1: `proxy-addr` 2.0.8 (critical), `path-to-regexp` 8.4.2 (high), `body-parser` 2.4.0 (high), `qs` 6.17.1 (moderate).
  - Tailwind build tools: `picomatch`, `brace-expansion` and `minimatch` (high) updated in the lockfile.
  - All are lockfile updates within the declared ranges; `axios` now requires at least 1.21.0.
- `nodemon` is removed: even its latest release depends on a vulnerable `minimatch` 3.x, and npm's only fix was a downgrade to nodemon 1.0.2. `npm run dev` now uses Node's built-in `node --watch server.mjs` (restarts when the server code changes; pages, scripts and styles are read fresh on every request anyway). `nodemon.json` is deleted.

Checked after the upgrade: unit tests pass; `npm ci --omit=dev` (the Docker install) from the new lockfile; the Node proxy end to end (gzip bodies complete, `%2B` / `%26` kept, HTML sent as plain text, `Set-Cookie` dropped, private addresses refused, Range answered with 206); and that axios 1.21 calls the private-address DNS check on every redirect hop.

## 1.2.49 - 2026-10-31

Whole-project audit: bugs found by reading every page's code, each confirmed in the browser or by a test before fixing.

### Fixed

- The adult-content filter (on by default) hid ordinary titles. It matched words such as 成人, 福利 and 情色 anywhere in the title, the synopsis or the genre tags, so 长大成人, 孤儿 (福利院 in the synopsis), 爱情色香味, 摩登家庭 and 铁皮鼓 disappeared from results. Measured on four default sources and eight common words: 147 of 3,733 results were hidden, about 85 of them ordinary titles. Now category words (伦理片, 福利, 理论片…) are matched against the source's category only, and titles only against unambiguous words; synopses and genre tags are not read. Same measurement afterwards: 78 hidden, one of them arguably ordinary. Douban cards are only filtered when the switch is on.
- Home page Douban tags (热门, 最新, 美剧, 动作…) loaded nothing from servers outside mainland China: `movie.douban.com/j/search_subjects` redirects those requests to Douban's bot check, and the third-party fallback (`api.allorigins.win`) no longer answered. Tags now use the same mobile API as the filter panel (`m.douban.com/rexxar`): chart tags via `subject/recent_hot`, genre and custom tags via the recommend tag search. The fallback is removed, 换一批 wraps at the end of short lists, and switching 电影 / 电视剧 starts from the first page.
- Phones: dragging the inline progress bar did nothing, and every tap or drag on it threw `art.seek is not a function` (an old handler called `seek` as a function and stopped the player's own handler). The handler is removed; ArtPlayer's own seeking is used.
- Desktop: double-clicking the picture to go fullscreen also paused the video.
- 继续观看 → 全部历史 opened the history panel and closed it again in the same click.
- Daily source check-up:
  - It stopped adult and custom sources because they returned no result for the probe title. For those, only being unreachable counts now.
  - 恢复 on a stopped source did not stick (the next run stopped it again). A source restored by hand now stays on.
  - A run where most sources are unreachable (offline, proxy down) is no longer recorded.
  - The diagnostics page's 检测源 no longer unselects sources when most checks fail, and never leaves none selected.
- Safari 17+ (iPhone, Mac): right after hls.js attached through its own `<source>` element, the AirPlay helper replaced that element's address with the playlist, so Safari played the stream natively and the ad filter, quality menu and stats were bypassed. AirPlay now gets a separate HLS `<source>` after hls.js's. Not tested on a real Safari here.
- The 「已从 xx 继续播放」 hint was added to a hidden section and never seen; it now shows on the picture, also in fullscreen.
- 画质增强: if the GPU dropped the WebGL context, the picture stayed black with sound. It now falls back to the plain picture and says so.
- 换源 matched other sources' copies by title only, so for remakes (红楼梦 1987 / 2010) it could switch to a different work. The release year must now agree within a year when both sides have one.
- A damaged `selectedAPIs` / `customAPIs` value in local storage stopped the home and player scripts. It now falls back to the defaults.
- Config export now includes 稍后看, custom Douban tags, the Douban filter, danmaku / enhance / speed / skip settings and the check-up state. Imports skip values of the wrong shape instead of storing them, URL import accepts files served as `text/plain` (GitHub raw), and import errors show their real reason.
- 重试 did nothing for MP4 or natively played video; it now reloads and returns to the same position.
- The progress-bar preview lived outside the element that goes fullscreen, so in fullscreen it was invisible yet still downloaded preview segments.

### Security

- Proxy responses (Cloudflare, Node/Docker, Vercel, Netlify) are served from the site's own origin, and upstream pages, scripts, `Set-Cookie` and `Service-Worker-Allowed` were passed through, so a crafted proxy link could run script on the site or install a service worker. HTML / script responses are now sent as plain text, those headers are dropped, and every proxied response carries `X-Content-Type-Options: nosniff` and a sandboxing `Content-Security-Policy`. Vercel and Netlify no longer forward the visitor's Referer upstream.
- The player's 上一页 followed any `returnUrl`, including `javascript:` links and other sites; only same-site addresses are followed now (also for the saved last page).
- Custom source names / addresses and the episode number in viewing history were inserted into the page unescaped, so an imported config could run script.

### Fixed (Node.js / Docker only)

- Setting only `PASSWORD_HASH` (as the README describes) left the pages without a password and showed 「必须设置密码」.
- Compressed upstream responses were cut short: the original `Content-Length` was forwarded after decompression.
- Proxied addresses were URL-decoded twice, breaking links containing `%2B`, `%26` and the like.
- The private-address block missed `127.0.0.2`, `[::1]`, link-local / cloud metadata (`169.254.169.254`, `100.100.100.200`) and redirects. Every connection, redirects included, now checks the resolved address (skipped when an outbound `HTTP(S)_PROXY` resolves names).
- Range requests were not forwarded (MP4 seeking through the proxy) and speed tests (`probe=1`) downloaded whole files; both now behave like the Cloudflare proxy.
- Site pages, scripts and styles were cached for a day, so after an update browsers mixed new pages with old scripts. Only `libs/` and `image/` keep the long cache.

### Changed

- The service worker cached every visited page address, query string included (one copy per video watched); pages are now cached by path, and offline fallbacks no longer hand an HTML page to failed script or data requests.
- Removed unused code (old aggregated search, Douban tag fetch, search helpers, a status widget, a redundant proxy auth check) and two unused upstream images (`image/nomedia.png`, `.psd`, 256 KB).

## 1.2.48 - 2026-10-31

### Added

- 弹幕 (on-screen comments). For the title and episode being played, the player looks the work up on 360 影视 (`api.so.360kan.com`), takes the same episode's page on Tencent Video, iQiyi or Mango TV, and loads that episode's public comments: Tencent and iQiyi straight from the browser (both allow cross-origin reads), Mango TV through the site's proxy. Youku is not used (its comment API needs signed requests) and 360 rarely lists Bilibili. Films on several platforms use the one with the most comments. Rendering uses ArtPlayer's official danmaku plugin (`libs/artplayer-plugin-danmuku.js`, v5.3.0, MIT) without the send box.
  - Player settings → 弹幕: 关闭 / 稀疏 / 适中 / 密集, at most about 1 / 2 / 4 comments a second, keeping the most liked ones and dropping very long or repeated ones; remembered, and `D` toggles it. Phones show smaller text in the top half of the picture.
  - Segments near the playback position load first, so comments usually appear within about 3 seconds while the rest fills in; a new episode loads its own comments. The setting and 统计信息 show the platform and count, or that none were found.
  - Measured: 漫长的季节 episode 1 had 82,896 comments on Tencent Video (8,632 shown at 适中), 狂飙 loaded from iQiyi, 乘风破浪 from Mango TV.

### Fixed

- `js/api.js` treated every URL whose path starts with `/api/` as this site's own API, on any domain, which swallowed other services' requests (such as iQiyi's `pcw-api.iq.com/api/…`). Only same-origin `/api/` requests are handled now; `Request` objects are read correctly too.

## 1.2.47 - 2026-10-28

### Fixed

- Phone fullscreen showed two progress bars after tapping 更多: it switched on the player's own control bar, with its progress bar, while the fullscreen layer's bar stayed visible. 更多 now opens the player settings (speed, 画质增强, 统计信息, skip intro/outro…) above the fullscreen progress bar, on a solid, scrollable panel; tapping the picture closes it, and swipe gestures no longer start inside the panel.
- A phone held sideways (not fullscreen) showed a player taller than the screen, with its control bar below the bottom edge. In short landscape screens the player now fits the screen height.

## 1.2.46 - 2026-10-28

### Changed

- README rewritten around what the project does today: a feature overview (search with merged versions, automatic source choice, ad filtering, 画质增强, MP4 download, stats panel, daily source check-up, PWA, OpenClash rules), screenshots and a before/after comparison made from test streams, step-by-step deployment for Cloudflare Pages, Docker, Docker Compose and Node.js, an environment variable table, post-deployment checks, how to update, and an FAQ. The version badge now reads `package.json`.
- Docker: `docker-compose.yml` builds the image from this repository (`docker compose up -d --build`) instead of pulling the upstream `bestzwei/libretv` image, which has none of this fork's features; it documents `PASSWORD_HASH` and `PROXY_URL`. The Dockerfile installs with `npm ci --omit=dev` (the old `--only=production` flag is deprecated). Verified by building the image and running it: pages and new assets are served, the password is injected as a hash and the proxy answers 401 without it.

## 1.2.45 - 2026-10-28

### Added

- 画质增强 → 低画质修复, for TC copies and low-bitrate sources. Before upscaling it smooths compression blocks and noise with an edge-preserving filter at source resolution (small brightness steps are smoothed, real edges stay), and stretches a washed-out picture with automatic levels: about once a second a 64×36 thumbnail gives the 1st and 99th luma percentile, ignoring letterbox black, bounded (black point at most 0.2, white point at least 0.75, a range of at least 0.5) and blended in gradually so it never flickers; saturation is lifted by 10%. Then FSR upscaling with gentle sharpening. On a degraded test clip it widened the brightness range from 91–194 to 66–228, restored colour, and kept fine noise near the original level even after the contrast stretch, where 标准 doubled it; on a well-exposed clip it changed little (range 37–218 → 29–226, detail unchanged).

## 1.2.44 - 2026-10-28

### Added

- Player 画质增强 (player settings → 画质增强: 关闭 / 标准 / 锐利), independent of the graphics card brand and the same on Windows, macOS, Android and iOS. It runs AMD FidelityFX Super Resolution 1.0 (MIT) in the browser through WebGL2: EASU upscales edge-aware to the displayed size in device pixels, then RCAS sharpens with noise detection. 标准 sharpens moderately, 锐利 fully (old or soft sources, animation). Frames are drawn only when the video presents a new one (`requestVideoFrameCallback`), the choice is remembered, and the stats panel shows the mode and sizes. If frames start dropping, it first draws at 1× device pixels and then turns itself off with a notice; browsers without WebGL2 do not show the option. Off by default. Picture-in-picture and iPhone's system fullscreen show the original picture.

## 1.2.43 - 2026-10-28

### Added

- Desktop player: a 下载 button between 换源 and 更多 (not shown on phones and tablets). 下载本集（MP4） downloads the current episode's segments (four at a time, with retries), removes ad segments as playback does, decrypts AES-128 segments and saves one MP4 named after the title and episode. TS streams are converted with mux.js 7.1.0 (Apache-2.0, `libs/mux-mp4.min.js`, loaded only when needed), restarting the timeline at every discontinuity so the file plays straight through; fMP4 streams are joined directly. Chrome and Edge write to the chosen file while downloading; other browsers save the file when it is complete. A panel at the bottom right shows progress, size, speed and time left, and can cancel; streams mux.js cannot read (such as H.265) can be saved as TS instead. 复制视频地址 copies the m3u8 address for download tools such as IDM or N_m3u8DL-RE.

## 1.2.42 - 2026-10-28

### Added

- Player 统计信息, modelled on YouTube's "Stats for nerds": title and episode, source and video CDN host, viewport and dropped frames, current and highest resolution, video and audio codecs, measured bitrate, volume and speed, connection speed, network activity and buffer health with one-minute graphs, segment count with average time to first byte and download time, data downloaded for this episode, ad segments removed, progress, and player versions. Open it from the right-click menu or, on any device including phones, from the player settings. It refreshes every second while open, stays open across episodes and closes with its ✕ button or Esc.

### Fixed

- ArtPlayer's own video info panel could not be closed: the player's tap-to-pause handler took the click on its [x] and paused the video instead. The menu entry now opens the new panel, and clicks inside either panel no longer reach play/pause, long-press speed-up or fullscreen gestures.

## 1.2.41 - 2026-10-28

### Changed

- Player page: the recommendation section now shows Douban's "people who liked this also liked" titles for the video being played (for example 漫长的季节 → 边水往事, 狂飙, 隐秘的角落), in Douban's order. The Douban ID comes from the source, or from another source's copy of the same title when the current source lacks it, and is kept for the title so a source switch shows the same list. Titles without a Douban entry fall back to Douban's popular titles of the same genre and region (for example 中国大陆 · 犯罪). The heading says which one is shown. Recommendations no longer use a broad popularity list or the current source's latest uploads. Titles no selected source can play are still removed.
- Douban cards for titles Douban has not rated yet (too few ratings) show a muted 暂无评分 label instead of nothing, so a missing score is not mistaken for a loading problem. With 高分优先 these titles come after all rated ones.

### Fixed

- Douban titles without a poster yet showed Douban's generic grey picture. When a selected source has the title, its own cover is shown instead (home page cards and player recommendations). The availability check now remembers that cover.

## 1.2.40 - 2026-10-28

### Changed

- Search results that merge the same title from several sources now show every version on the card, by category and best first (for example `HD · 正片 · TC`), instead of only the first source's note.
- The 来源 list of a merged result tags each source with its version (HD, 正片, 更新TCV2…), clear versions first and camera copies highlighted; the player's 换源 list shows the same tags.
- Quick play prefers clear versions: 4K/蓝光/1080P, then HD, then 正片 and other notes, then TC/TS/抢先 copies; within a version the most reliable source wins. A copy being watched still comes first so playback resumes. When the first answer is a TC/TS copy, quick play waits up to 3 seconds for slower sources to offer a clear one, and automatic retries follow the same order.

## 1.2.39 - 2026-10-28

### Changed

- Pages load much faster: Tailwind classes are now prebuilt into `css/tailwind.css` (about 28 KB) instead of being compiled in the browser by a 407 KB runtime on every visit. On a throttled phone, first paint on the home page drops from about 1.3 s to 0.34 s and on the player page from about 1.16 s to 0.31 s; script time on the home page drops from 418 ms to 48 ms. Rendering is unchanged, verified element by element against the previous version. Run `npm run build:css` after changing Tailwind classes; `npm test` reports a stale file.
- About page: the header now matches the rest of the site (brand mark, centred title, home button) instead of squeezing the logo and title together on phones.

### Fixed

- The offline page (shown when the network is unavailable) had no styles because it never loaded Tailwind; it now renders as designed.

## 1.2.38 - 2026-10-28

### Changed

- Douban filter: shorter region labels, using the short region names that Douban's recommend API also accepts.

## 1.2.37 - 2026-10-28

### Added

- Daily source check-up in the browser, measured from the viewer's own network. Once a day the home page quietly searches each built-in source (and selected custom ones), keeps a short history, and shows a status dot next to each source in Settings. A selected source that has switched off keyword search (two days) or failed three days in a row is stopped automatically. When the stopped source has a healthy mirror of the same network, the mirror takes its place. Built-in sources that stay healthy and are not mirrors of a selected one are suggested. Every action can be undone from a notice in Settings.
- Sources are ranked by recent health and real playback quality (time to first frame, stalls) for quick play and for the source list of a grouped search result.
- Settings → 路由器直连规则 generates OpenClash DIRECT rules (`- DOMAIN-SUFFIX,域名,DIRECT`) for source APIs, video CDNs, poster hosts and Douban, ready to paste into OpenClash custom rules. CDN and image domains are learned from search results and played segments, because they rotate often (for example lzcdn28 → lzcdn29). Adult sources are listed in a separate section.
- `npm run evaluate:sources` (`scripts/evaluate-sources.mjs`) evaluates every built-in source plus optional candidates: search hit rate on six popular titles, latency, library size, last update, playlist and segment reachability, and ad breaks.

### Changed

- Source list review (October 2026): 卧龙, 飘零, 豆瓣资源 and 新浪 are removed. They no longer answer keyword searches (an anti-bot page, a Cloudflare challenge, "forbids keyword search", "server busy"). 非凡影视, 暴风资源 and 360资源 are added.
- Default sources are now 影视工厂, 非凡影视, 暴风资源, 极速资源 and 无尽资源. Existing users keep their choices: removed sources are dropped and the new defaults are added once.
- 极速, 虎牙, 光速, 金鹰, 红牛 and 豪华 are mirrors of one network (same catalogue and IDs, different CDNs). They are marked 同源 in Settings, and only one of them is selected by default.
- Opening a Douban recommendation no longer forces 豆瓣资源 (or any source) into the selection unless no searchable source is selected at all.

## 1.2.36 - 2026-10-28

### Added

- Douban recommendations hide titles that no selected source can play. Each card is checked in the background, source by source: the title must match, the release year may differ by at most one, the kind must fit (a film is not a same-name short drama), and the source must list a direct video URL. Results are cached (found: 3 days, missing: 6 hours). A note shows how many were hidden, with a button to show them dimmed, and the filter view loads another page when too few remain. The same check removes unplayable Douban items from the player page's 同类型推荐.
- Player page synopsis shows the Douban rating with a link to the Douban page, using the Douban ID and score that sources already provide.
- Player page header matches the home page and has a search box (an icon that expands on narrow screens) that opens search results without going back first.

### Changed

- Broken covers fall back to the same title's cover from another source, then to the Douban poster (looked up once by Douban ID and cached), instead of a grey placeholder. This matters for sources whose image host no longer resolves.
- Recommendation cards and Douban cards only show a rating that comes from Douban. Sources' own scores (often 1.0 or 10.0 placeholders) and "暂无" badges are gone.
- Long cast lists are clamped to two lines with an expand button.
- On phones, 同系列作品 and 同类型推荐 scroll horizontally, which roughly halves the page length.
- The 选集 button in the info bar is hidden on wide screens, where the episode column is already beside the player.

### Fixed

- Player errors no longer show the loading spinner on top of the error text, and on phones the error message and buttons fit inside the small player.

## 1.2.35 - 2026-10-28

### Changed

- The home page opens straight onto content. The large logo, tagline and "FREE" badge are replaced by a slim sticky top bar: brand on the left (click to return home), the search box in the middle, and History and Settings on the right. The bar stays visible while scrolling, so you can search from anywhere on the page.
- Recent searches appear in a dropdown under the search box when it is focused, and close when you type, search, press Esc or click elsewhere. On phones the dropdown spans the full width.
- On phones, 继续观看 is a horizontal swipe row instead of a stack of full-width cards, so recommendations start near the top of the screen.

## 1.2.34 - 2026-10-27

### Added

- Home page Douban section has a 筛选 panel that combines genre, region, year or decade, and sort (综合排序 / 近期热度 / 最新上映 / 高分优先), for example 欧美 + 2026 + 高分优先. TV adds 电视剧 / 综艺 as a format with its own genres. Results load 24 at a time with 加载更多, cards show year and region, and the chosen filters are remembered. Picking a quick tag returns to the tag view. It uses the same recommend API as Douban's own explore page, through the site proxy.
- Search results have a filter and sort bar: kind (电影 / 剧集 / 动漫 / 综艺 / 纪录片 / 短剧, with counts), year, region, and sort by relevance, newest year, rating or most recently updated. Kinds and regions are normalised across sources ("国产动漫" and "中国动漫", "大陆" and "中国大陆"), and genre-only type names fall back to the episode count. Cards show the rating when a source provides one.

### Changed

- Search results are ordered by relevance instead of alphabetically: exact titles first, then titles starting with the query, shorter titles before long spin-offs, then newer releases.
- Search card buttons no longer wrap or get cut off in the four-column layout. "查看来源" is now "来源", and long source names are truncated.

## 1.2.33 - 2026-10-27

### Fixed

- Titles containing an apostrophe (for example "Grey's Anatomy") no longer break the episode buttons in the detail dialog or the entries in the viewing history. Values in these inline handlers are now encoded as JavaScript literals, so a title returned by a source can no longer inject script.
- Detail fields from sources (type, year, area, director, actors, remarks, synopsis) are reduced to plain text and escaped before display instead of being inserted as raw HTML.
- Playback that breaks off mid-episode (a segment that keeps failing, a dropped connection, a decoding error) is now recovered: network errors retry with backoff (1, 2, 4, 8 s), media errors are repaired, and after repeated failures a small notice offers retry or switching sources instead of an endless spinner. Reconnecting to the network retries automatically.
- Switching sources no longer stores "未知视频" as the current title.

### Changed

- Ad filtering now removes ad breaks spliced into playlists: short runs of segments between discontinuity markers that come from another host or directory, or have a different file-name pattern. Ambiguous playlists are left untouched, and discontinuity markers are kept, because deleting them (the previous behaviour) left the ads in place and could scramble timestamps.
- Search fetches at most 10 result pages per source, three at a time, instead of up to 50 pages at once, to avoid rate limiting by sources and needless proxy requests. Background lookups in the source picker stop when the dialog closes.

## 1.2.32 - 2026-10-27

### Changed

- The footer shows the release number together with the build time, for example "版本: v1.2.32（2026-10-27 16:30）", including when the update check fails.

## 1.2.31 - 2026-10-27

### Added

- Keyboard shortcuts: Space/K play-pause, J/L ±10 s, M mute, N/P next/previous episode, [ / ] speed, 0–9 jump to 0–90%, W web fullscreen, and holding → plays at 3x until released (a short press still seeks +5 s). Press ? for a shortcut help panel, also reachable from the settings panel on desktop. Volume, speed and mute changes show their new value. Browser shortcuts with Ctrl/Cmd are left alone.
- Touch: double-tap the left or right third of the video to seek ±10 s; the middle plays or pauses. In mobile fullscreen, a horizontal swipe seeks with a time preview (up to two minutes per screen width), and long-press 3x speed now works there too.

### Fixed

- Seeking (dragging the progress bar, swiping or jumping by keyboard) no longer jumps back to the last saved progress point when the video buffers again. Saved progress is now restored only once per load.
- Long-press speed works after Artplayer moves the player into its fullscreen layer, and a swipe cancels a pending long press.
- The player's theme color matches the site theme. The episode counter appears once, in the info bar, including the episode name.

## 1.2.30 - 2026-10-27

### Added

- Skip intro and outro per title: in the player settings panel (also in fullscreen), mark "片头结束" and "片尾开始" while watching. Every episode of that title then skips the intro and moves on at the outro. The outro is stored as time before the end, so it fits episodes of different lengths, and the feature can be switched off.
- The next episode's playlist, init segment and first segment are fetched during the last minute of an episode, so switching starts faster. On data-saver or low-resource devices only the playlists are fetched.
- Desktop playback offers web fullscreen (网页全屏). Touch devices keep a single fullscreen path.
- On screens 1280px and wider, series show an always-visible episode column beside a larger player.

### Fixed

- Skipping, preloading and the next-episode countdown wait for the new episode's metadata, so the previous episode's position can no longer skip an extra episode or flash the countdown during a switch.

## 1.2.29 - 2026-10-27

### Added

- An in-player episode list (选集) opens from the control bar and from mobile fullscreen, so episodes can be picked without leaving fullscreen. Variety-show episodes named by date or title show their names; plain numbered names show just the number.
- A visible speed (倍速) button sits in the control bar, and the chosen speed is remembered across episodes, reloads and titles. The temporary long-press 3x speed is not remembered.
- During the last seconds of an episode a card shows the next episode with a countdown, Play now and Cancel. Cancel stops the automatic next episode for that episode.

### Fixed

- Switching episodes quickly no longer mutes playback or shows the "已静音自动播放" notice. Only a real autoplay-policy block mutes.
- On touch screens a single tap shows or hides the controls and a double tap plays or pauses, instead of a single tap pausing.
- Shortcut hints appear centered over the video, including in fullscreen, and show the actual play state.
- The left arrow key in the first five seconds returns to the start.

## 1.2.28 - 2026-10-12

### Added

- Recommendation posters show a bottom-left star rating, matching home-page cards.
- Touchscreen fullscreen playback uses tap-to-show controls, a dedicated center play/pause button, a seek bar, and swipe gestures for video brightness and media volume. Other player controls remain available through More.

### Fixed

- Fullscreen gestures and controls stay attached to the video when Artplayer moves it into its fullscreen layer.

## 1.2.27 - 2026-10-12

### Added

- The player page shows the current video's synopsis, metadata, and optional cover below playback.
- Related titles place other seasons or film installments first in release order, followed by same-type recommendations.
- Recommendations use source popularity when available, then ratings and newer releases; the popular feed fills sparse source catalogs without delaying playback.

### Fixed

- Matching franchise titles from multiple sources are deduplicated, and the current work, trailers, and commentary are excluded.

## 1.2.26 - 2026-10-12

### Added

- Home page shows unfinished videos with episode and progress, and supports a local Watch Later list.
- Search reveals fast source results immediately and groups matching title, year and type into one card with source choices.
- Playback records local startup and stall performance to prefer reliable sources without delaying first play.

### Changed

- Player actions are grouped into source, episode and more controls; source choices use a compact, live speed list.
- Playback status clears only after video starts. Episode lists are isolated by tab and verified against the current source for shared links.

### Fixed

- Slow search sources no longer block fast results; stale search responses cannot replace a newer query.
- Automatic retries are bounded, and a user-selected source is never replaced automatically.

## 1.2.25 - 2026-10-11

### Added

- One-click playback from homepage and search cards, verified history resume, and conservative version matching.
- Startup recovery tries at most two alternate sources, while manual source, episode and detail controls remain available.
- Mobile fullscreen attempts landscape orientation and releases the lock on exit; unsupported browsers retain native playback.

### Fixed

- Cross-source episodes use labels instead of array positions, with explicit selection when no safe match exists.
- History entry preserves title identity and episode metadata for later resume.

## 1.2.24 - 2026-10-10

### Fixed

- Douban recommendations load once when the home page opens. Previously the list was fetched and rendered twice, or four times after the password check re-ran initialization, so every cover image loaded again.
- `initDouban()` now runs its setup once, and later calls only refresh visibility. In-flight Douban list requests are shared per URL, so switching tags A → B → A reuses the first request. Only the latest selection renders.

## 1.2.23 - 2026-10-10

### Fixed

- Source speed checks are now accurate. They read the complete HLS playlist (long playlists used to be cut at 64 KiB, leaving a broken segment URL), sample an early real media segment for up to 2.5 s or 2 MiB, and report throughput measured from the first byte separately from connection latency.
- Speed samples run one source at a time so sources no longer compete for bandwidth.
- Each source now shows a smoothness verdict (流畅 / 较流畅 / 可能卡顿) that compares throughput with the stream bitrate, taken from the master playlist or estimated from segment size and duration. The best source is marked 推荐, and the player's resource switcher ranks sources the same way.
- The home page no longer reloads itself on the first visit or after a release. The service worker no longer forces a reload when it takes control, and app scripts and styles are now fetched network-first so a new release applies cleanly on the next navigation. The service worker also no longer intercepts third-party requests such as posters.

### Changed

- The Cloudflare Pages proxy speed probe now allows ranges up to 2 MiB.

## 1.2.22 - 2026-10-10

### Changed

- Redesigned the UI with a modern theme: animated aurora background, glassmorphism panels, gradient accents and refined motion across the home, player, about, diagnostics and offline pages.
- Rebuilt the home page hero, search bar, Douban section, side panels and footer; all element IDs and handlers are unchanged.
- Added `css/theme.css`, which also restyles script-generated cards, tags, episode buttons, modals and toasts without changing JavaScript, and respects `prefers-reduced-motion`.

## 1.2.21 - 2026-10-10

### Fixed

- Source speed checks now sample the same direct media path used for playback, with the authenticated proxy as a clearly labeled fallback.
- When neither path can be measured, the source stays selectable and shows an inconclusive speed status rather than claiming playback is unavailable.

## 1.2.20 - 2026-10-10

### Added

- Movie details now show each matching source immediately and update its source speed as a small media sample completes.
- Resource switching in the player now shows actual sampled transfer rates instead of API response times.

### Changed

- Cloudflare Pages proxy streams authenticated, uncached range probes capped at 64 KiB so source comparisons do not buffer full media files.

## 1.2.19 - 2026-09-23

### Fixed

- Fixed version checks to use the maintained repository and GitHub API with a Raw fallback.
- The footer now keeps showing the deployed version when the remote update check is unavailable.

## 1.2.18 - 2026-09-23

### Fixed

- Restored the centered paused-play icon and ArtPlayer's loading-state visibility by removing conflicting mask overrides.

## 1.2.17 - 2026-05-12

### Fixed

- The player cast button now hides when the current browser or device reports no available native cast target.
- Removed inactive aspect ratio and flip player controls that did not affect playback reliably.

## 1.2.16 - 2026-05-12

### Fixed

- Fixed player control menu clicks so playback surface handling no longer pauses through settings submenus.
- Removed duplicate player controls from the bottom bar while keeping the rightmost fullscreen path and mobile landscape lock.
- Fixed the resource switch modal so it remains visible when opened from fullscreen playback.

### Changed

- Kept the top cast button and added a same-origin Presentation API cast receiver fallback before Remote Playback.
- In mobile portrait playback outside fullscreen, the bottom bar now keeps only settings, picture-in-picture, and fullscreen visible.

## 1.2.15 - 2026-05-12

### Changed

- Updated the about and privacy page GitHub repository link to the maintained `wxst/LibreTV` repository.
- Updated the privacy complaint contact email to `9991818@gmail.com`.

## 1.2.14 - 2026-05-12

### Changed

- Fixed the player play/pause hotzone so normal video-surface clicks toggle playback from the correct visual center.
- Added a top in-player native cast button with Remote Playback and AirPlay fallback.
- Added `Alt+Enter` fullscreen, mobile landscape orientation locking for landscape videos, and HLS quality controls.

## 1.2.13 - 2026-05-12

### Fixed

- Fixed player resource switching after search relevance helpers moved out of the player page load path.
- Player resource switching now falls back to the default selected sources when no local source selection exists.
- Added empty-state handling when no switchable resources are found.

## 1.2.12 - 2026-05-12

### Changed

- Upgraded the bundled ArtPlayer and hls.js player libraries for the modernized player stack.
- Increased HLS buffering on capable devices while keeping a conservative fallback for mobile, low-memory, or data-saver clients.
- Refreshed the player surface with progress-preview UI, autoplay fallback, and source switching that resumes from the current playback time.

## 1.2.11 - 2026-05-12

### Fixed

- Search results now require title relevance so sources that ignore keywords cannot flood unrelated adult content into normal searches.
- The `成人视频` home tag now loads latest entries from selected adult sources instead of querying Douban as a normal tag.
- Normal Douban home categories now filter adult-looking cards and keep adult content isolated to the dedicated adult tag.

## 1.2.10 - 2026-05-12

### Changed

- Yellow content filtering now skips adult sources before searching and filters adult-looking results by title, type, remarks, content, and source.
- When yellow content filtering is disabled, adult results use a dedicated `成人视频` badge instead of mixing adult categories into normal result labels.
- The settings panel no longer embeds the source health report; its diagnostics entry is now labeled `检测源`.

## 1.2.9 - 2026-05-12

### Changed

- Source health checks now run up to 10 probes concurrently to reduce waiting time.
- Failed selected sources are automatically unchecked and saved after a health check.

## 1.2.8 - 2026-05-11

### Changed

- Source health checks now cover all built-in and custom sources instead of only the default selected sources.
- Renamed the settings action from `检测默认源` to `检测源`.

### Fixed

- Loaded the shared modal stylesheet on the home page so the first-run guide opens as a centered overlay instead of appearing in page flow.

## 1.2.7 - 2026-05-11

### Added

- Added GitHub search and migration intake documentation for repository-only outreach.
- Added an upstream migration issue template and issue/discussion entry points for users coming from archived LibreSpark/LibreTV.
- Added release notes for the GitHub search and migration intake update.

### Changed

- Strengthened README search positioning for LibreTV Revival as a maintained self-hosted fork of archived LibreSpark/LibreTV.

## 1.2.6 - 2026-05-11

### Changed

- Clarified the GitHub outreach runbook after verifying the archived upstream repository is read-only and cannot accept new issue comments.
- Updated README outreach wording to route migration users through repository metadata, releases, and this repository's Discussions when upstream issue replies are blocked.

## 1.2.5 - 2026-05-11

### Added

- Added an upstream migration and FAQ guide for users coming from the archived LibreTV repository.
- Added GitHub release notes and upstream issue reply guidelines for repository-only outreach without public deployment URLs.

### Changed

- Strengthened README positioning around the maintained self-hosted fork and GitHub-first migration entry.

## 1.2.4 - 2026-05-11

### Added

- Added verified optional adult API sources from upstream PR triage; they are marked `adult: true` and remain disabled by default.

## 1.2.3 - 2026-05-11

### Added

- Imported useful upstream PR learnings: optional Docker outbound proxy support via `PROXY_URL`.
- Added verified optional API sources from post-maintenance upstream PRs while keeping the default selected sources unchanged.

## 1.2.2 - 2026-05-11

### Changed

- Removed local agent notes from repository tracking and ignored `agent.md` so development environment state is not published to GitHub.

## 1.2.1 - 2026-05-11

### Changed

- Removed public site URL metadata from the current codebase and added a guard test to prevent deployment URLs from being reintroduced.
- Documented PR-first maintenance for `main` and Cloudflare preview deployment privacy settings.
- Removed obsolete upstream sync, auto-version, Docker publish, and unconfigured spam workflows that could interfere with protected `main` maintenance.

## 1.2.0 - 2026-05-11

### Added

- Added source health checks with search, detail, and playable m3u8 probes for default sources.
- 新增源健康检查：默认源会检测搜索、详情和 m3u8 可访问性。
- Added a diagnostics page for password, proxy, PWA, and source status without exposing secrets.
- Added first-run guidance for password setup, source selection, PWA install, and config backup.
- Added an optional browser smoke script for manifest, diagnostics, service worker, and basic page checks.

### Changed

- Config import/export is now versioned, validated, and migrates old `1.0.0` exports to `2.0.0`.
- Player failures are classified into source, m3u8 403/404, proxy, timeout, and browser support errors with a one-click source switch action.
- Split source health, playback error classification, and config storage logic into focused modules.

## 1.1.5 - 2026-05-11

### Added

- Added the public maintenance foundation: refreshed README, roadmap, changelog, issue templates, pull request template, and CI.
- 公开维护基础：补齐 README、ROADMAP、CHANGELOG、issue 模板、PR 模板和 CI。
- Added explicit release rules requiring every user-visible change to bump package metadata, `SITE_CONFIG.version`, `VERSION.txt`, and this changelog.

### Changed

- Repositioned this repository as a maintained continuation of the archived upstream project.
- Updated contributor guidance for the current repository, Apache-2.0 license, security boundaries, and self-hosting expectations.

## 1.1.4 - 2026-05-11

### Added

- Added installable PWA metadata, maskable icons, service worker registration, and offline app shell.

### Changed

- Kept API, proxy, m3u8, and media requests network-only while caching only the application shell.

## 1.1.3 - 2026-05-11

### Changed

- Refreshed default video sources after probing search, detail, and playable m3u8 behavior.
- Removed invalid placeholder and unreachable sources from the user-visible list.

## 1.1.2 - 2026-05-11

### Fixed

- Preferred directly playable m3u8 sources over share pages when parsing MacCMS detail responses.
- Repaired stale player URLs by resolving the latest playable episode from detail data.

## 1.1.1 - 2026-05-11

### Added

- Added the 影视工厂 default source.

### Fixed

- Added cover image normalization, no-referrer loading, proxy fallback, and placeholders.

## 1.1.0 and earlier

Historical upstream baseline before this maintained fork started recording a changelog.
