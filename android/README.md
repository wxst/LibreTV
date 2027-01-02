# LibreTV 安卓 App

两个版本（Gradle 的 `phone` / `tv` 变体，代码共用）：手机版投屏到电视；电视版（包名 `io.github.wxst.libretv.tv`）出现在电视桌面（Leanback），User-Agent 带 ` TV`，网站据此切换成遥控器操作的界面（`js/tv-mode.js`），移除 Wi-Fi 组播权限，保留上网与按需引导开启的应用内更新安装权限。

一个很小的外壳（零 AndroidX 依赖，纯 Android Framework Java API）：全屏 WebView 打开你自己部署的 LibreTV 网站，并补上浏览器做不到的几件事：

- **DLNA 投屏**：`DlnaClient.java` 用 SSDP 组播查找局域网里带 AVTransport 服务的电视（媒体渲染器），用 SOAP 让电视播放视频地址（`SetAVTransportURI` → `Play`，以及 `Pause` / `Seek` / `Stop`）。只用 `java.net`，不依赖第三方库。
- **有声自动播放**：`setMediaPlaybackRequiresUserGesture(false)`。
- **全屏横屏**：视频进入全屏时切到横屏并隐藏系统栏（电视版始终横屏常亮）。
- **应用内自更新**：
  - `AppUpdater.java`：同源拉取 `download/android-update.json` 清单，带 WebView 同源 Cookie 下载 APK（禁用跨站/HTTPS 降级重定向、`Accept-Encoding: identity`），流式校验字节大小与 SHA-256，并在拉起系统安装器前复验包名、`versionCode` 与签名证书（兼容 Android 9/10 `GET_SIGNATURES` 回退与单签 APK v3 证书轮换）；支持独立代次取消与切后台/授权后的持久化恢复。
  - `ApkUpdateProvider.java`：极简只读 `ContentProvider`（`exported="false"`、`grantUriPermissions="true"`，Phone/TV 独立 `${applicationId}.updateprovider`），仅以只读模式暴露缓存目录中的单一已校验更新包 `/update/libretv-update.apk`，无需引入 AndroidX `FileProvider`。

返回键先交给网页的 `window.LibreTVBack()`（关闭选集、设置面板、退出网页全屏），网页没处理才后退或退出。网页通过 `window.LibreTVApp` 调用 App（`discover`、`control`、`keepScreenOn`、`siteUrl`、`changeSite`、`version`、`saveFile`、`appUpdateCapabilities`、`checkAppUpdate`、`startAppUpdate`、`cancelAppUpdate`），App 分别把投屏与更新结果回调到网页的 `window.LibreTVCast`（见 `js/app-cast.js`）和 `window.LibreTVAppUpdate`（见 `js/android-app.js`）。网站地址在第一次打开时输入，保存在 App 本地，不写进代码。

## 权限

两个普通权限安装时自动授予，一个特殊权限按需由用户手动开启，均无运行时危险权限弹窗：

| 权限 | 安装界面/系统说明 | 用途 |
|---|---|---|
| `INTERNET` | 完全的网络访问权限 | 打开网站、播放视频、检查/下载应用更新、给电视发投屏指令 |
| `CHANGE_WIFI_MULTICAST_STATE` | 允许接收 WLAN 多播 | 在 Wi-Fi 里用组播查找电视（仅手机版申请，电视版通过 `tools:node="remove"` 移除） |
| `REQUEST_INSTALL_PACKAGES` | 安装未知应用 | 仅在用户主动触发应用内自更新且未授权时，引导至系统设置按需开启以覆盖安装已验签的新版 APK |

不读取通讯录、存储、定位、电话或设备信息。

## 编译

需要 JDK 17+ 和 Android SDK（platform 35、build-tools 35）。

```bash
cd android
echo "sdk.dir=/path/to/android-sdk" > local.properties
./gradlew testPhoneDebugUnitTest testTvDebugUnitTest lintPhoneDebug lintTvDebug   # 单元测试与 Lint（与 CI 对齐）
./gradlew assemblePhoneRelease assembleTvRelease
# 输出 app/build/outputs/apk/phone/release/app-phone-release.apk 和 app/build/outputs/apk/tv/release/app-tv-release.apk
```

## 签名

正式版必须一直用同一个签名密钥，否则手机会拒绝覆盖安装旧版本。密钥不进仓库，编译时从 `android/keystore.properties`（已在 `.gitignore` 中）或环境变量读取：

```properties
storeFile=/path/to/libretv-release.jks
storePassword=******
keyAlias=libretv
keyPassword=******
```

对应的环境变量：`LIBRETV_KEYSTORE`、`LIBRETV_KEYSTORE_PASSWORD`、`LIBRETV_KEY_ALIAS`、`LIBRETV_KEY_PASSWORD`。云端编译环境里不方便放文件时，可以把密钥文件转成 Base64 放进 `LIBRETV_KEYSTORE_BASE64`（`base64 -w0 libretv-release.jks`），再配上 `LIBRETV_KEYSTORE_PASSWORD`，别名默认 `libretv`、密钥密码默认与密钥库密码相同。没有配置签名时只能编译调试包（`assembleDebug`）。

当前发布的 APK 证书 SHA-256：`17:AF:9C:A2:70:B6:2A:90:8E:DF:89:68:0C:D0:66:87:9D:70:DC:76:79:2C:0C:7C:26:5E:F3:23:26:1E:A7:D9`

## 发布

1. 更新 `android/app/build.gradle` 的 `versionCode`（严格递增）和 `versionName`，否则手机端与自更新校验不会触发升级。
2. 编译签名 Release 包并把手机版复制为仓库根目录的 `download/LibreTV.apk`、电视版复制为 `download/LibreTV-TV.apk`：网站设置里的「安卓 App」卡片与自更新清单均指向它们。
3. 在仓库根目录运行同步脚本，刷新 `download/android-update.json`（自动读取 `build.gradle` 版本号并计算两份 APK 的字节大小与 SHA-256）：

```bash
node scripts/sync-android-update.mjs --notes "本次更新说明"
node scripts/sync-android-update.mjs --check   # 校验清单与 build.gradle 及 download/*.apk 一致
```

将两份 APK 与 `download/android-update.json` 随网站一起部署即可。
