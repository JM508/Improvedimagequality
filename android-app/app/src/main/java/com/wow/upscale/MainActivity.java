package com.wow.upscale;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Insets;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.annotation.Nullable;
import androidx.core.content.FileProvider;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletionService;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/* Wow 画质提升 · 安卓版

   assets 里只有一个页面：tools/upscale/index.html，再加 tools.js、wasm 运行时
   和两个 ONNX 模型，一共约 19MB。没有站点头尾、壁纸、别的页面，也没有站内
   跳转，打开就能用，断网照常。

   页面用 WebViewAssetLoader 映射到 https://appassets.androidplatform.net/。
   不走 file://：那不是安全上下文，fetch 模型、Blob worker、
   WebAssembly.instantiateStreaming 全都会被拦下来。映射成 https 之后，行为和
   线上一致。

   资源没走官方的 AssetsPathHandler。它内部就是裸的 AssetManager.open(path)，
   有三个坑：
   1. 路径以 / 结尾时（本站一堆目录式链接，入口就是 /tools/upscale/），打开目录
      抛 IOException，它返回 null，WebView 就真去解析 appassets.androidplatform.net，
      国内 DNS 劫持把这名字指到广告页，最后 net::ERR_INVALID_RESPONSE，白屏。
      这边自己补 index.html。
   2. 它按扩展名猜 MIME，.mjs / .wasm / .webmanifest 都猜不准，ES module 加载和
      流式 wasm 编译会失败。这边显式给全。
   3. 顺带把 /sw.js 挡成 404。资源跟着 APK 走，Service Worker 只会把上一版页面
      缓存住，装了新版反而看到旧界面。

   保存图片是另一条路：页面给的是 blob: 链接，WebView 自己不下，靠注入的脚本转成
   data URL 交给 Java 写盘。
 */
public class MainActivity extends Activity {

  private static final String HOST_AUTHORITY = "appassets.androidplatform.net";
  private static final String HOST = "https://" + HOST_AUTHORITY;
  private static final int REQ_PICK = 1001;
  private static final int REQ_DIR = 1002;
  private static final int REQ_NOTIF = 1003;

  /* 设置项落盘：保存目录的 tree URI，和通知开关状态 */
  private static final String PREF = "wow_settings";
  /* 页面偏好的原生镜像。APK 升级本身不会清 WebView 的 localStorage，
     但系统若单独回收 WebView 数据，启动引导就靠这份把设置补回来。 */
  private static final String PREF_JS_SETTINGS = "js_settings_backup";
  /* 引导完成标记独立落盘：即使 WebView 数据被清或升级重装，也不再弹引导页 */
  private static final String PREF_ONBOARDED = "onboarded_done";
  /* 页面偏好镜像只允许这些键，与 build/appbundle.js 的 SETTING_KEYS 一致 */
  private static final String[] JS_SETTING_KEYS = {
    "wow.upscale.theme", "wow.upscale.lang", "wow.upscale.notify",
    "wow.upscale.keepawake", "wow.upscale.autoReportDiag", "wow.upscale.perf",
    "wow.upscale.autoUpdate", "wow.upscale.autoCleanApk", "wow.upscale.skipVer",
    "wow.upscale.onboarded", "wow.upscale.navStyle"
  };
  private static final String K_DIR = "save_dir";
  private static final String K_NOTIF = "notify_progress";
  private static final String K_KEEP = "keep_awake";
  private static final String K_TONE = "dynamic_color";
  private static final String K_AUTO = "auto_check_update";
  private static final String CH_PROGRESS = "upscale_progress";
  /* 渠道建好之后属性就锁死，改代码也不会生效，只能换 id。
     1.85 的 upscale_done 建成了 DEFAULT，不弹横幅也不震动，等于没提醒，
     这里换成 v2 并按 HIGH 建，旧的那个建完就删掉。 */
  private static final String CH_DONE = "upscale_done_v2";
  private static final String CH_DONE_OLD = "upscale_done";
  private static final int NID_PROGRESS = 7101;
  private static final int NID_DONE = 7102;

  /* 默认落在「下载」下这个专属文件夹：设置里显示的就是这一层，
     跟文件管理里看到的目录对得上，图片也不会摊在下载根目录。 */
  private static final String SAVE_SUB = "Wow画质提升";
  private static final String SAVE_LABEL = "Download/" + SAVE_SUB;

  /* 动态色彩取不到时的兜底颜色，跟页面 CSS 里的 --accent 一致 */
  private static final String DEFAULT_ACCENT = "#0a84ff";

  /* 更新清单只放站点 /dl/ 下这一份，镜像和 GitHub 各有一条出口。
     镜像域走国内节点，实测 3.3MB/s，默认从它拉；镜像从 2026-11-15 起加了
     分享码门禁，连静态资源也要带 sharecode。
     不再经主站（wow-d9s.pages.dev）：那台在境外 CF 的共享域名上，国内时通时断，
     超时只是白等一次；同一份清单放在站点仓库里，直连和代理各取一次更快也更稳。
     整个应用只有这一处联网。断网时别的都照旧，点检查更新只会提示检查失败。 */
  /* 镜像分享码由构建期注入（diag.properties / SHARE_CODE 环境变量），不写入公开源码。
     未配置时镜像清单不可用，自动回落到下面的 GitHub raw 后备清单。 */
  private static final String SHARE_CODE = BuildConfig.SHARE_CODE;
  private static final String MIRROR_BASE = "https://wow-blog.app.workbuddy.host";
  private static final String UPDATE_MANIFEST = MIRROR_BASE + "/dl/upscale.json"
      + (SHARE_CODE == null || SHARE_CODE.isEmpty() ? "" : "?sharecode=" + SHARE_CODE);
  /* 后备两条：站点仓库里的同一份清单。内容跟镜像清单一致，里面同样带着 ghUrl，
     读它也能拿到 Release 下载地址；直连被污染时换成代理前缀，取同一份文件。 */
  private static final String UPDATE_MANIFEST_GH =
      "https://raw.githubusercontent.com/JM508/wow/main/static/dl/upscale.json";
  /* 清单 20 秒够用，移动网络下 DNS 和握手会抖。下载放到 60 秒，免得慢速时
     读超时把连接掐了 */
  private static final int NET_TIMEOUT_MS = 20000;
  /* 清单只有一两 KB，8 秒足够：三源各等 20 秒的话最坏一分钟页面毫无反馈，
     期间再点检查更新会被静默忽略 */
  private static final int MANIFEST_TIMEOUT_MS = 8000;
  private static final int DOWNLOAD_TIMEOUT_MS = 60000;
  /* 线路测速：只取开头一小段（默认 256KB）计时，不把整包拉下来。
     并发跑三条，谁先拿到这一段谁排前面；超时或失败的排后面但不删，
     正式下载仍会依次兜底。探测本身有独立短超时，不跟整包下载混用。 */
  private static final int PROBE_BYTES = 256 * 1024;
  private static final int PROBE_TIMEOUT_MS = 8000;

  /* GitHub 代理加速前缀：直连 Release 资产在部分地区会被拦，走同一份资产的代理副本。
     地址由清单里的 ghUrl 拼出，不额外占清单字段；几个前缀算同一条线路，页面只显示
     一个名字，测速并发跑、取快的那个。下完照样过 sha256，代理改包会被校验拒掉。 */
  private static final String[] GH_PROXIES = {
      "https://ghfast.top/",
      "https://ghproxy.net/"
  };

  /* 清单的代理备源：和下载线路共用同一组前缀，不把宝押在单条代理上 */
  private static final String[] UPDATE_MANIFEST_GH_PROXIES = {
      GH_PROXIES[0] + UPDATE_MANIFEST_GH,
      GH_PROXIES[1] + UPDATE_MANIFEST_GH
  };
  /* 最近一次「验签通过」的清单缓存：四条线路全断时才允许离线使用。
     缓存连同签名原文一起存，读回时必须再次用内置公钥验签，防止缓存被改写成假清单 */
  private static final String K_LAST_MANIFEST = "last_update_manifest";
  private static final String K_LAST_MANIFEST_SIG = "last_update_manifest_sig";
  /* 官方 APK 签名证书 SHA-256 固定，与 docs/signing.json 一致。
     清单与 sha256 都来自同一批托管源，源被劫持时两者会一起被换掉；
     只有把证书指纹写死在客户端，才能挡住「重签名的假升级包」。 */
  private static final String OFFICIAL_CERT_SHA256 =
      "f45c4c6017e89abca773f06225a7ba0cedc76a7ce1d306333102af93366223a8";
  /* 更新清单与资产哈希清单的验签公钥（SPKI DER base64），与 docs/manifest-public-key.json 一致。
     线上清单同目录附带 upscale.json.sig 时强制验签；没有 .sig 时保持向后兼容，
     下载安装仍由上面的证书固定兜底。 */
  private static final String MANIFEST_PUBKEY =
      "MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA0IRKzUxQEFiu2T5Q/f3NicgA+UzTv/r3cvyhtk1GT7Erkp9KwoiMu2PthB9ZIeKSz3ZCJ0MBSq6+iXm5IBuJMmtQwFOVdz9pMGQNt/lan7A54gTg6jvooO6ClO/Oje5FzIkiGG1bhmvVTFP42+9cqzgmyJ4XZVqylTK/TNaHbq6HLLXEDGWCuLyXdqa9gD+fzoE1rtaSfEFLF1pK+bO+1/vrYstzV4YuFPdPRMeuEylyJYVDaGyTuZTmDYr80mFXeg+8E6FhxxJp3SQmaAhsJ9nR8I0z3BIcAg+wx8pwAtOWQk5ZsdVnUNNYALVLiHN/uVw6bgmucvS/aEnRMMDmAsNDqahs+o60mp3BE9Br1vsiTfHpq+j8vbwBkePY+8v5+lM5q/8fFUmR4u6QAaAxvo5BhTaqm1q/suau4/SKU4UY9mNqH+pDhZhNDaR59pOShZ4yZNMXzARmrmTXFRSli2LM3mB63vMoWbkJOBSdycQMCy3azqWE5CkwN1n00Df3AgMBAAE=";
  /* 更新下载与每一跳重定向只允许这些 https 域名，防止清单/桥被注入后
     拉取任意地址或明文 http 包 */
  private static final String[] UPDATE_HOSTS = {
      "wow-blog.app.workbuddy.host", "github.com", "objects.githubusercontent.com",
      /* GitHub 从 2026 年起把 Release 资产 302 到 release-assets.githubusercontent.com，
         只留旧的 objects 域名会让逐跳白名单把 GitHub 下载线路整条拒掉 */
      "release-assets.githubusercontent.com",
      "raw.githubusercontent.com", "ghfast.top", "ghproxy.net"
  };
  /* 外部浏览器允许打开的域名：覆盖应用内全部外链入口（仓库、赞助、
     网页版、Issue 反馈）。JS 桥一旦被注入，不能借 ACTION_VIEW 打开任意钓鱼站 */
  private static final String[] OPEN_HOSTS = {
      "github.com", "afdian.com", "wow-d9s.pages.dev", "wow-blog.app.workbuddy.host"
  };

  /* 系统弹出「允许安装未知应用」时，先把包记在这儿，回到前台再接着装。
     路径同时落 SharedPreferences：去开关页那段时间进程可能被系统回收，
     只存字段的话回来就断了，表现为「下载完没下文」。 */
  private static final String K_PENDING_APK = "pending_install_apk";
  /* 最近一次「已取走」的成功推理结果：轻量 JSON 落在 SharedPreferences，
     PNG 本体落在 filesDir/ncnn/last-result.png（不属于缓存，清缓存不会删）。
     进程被系统回收重建后仍能把结果图重新绘回画布，不白算一轮。 */
  private static final String K_LAST_NCNN_JSON = "last_ncnn_result";
  /* 某个模型的原生 GPU+CPU 路径在本机均失败时记下当前版本：
     同版本内后续推理直接切包内 WASM 兼容引擎，不再每张先卡 GPU 再试 CPU；
     升级版本后自动清零重探，避免旧设备永久放弃原生加速。 */
  private static final String K_NATIVE_UNSTABLE_PREFIX = "native_unstable_v1_";
  private static final long LAST_NCNN_MAX_BYTES = 150L * 1024 * 1024;
  private File pendingInstall;
  private boolean pendingInstallNotified;
  /* 刚交给系统安装器的包：弹窗期间 FileProvider URI 还要读它，清缓存/清旧包
     不能删；10 分钟后自动失效，避免用户一直不装时长期占着十几 MB。 */
  private volatile String activeInstallPath;
  private volatile long activeInstallMs;
  /* 下载线程正在写的文件，清缓存时一并保护 */
  private volatile File downloadingApk;

  private WebView web;
  private WebViewAssetLoader loader;
  /* 桥实例留一份：清缓存时要先问它有没有推理正在跑（见 wipeCacheDirs） */
  private Bridge bridge;
  /* 「锁屏后保持画质提升」用的两个锁：CPU 不睡、WiFi 不降速。
     屏幕点亮时也能开着，代价是多耗一点电，设置里由用户自己决定。 */
  private PowerManager.WakeLock wakeLock;
  private WifiManager.WifiLock wifiLock;
  /* 点了开关会跳去系统「忽略电池优化」页，回来时才知道给没给。
     keepAwaiting=正在等结果，keepLeft=确实离开过应用（透明页不会触发
     onPause，光看 onResume 会把刚弹出的那一刻误判成「用户已返回」）。 */
  private boolean keepAwaiting;
  private boolean keepLeft;
  /* 页面画在自己的底色上，系统栏那一条由这层背景补色，WebView 只占安全区：
     Android 15+ 强制沉浸式，setStatusBarColor 会被系统忽略、页面会顶到状态栏底下，
     滚动时内容从图标后面穿过去，看起来就是「状态栏透明」。 */
  private FrameLayout root;
  private int barColor;
  private boolean nightMode;
  /* 页面的 <input type="file"> 要经这里回填：WebView 自己不会弹系统选择器，
     不实现 onShowFileChooser 的话点「选择图片」完全没反应。 */
  private ValueCallback<Uri[]> filePathCallback;
  /* 页面控制台日志的记账，每次启动最多收 60 条 */
  private int consoleLogs;
  /* 渲染进程回收后的重建节流。必须 static：recreate() 会造一个新 Activity，
     实例字段随旧实例一起丢，拦不住连续崩溃。5 秒窗口既挡崩溃循环，
     又让用户过一阵再遇到偶发崩溃时还能重建一次。 */
  private static long lastRebuildMs;
  /* 更新检查防重入：JS 侧有 phase 保护，原生桥本身也要挡住并发调用 */
  private final java.util.concurrent.atomic.AtomicBoolean updateChecking =
      new java.util.concurrent.atomic.AtomicBoolean(false);
  /* 测速排序出的下载线路 URL（快->慢）。只在本次清单版本内有效，
     版本变了就清掉。用户点下载时优先按这个顺序试，失败仍依次兜底。 */
  private volatile String[] rankedSources;
  private volatile int rankedCode = -1;

  @SuppressLint("SetJavaScriptEnabled")
  @Override
  protected void onCreate(@Nullable Bundle state) {
    super.onCreate(state);

    L10n.init(this);
    /* 云上报密钥与镜像分享码都可能出现在更新链的 URL 里，
       必须在 Diag.install 启动补报线程之前登记，避免旧日志补报时脱敏尚未生效 */
    Diag.registerSecrets(Arrays.asList(BuildConfig.DIAG_KEY, BuildConfig.SHARE_CODE));
    /* 诊断日志：滚动记录 + 崩溃兜底，只落本机 filesDir（ERROR/CRASH 按开关脱敏上报） */
    Diag.install(this);

    /* 装完新版第一次启动时，把 cache 里旧的安装包清掉（设置里可以关）。
       放后台线程，别耽误页面起来 */
    if (Diag.autoCleanApk(this)) {
      new Thread(new Runnable() {
        @Override
        public void run() {
          pruneOldApks();
        }
      }).start();
    }

    /* 调试通道只在可调试构建里认这个开关：正式包谁都能用 am start 传
       --ez wowdebug true，等于把 JS 桥敞开，不能只凭 extra 决定 */
    boolean debuggable = (getApplicationInfo().flags
        & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    if (debuggable && getIntent().getBooleanExtra("wowdebug", false)) {
      WebView.setWebContentsDebuggingEnabled(true);
    }

    loader = new WebViewAssetLoader.Builder()
        .addPathHandler("/", new AssetHandler())
        .build();

    /* 页面跟随系统深/浅色切换，状态栏与 WebView 底色必须同步，
       否则深色页面顶上会压一条白条、重绘时还会闪白 */
    nightMode = (getResources().getConfiguration().uiMode
        & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    barColor = barColorFor(nightMode);

    web = new WebView(this);
    web.setBackgroundColor(barColor);
    web.setOverScrollMode(View.OVER_SCROLL_NEVER);

    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setAllowFileAccess(false);
    /* 选中的图片是 content:// 形式，必须允许，否则 WebView 读不到所选的图 */
    s.setAllowContentAccess(true);
    s.setMediaPlaybackRequiresUserGesture(true);
    s.setCacheMode(WebSettings.LOAD_DEFAULT);
    s.setUseWideViewPort(true);
    s.setLoadWithOverviewMode(false);
    /* 页面深浅完全由页面的 CSS 决定，关掉 WebView 自带的「算法暗化」：
       开着时它会把浅色页面按算法反色，还会让 prefers-color-scheme 跟着
       App 主题报 dark，出现「系统没开深色、页面却变深色」。 */
    if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
      WebSettingsCompat.setAlgorithmicDarkeningAllowed(s, false);
    }

    web.setWebViewClient(new WebViewClientCompat() {
      @Override
      public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
        Uri u = (req == null) ? null : req.getUrl();
        if (u == null) return plain(403, "Forbidden");
        String scheme = u.getScheme();
        /* data/blob 只在本地内存里，不产生外站网络请求 */
        if ("data".equalsIgnoreCase(scheme) || "blob".equalsIgnoreCase(scheme)) {
          return loader.shouldInterceptRequest(u);
        }
        /* 站内资源限定 https + 固定 host，连非 https 的同名 host 也不放行 */
        if ("https".equalsIgnoreCase(scheme)
            && HOST_AUTHORITY.equalsIgnoreCase(u.getHost())) {
          /* 原生推理结果走站内 URL 流式读文件，不再经 Base64 字符串回传 */
          if ("/__wow_ncnn/result.png".equals(u.getPath())) {
            return serveNcnnResult();
          }
          /* 历史大图同样走站内 URL 流式读文件，避免大图 Base64 经 JS 桥传输失败 */
          String p = u.getPath();
          if (p != null && p.startsWith("/__wow_hist/") && bridge != null) {
            return bridge.serveHistoryImage(p);
          }
          return loader.shouldInterceptRequest(u);
        }
        /* 非站内子资源直接 403 空响应，与 shouldOverrideUrlLoading 形成双层白名单：
           即使 CSP 未完整执行，页面也无法加载外站脚本、图片或发起外站请求 */
        return plain(403, "Forbidden");
      }

      /* 页面只该停在自带的 assets 域。JS 桥是全量注入的，一旦导航到外站，
         那边就能直接调到本地文件与安装接口；这里把导航拦在门口。 */
      @Override
      public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
        Uri u = (req == null) ? null : req.getUrl();
        if (u == null) return true;
        if ("https".equalsIgnoreCase(u.getScheme())
            && HOST_AUTHORITY.equalsIgnoreCase(u.getHost())) return false;
        String scheme = u.getScheme();
        if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
          try {
            Intent i = new Intent(Intent.ACTION_VIEW, u);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
          } catch (Exception e) {
            Diag.warn("WebView", "外链打不开：" + u, null);
          }
        }
        return true;
      }

      @Override
      public void onPageFinished(WebView view, String url) {
        hookDownload(view);
        resendSafeArea();
      }

      @Override
      public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        /* RenderProcessGoneDetail 只有 didCrash() 与 rendererPriorityAtExit()，
           没有 exitStatus；以前把优先级当 exitStatus 写进日志，会误导排查。
           didCrash=false 是系统在内存紧张时的正常回收，不该按 ERROR 自动上报
           开成公开 Issue（#31 就是这么来的）；只有真崩溃才走 ERROR 上报，
           正常回收降为 WARN，仍落本机诊断日志便于排查。 */
        boolean crashed = detail != null && detail.didCrash();
        String goneMsg = "渲染进程退出 didCrash="
            + (detail == null ? "?" : detail.didCrash())
            + " priority=" + (detail == null ? "?" : detail.rendererPriorityAtExit());
        if (crashed) Diag.error("WebView", goneMsg, null);
        else Diag.warn("WebView", goneMsg, null);
        /* 返回 false 会让整个应用跟着退出。这里重建 Activity 换一份全新 WebView，
           设置项存在 SharedPreferences 里不会丢，页面回到首页。节流标记用 static
           时间戳，recreate 造的新实例也能读到；5 秒内不再重建，挡住崩溃循环。 */
        long now = System.currentTimeMillis();
        if (now - lastRebuildMs > 5000) {
          lastRebuildMs = now;
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              try { recreate(); } catch (Throwable ignore) {}
            }
          });
        }
        return true;
      }
    });

    web.setWebChromeClient(new WebChromeClient() {
      @Override
      public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb,
                                       FileChooserParams params) {
        if (filePathCallback != null) filePathCallback.onReceiveValue(null);
        filePathCallback = cb;
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("image/*");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
          startActivityForResult(Intent.createChooser(i, L10n.t(MainActivity.this, "notif_title")), REQ_PICK);
          return true;
        } catch (Exception e) {
          /* 必须把本次回调交还一个 null，否则 WebView 的文件选择器会一直挂起，
             下次点选图再也不会触发 onShowFileChooser */
          filePathCallback = null;
          try { cb.onReceiveValue(null); } catch (Throwable ignore) {}
          L10n.toast(MainActivity.this, Toast.LENGTH_LONG,
              "toast_picker_fail", "msg", e.getMessage());
          return false;
        }
      }

      /* 页面里的 warn / error 也进诊断日志。只记这两级，且每次启动最多 60 条：
         推理库偶尔会连续吐警告，全量落盘会把真正的崩溃信息挤掉。 */
      @Override
      public boolean onConsoleMessage(android.webkit.ConsoleMessage msg) {
        if (msg == null) return false;
        android.webkit.ConsoleMessage.MessageLevel lv = msg.messageLevel();
        boolean bad = lv == android.webkit.ConsoleMessage.MessageLevel.ERROR
            || lv == android.webkit.ConsoleMessage.MessageLevel.WARNING;
        if (bad && consoleLogs < 60) {
          consoleLogs++;
          String where = msg.sourceId() == null ? "" : msg.sourceId() + ":" + msg.lineNumber();
          String body = msg.message() == null ? "" : msg.message();
          /* 系统错误页的相对资源加载失败（#2）是 WebView 自身噪声，不是应用缺陷：
             降为 WARN 留本机日志，不自动上报开议题 */
          boolean webviewNoise = body.contains("chrome-error://")
              || body.contains("Not allowed to load local resource");
          if (lv == android.webkit.ConsoleMessage.MessageLevel.ERROR && !webviewNoise) {
            Diag.error("Web", body + " (" + where + ")", null);
          } else {
            Diag.warn("Web", body + " (" + where + ")", null);
          }
        }
        return false;
      }
    });

    bridge = new Bridge();
    /* 进程被系统回收重建后，把磁盘上保存的上一次成功结果接回来 */
    bridge.restoreLastResult();
    web.addJavascriptInterface(bridge, "WowNative");

    /* 根布局只做两件事：铺底色、按系统栏内边距让出安全区 */
    root = new FrameLayout(this);
    root.setBackgroundColor(barColor);
    root.addView(web, new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    setContentView(root);
    applyBars(nightMode);
    installInsets();
    /* 明确落到 index.html，而不是目录 /tools/upscale/ */
    web.loadUrl(HOST + "/tools/upscale/index.html");
  }

  /* 系统栏 */

  private SharedPreferences prefs() {
    return getSharedPreferences(PREF, Context.MODE_PRIVATE);
  }

  /* 该模型在当前版本是否被证实原生通道不可用（见 K_NATIVE_UNSTABLE_PREFIX） */
  private boolean nativeUnstable(String model) {
    try {
      String key = K_NATIVE_UNSTABLE_PREFIX + model;
      return String.valueOf(localVersionCode()).equals(prefs().getString(key, ""));
    } catch (Throwable ignore) {
      return false;
    }
  }

  private void markNativeUnstable(String model) {
    try {
      prefs().edit().putString(K_NATIVE_UNSTABLE_PREFIX + model,
          String.valueOf(localVersionCode())).apply();
      Diag.warn("Infer", "本机原生推理不可用，后续直接切 WASM 兼容引擎 " + model, null);
    } catch (Throwable ignore) {
    }
  }

  /* 把 tree URI 翻成文件管理里看到的那一段：primary:Download/图 → 下载/图。
     只留存储根以下的部分，设置项那一行放得下；常见目录用系统的中文名。 */
  private String treeLabel(Uri tree) {
    try {
      String id = DocumentsContract.getTreeDocumentId(tree);
      int c = id.indexOf(':');
      String vol = c >= 0 ? id.substring(0, c) : id;
      String rel = c >= 0 ? id.substring(c + 1) : "";
      if (rel.isEmpty()) return "primary".equalsIgnoreCase(vol) ? L10n.t(MainActivity.this, "dir_internal") : vol;
      String[] seg = rel.split("/");
      seg[0] = cnDir(seg[0]);
      StringBuilder sb = new StringBuilder(seg[0]);
      for (int i = 1; i < seg.length; i++) sb.append('/').append(seg[i]);
      return sb.toString();
    } catch (Exception e) {
      return tree == null ? SAVE_LABEL : tree.toString();
    }
  }

  private String cnDir(String name) {
    if ("Download".equalsIgnoreCase(name)) return L10n.t(MainActivity.this, "dir_download");
    if ("Pictures".equalsIgnoreCase(name)) return L10n.t(MainActivity.this, "dir_pictures");
    if ("DCIM".equalsIgnoreCase(name)) return L10n.t(MainActivity.this, "dir_camera");
    if ("Documents".equalsIgnoreCase(name)) return L10n.t(MainActivity.this, "dir_documents");
    if ("Movies".equalsIgnoreCase(name)) return L10n.t(MainActivity.this, "dir_movies");
    if ("Music".equalsIgnoreCase(name)) return L10n.t(MainActivity.this, "dir_music");
    return name;
  }

  /* 与页面 --page 保持同一个值：栏透明后，状态栏那一条显示的就是页面底色，
     两处一旦不一致，顶上就会浮出一条颜色不同的带子（看着「能看出状态栏」）。 */
  private static int barColorFor(boolean night) {
    return night ? 0xFF0F1116 : 0xFFF3F4F6;
  }

  /* targetSdk 35 之后 Android 15 强制沉浸式，setStatusBarColor 直接失效：
     栏透明了，网页顶到图标底下。所谓「状态栏变透明」就是这么来的。
     这里的做法是自己开沉浸式，栏色拿根布局的背景补，WebView 只占安全区。
     Android 10 及以下还走系统上色那套，免得老机型上面多出一条白带。 */
  private void applyBars(boolean night) {
    nightMode = night;
    barColor = barColorFor(night);
    if (root != null) root.setBackgroundColor(barColor);
    if (web != null) web.setBackgroundColor(barColor);

    Window w = getWindow();
    View decor = w.getDecorView();

    if (Build.VERSION.SDK_INT >= 30) {
      w.setDecorFitsSystemWindows(false);
      w.setStatusBarColor(Color.TRANSPARENT);
      w.setNavigationBarColor(Color.TRANSPARENT);
      /* 图标明暗跟着页面走：浅色页面用深色图标，否则状态栏图标看不见 */
      if (w.getInsetsController() != null) {
        int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        w.getInsetsController().setSystemBarsAppearance(night ? 0 : mask, mask);
      }
    } else {
      w.setStatusBarColor(barColor);
      w.setNavigationBarColor(barColor);
      decor.setSystemUiVisibility(night ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
    }
    if (root != null) root.requestApplyInsets();
  }

  /* 安全区：不再给根布局留 padding，而是把系统栏高度以 CSS 变量推给页面
     （--sat / --sab）。页面自己用这段留白把内容让开，状态栏那一条显示的就是
     页面底色，跟内容连成一片 —— 这才真的看不出状态栏。
     以前给根布局加 padding 时，栏区只能填一个固定色，页面顶部稍有渐变或换色，
     顶上就浮出一条明显不同的带子。 */
  private void installInsets() {
    if (root == null) return;
    root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
      @Override
      public WindowInsets onApplyWindowInsets(View v, WindowInsets ins) {
        int t, b, l, r;
        if (Build.VERSION.SDK_INT >= 30) {
          Insets i = ins.getInsets(WindowInsets.Type.systemBars()
              | WindowInsets.Type.displayCutout());
          t = i.top; b = i.bottom; l = i.left; r = i.right;
        } else {
          t = ins.getSystemWindowInsetTop();
          b = ins.getSystemWindowInsetBottom();
          l = ins.getSystemWindowInsetLeft();
          r = ins.getSystemWindowInsetRight();
        }
        pushSafeArea(t, b);
        return ins;
      }
    });
    root.requestApplyInsets();
  }

  private int safeTop = -1;
  private int safeBottom = -1;

  /* 系统栏高度按 CSS 像素写进页面；页面重载后变量会丢，所以 onPageFinished 还要再推一次 */
  private void pushSafeArea(int topPx, int bottomPx) {
    if (topPx == safeTop && bottomPx == safeBottom) return;
    safeTop = topPx;
    safeBottom = bottomPx;
    float d = getResources().getDisplayMetrics().density;
    if (d <= 0) d = 1f;
    /* 注入可能发生在页面还没解析出 documentElement 的时候（Activity 布局早于
       页面加载完），裸访问 .style 会抛 TypeError。这里先判空再写；onPageFinished
       的 resendSafeArea 会补推一次，所以这一次失败不影响最终结果。 */
    String js = "(function(){var el=document.documentElement;if(!el||!el.style)return;"
        + "el.style.setProperty('--sat','" + (topPx / d) + "px');"
        + "el.style.setProperty('--sab','" + (bottomPx / d) + "px');})()";
    if (web != null) web.evaluateJavascript(js, null);
  }

  /* 页面刚加载完补推一次：去重逻辑会挡住「值没变」的重复调用，这里先清掉再推。
     insets 还没到（都是 -1）就什么都不做，等系统回调来推，免得先把 0 写进页面。 */
  private void resendSafeArea() {
    if (safeTop < 0 && safeBottom < 0) return;
    int t = Math.max(0, safeTop), b = Math.max(0, safeBottom);
    safeTop = -1;
    safeBottom = -1;
    pushSafeArea(t, b);
  }

  /* assets 读取 */

  private final class AssetHandler implements WebViewAssetLoader.PathHandler {
    @Override
    public WebResourceResponse handle(String path) {
      String p = normalize(path);
      if (p == null) return plain(404, "Not Found");
      if (p.isEmpty() || p.endsWith("/")) p = p + "index.html";

      /* 不让 Service Worker 接管：资源随包走，缓存只会带来「装了新版还是旧页面」 */
      if (p.equals("sw.js")) return plain(404, "Not Found");

      try {
        return serve(p, 200, "OK");
      } catch (IOException e) {
        /* 应用里没有站内跳转，正常情况不会缺文件；真缺了也别回落到网络 */
        return plain(404, "Not Found");
      }
    }
  }

  private static String normalize(String path) {
    String p = path == null ? "" : path.replaceAll("[/\\\\]{1,}", "/").trim();
    while (p.startsWith("/")) p = p.substring(1);
    /* 显式拒绝 .. 段，不依赖 AssetManager 的路径规范化 */
    for (String seg : p.split("/")) {
      if ("..".equals(seg)) return null;
    }
    return p;
  }

  /* 'wasm-unsafe-eval' 是 CSP3 新增的 source，Chromium 101 起才认识；
     老 WebView 会把它判为无效 source 忽略掉，既打控制台 ERROR 自动开议题
     （#32/#34，Android 9/12 上反复出现），又让 WASM 编译失去授权。
     按内核版本分流：新版保持严格的 'wasm-unsafe-eval'，老版退回兼容的
     'unsafe-eval'，两侧都不会出现无效 source。 */
  private String wasmEvalSource() {
    try {
      String ua = (web != null && web.getSettings() != null)
          ? web.getSettings().getUserAgentString() : null;
      if (ua != null) {
        Matcher m = Pattern.compile("Chrome/(\\d+)").matcher(ua);
        if (m.find()) {
          return Integer.parseInt(m.group(1)) >= 101
              ? "'wasm-unsafe-eval'" : "'unsafe-eval'";
        }
      }
    } catch (Throwable ignore) { }
    /* 拿不到内核版本时按兼容优先，避免老 WebView 再报无效 source */
    return "'unsafe-eval'";
  }

  private WebResourceResponse serve(String assetPath, int code, String reason) throws IOException {
    InputStream in = getAssets().open(assetPath);
    String mime = mimeOf(assetPath);
    Map<String, String> headers = new HashMap<>();
    /* 本地资源，禁掉 HTTP 缓存层，避免升级 APK 后 WebView 还拿旧文件 */
    headers.put("Cache-Control", "no-store");
    /* 应用内页面是单文件内联脚本，除 inline 外与线上 CSP 等价；
       不放行任何外站 connect-src，更新只由原生层发起 */
    if ("text/html".equals(mime)) {
      headers.put("Content-Security-Policy",
          "default-src 'self'; "
          + "script-src 'self' " + wasmEvalSource() + " 'unsafe-inline'; "
          + "style-src 'self' 'unsafe-inline'; "
          + "img-src 'self' data: blob: content:; "
          + "font-src 'self' data:; "
          + "connect-src 'self' blob: data:; "
          + "worker-src 'self' blob:; "
          + "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    }
    String encoding = isText(mime) ? "utf-8" : null;
    return new WebResourceResponse(mime, encoding, code, reason, headers, in);
  }

  /* 原生推理结果：把 cache/ncnn/result.png 或 filesDir/ncnn/last-result.png
     以文件流交给页面 fetch。
     以前是把整张 PNG 读进 byte[]、Base64 编码、再拼进 JSON 字符串经 JNI 回传，
     大图（2× 输出 PNG 一两百 MB）同时存在几份副本，直接把 Java 堆顶爆
     （GitHub 议题 #7~#23 的 OutOfMemoryError 都在这里）。改成流式后原生侧
     峰值内存与图片大小无关。只有推理成功收尾才登记 ncnnReadyFile，其余 404。 */
  private WebResourceResponse serveNcnnResult() {
    File f = (bridge == null) ? null : bridge.ncnnReadyFile;
    if (f == null || !f.isFile()) return plain(404, "Not Found");
    long len = f.length();
    if (len <= 0) return plain(404, "Not Found");
    try {
      FileInputStream in = new FileInputStream(f);
      Map<String, String> headers = new HashMap<>();
      headers.put("Cache-Control", "no-store");
      headers.put("Content-Length", String.valueOf(len));
      headers.put("Content-Type", "image/png");
      return new WebResourceResponse("image/png", null, 200, "OK", headers, in);
    } catch (IOException e) {
      return plain(404, "Not Found");
    }
  }

  private WebResourceResponse plain(int code, String reason) {
    ByteArrayInputStream empty = new ByteArrayInputStream(new byte[0]);
    return new WebResourceResponse("text/plain", "utf-8", code, reason,
        new HashMap<String, String>(), empty);
  }

  private static boolean isText(String mime) {
    return mime.startsWith("text/")
        || mime.equals("application/json")
        || mime.equals("application/javascript")
        || mime.equals("application/manifest+json")
        || mime.equals("image/svg+xml")
        || mime.equals("application/xml");
  }

  private static String mimeOf(String p) {
    int dot = p.lastIndexOf('.');
    String ext = dot < 0 ? "" : p.substring(dot + 1).toLowerCase();
    switch (ext) {
      case "html":
      case "htm":
        return "text/html";
      case "css":
        return "text/css";
      case "js":
      case "mjs":
        return "application/javascript";
      case "json":
        return "application/json";
      case "webmanifest":
        return "application/manifest+json";
      case "wasm":
        return "application/wasm";
      case "onnx":
      case "ort":
      case "bin":
        return "application/octet-stream";
      case "svg":
        return "image/svg+xml";
      case "png":
        return "image/png";
      case "jpg":
      case "jpeg":
        return "image/jpeg";
      case "webp":
        return "image/webp";
      case "avif":
        return "image/avif";
      case "gif":
        return "image/gif";
      case "ico":
        return "image/x-icon";
      case "wav":
        return "audio/wav";
      case "mp3":
        return "audio/mpeg";
      case "mp4":
        return "video/mp4";
      case "woff":
        return "font/woff";
      case "woff2":
        return "font/woff2";
      case "ttf":
        return "font/ttf";
      case "otf":
        return "font/otf";
      case "xml":
        return "application/xml";
      case "txt":
      case "md":
        return "text/plain";
      case "pdf":
        return "application/pdf";
      default:
        return "application/octet-stream";
    }
  }

  /* 保存图片 */

  /* 把页面的 blob 下载接管过来：点「保存图片」后读 blob → data URL → 交给原生写盘 */
  private void hookDownload(WebView view) {
    final String js =
        "(function(){"
      + "  if (window.__wowDlHooked) return;"
      + "  window.__wowDlHooked = 1;"
      + "  document.addEventListener('click', function(e){"
      + "    var a = e.target && e.target.closest ? e.target.closest('#tol-dl') : null;"
      + "    if (!a || !window.WowNative) return;"
      + "    var href = a.getAttribute('href') || '';"
      + "    if (href.indexOf('blob:') !== 0) return;"
      + "    fetch(href).then(function(r){ return r.blob(); }).then(function(b){"
      + "      var fr = new FileReader();"
      + "      fr.onload = function(){"
      + "        window.WowNative.saveDataUrl(String(fr.result),"
      + "          a.getAttribute('download') || 'upscaled.png');"
      + "      };"
      + "      fr.readAsDataURL(b);"
      + "    }).catch(function(){});"
      + "  }, true);"
      + "})();";
    view.evaluateJavascript(js, null);
  }

  class Bridge {
    /* ── 原生 ncnn 超分通道 ───────────────────────────────
       WebView 里的 wasm 推理是单线程 CPU，太慢。这里照 Pixiv-Shaft 的做法：
       jniLibs 里的 realsr/realcugan 可执行文件（实为 ELF 程序，Vulkan GPU 跑
       ncnn）用 ProcessBuilder 起进程，stdout 解析进度，结果 PNG 落盘后由站内
       URL 流式回传。页面检测不到这两个方法时走原 wasm 路径，网页版不受影响。
       Android 10+ 禁止执行 data 目录文件，所以可执行文件必须走 jniLibs
       （useLegacyPackaging true）解包到 nativeLibraryDir，那边不受限。 */

    /* 单轮子进程最长等 10 分钟：异常模型或驱动卡死时不再无限挂起，
       超时强杀后照旧走 CPU 降级，正常推理完全触不到这个上限。 */
    private static final long NCNN_TIMEOUT_MS = 10 * 60 * 1000L;
    /* 单条推理路径连续 90 秒没有任何 stdout 输出即判驱动挂起，强杀后降级 CPU，
       避免 Vulkan 卡在某个 tile 上一直等到 10 分钟总超时 */
    private static final long NCNN_STALL_MS = 90 * 1000L;
    /* GPU 路径连第一条进度（TILE 1）都还没出来时只等 30 秒：Vulkan 初始化
       阶段就挂起的驱动（0% 卡死）不必白等 90 秒，尽快降级 CPU */
    private static final long NCNN_GPU_INIT_MS = 30 * 1000L;
    private volatile boolean ncnnBusy = false;
    private volatile boolean ncnnCancelled = false;
    private volatile Process ncnnProc = null;
    /* 供 ncnnCancel 从别的线程关掉阻塞中的 readLine，使取消立即生效 */
    private volatile BufferedReader ncnnBr = null;
    /* 本进程内检测到 Vulkan 挂起/崩溃/空图后，后续推理直接走 -g -1 CPU，
       不再每张图都先卡一次 GPU 初始化；重启应用会重新探测 */
    private volatile boolean ncnnGpuUnstable = false;
    private volatile int ncnnTile = 64;
    /* 线程是否还在跑。busy 只在页面取走结果时才复位，页面重载或回调丢失时
       会一直停在 true，所以需要一个「真的还在算」的独立标志来区分 */
    private volatile boolean ncnnRunning = false;
    /* Activity 销毁后置位：旧 Bridge 的后台线程别再往新建的 WebView 推进度 */
    private volatile boolean destroyed = false;
    private volatile String ncnnResultJson = null;
    /* 最近一次「已取走」的成功结果：页面/进程重建后内存里的图没了，
       原生从 SharedPreferences + filesDir 恢复轻量 JSON 与 PNG，回来时重新绘制 */
    private volatile String ncnnLastJson = null;
    /* 推理成功的结果文件（cache/ncnn/result.png，或已持久化的
       filesDir/ncnn/last-result.png）。由 shouldInterceptRequest 流式读给页面，
       不经过 Base64 字符串桥；新一轮开始/取消时作废并删掉。 */
    private volatile File ncnnReadyFile = null;

    private void dropNcnnReadyFile() {
      File rf = ncnnReadyFile;
      ncnnReadyFile = null;
      if (rf != null) {
        try { rf.delete(); } catch (Throwable ignore) {}
      }
    }

    private File lastResultFile() {
      return new File(new File(getFilesDir(), "ncnn"), "last-result.png");
    }

    /* 缩采样读少量像素：识别 ncnn 在部分 Vulkan 驱动上 exit=0 却写出的
       全透明/纯色空图（#39），并判断输入图本身是否本来就是纯色图。 */
    private static boolean imagePixels(File f, boolean[] uniformOut, boolean[] transparentOut) {
      uniformOut[0] = false;
      transparentOut[0] = true;
      if (f == null || !f.isFile() || f.length() < 64) return false;
      BitmapFactory.Options b = new BitmapFactory.Options();
      b.inJustDecodeBounds = true;
      BitmapFactory.decodeFile(f.getAbsolutePath(), b);
      if (b.outWidth <= 0 || b.outHeight <= 0) return false;
      int sample = Math.max(1, Math.max(b.outWidth, b.outHeight) / 96);
      BitmapFactory.Options s = new BitmapFactory.Options();
      s.inSampleSize = sample;
      s.inPreferredConfig = Bitmap.Config.ARGB_8888;
      Bitmap bm = null;
      try {
        bm = BitmapFactory.decodeFile(f.getAbsolutePath(), s);
        if (bm == null || bm.getWidth() <= 0 || bm.getHeight() <= 0) return false;
        int w = bm.getWidth(), h = bm.getHeight();
        int step = Math.max(1, (w * h) / 512);
        int first = 0;
        boolean hasFirst = false;
        uniformOut[0] = true;
        for (int y = 0; y < h; y += step) {
          for (int x = 0; x < w; x += step) {
            int p = bm.getPixel(x, y);
            int a = (p >>> 24) & 0xff;
            if (a > 8) transparentOut[0] = false;
            if (!hasFirst) { first = p; hasFirst = true; }
            else if ((p ^ first) != 0) uniformOut[0] = false;
            if (!uniformOut[0] && !transparentOut[0]) return true;
          }
        }
        return hasFirst;
      } catch (Throwable e) {
        return false;
      } finally {
        if (bm != null) bm.recycle();
      }
    }

    /* 结果图必须是可解码、尺寸达标、非空白的 PNG；否则触发 -g -1 CPU 降级，
       且绝不持久化到 last-result.png，避免下次打开自动恢复出空白图。 */
    private boolean validResultImage(File out, File input,
                                     java.util.ArrayDeque<String> errLines,
                                     int expectW, int expectH) {
      if (out == null || !out.isFile() || out.length() < 64) return false;
      for (String line : errLines) {
        String low = line == null ? "" : line.toLowerCase(java.util.Locale.ROOT);
        if (low.contains("encode image") && low.contains("failed")) return false;
      }
      BitmapFactory.Options b = new BitmapFactory.Options();
      b.inJustDecodeBounds = true;
      BitmapFactory.decodeFile(out.getAbsolutePath(), b);
      if (b.outWidth <= 0 || b.outHeight <= 0) return false;
      if (expectW > 0 && b.outWidth < expectW) return false;
      if (expectH > 0 && b.outHeight < expectH) return false;
      boolean[] outU = new boolean[1], outT = new boolean[1];
      if (!imagePixels(out, outU, outT) || outT[0]) return false;
      if (outU[0]) {
        /* 输出纯色：只有原图本来就是纯色才允许，否则判为驱动写出的空图 */
        boolean[] inU = new boolean[1], inT = new boolean[1];
        if (!imagePixels(input, inU, inT) || !inU[0]) return false;
      }
      return true;
    }

    /* 把结果图从 cache 原子移入 filesDir（同分区 rename 零拷贝），
       失败时退回限量流复制。超过 150 MB 放弃持久化，避免撑爆内部存储。 */
    private File persistLastResult(File src) {
      if (src == null || !src.isFile()) return null;
      long len = src.length();
      if (len <= 0 || len > LAST_NCNN_MAX_BYTES) return null;
      File dst = lastResultFile();
      try {
        File dd = dst.getParentFile();
        if (dd != null && !dd.isDirectory()) dd.mkdirs();
        if (dst.exists()) dst.delete();
        if (src.renameTo(dst)) return dst;
        try (InputStream in = new FileInputStream(src);
             FileOutputStream fo = new FileOutputStream(dst)) {
          byte[] buf = new byte[64 * 1024];
          long n = 0;
          int r;
          while ((r = in.read(buf)) > 0) {
            n += r;
            if (n > LAST_NCNN_MAX_BYTES) throw new IOException("last result too large");
            fo.write(buf, 0, r);
          }
          fo.flush();
        }
        return dst.length() > 0 ? dst : null;
      } catch (Throwable e) {
        try { dst.delete(); } catch (Throwable ignore) {}
        return null;
      }
    }

    /* 作废已取走的结果：内存、SharedPreferences、filesDir 与 cache 残留一起清掉 */
    private void clearLastResult() {
      ncnnLastJson = null;
      try { prefs().edit().remove(K_LAST_NCNN_JSON).apply(); } catch (Throwable ignore) {}
      try { lastResultFile().delete(); } catch (Throwable ignore) {}
      try { new File(new File(getCacheDir(), "ncnn"), "result.png").delete(); } catch (Throwable ignore) {}
    }

    private boolean lastResultReady() {
      return ncnnLastJson != null && ncnnReadyFile != null
          && ncnnReadyFile.isFile() && ncnnReadyFile.length() > 0;
    }

    /* 进程重建后从磁盘恢复上次成功结果；文件缺失或 JSON 损坏则清掉残留标记 */
    private void restoreLastResult() {
      try {
        String s = prefs().getString(K_LAST_NCNN_JSON, "");
        if (s == null || s.isEmpty()) return;
        JSONObject o = new JSONObject(s);
        if (!o.optBoolean("ok", false)) { clearLastResult(); return; }
        File f = lastResultFile();
        if (!f.isFile() || f.length() <= 0) { clearLastResult(); return; }
        /* 旧版本可能把驱动写出的空白图持久化了，恢复前再验一次，
           避免一打开就自动把空白结果铺到画布上 */
        boolean[] u = new boolean[1], t = new boolean[1];
        if (!imagePixels(f, u, t) || t[0] || u[0]) {
          Diag.warn("Restore", "上次结果图空白或损坏，已清理", null);
          clearLastResult();
          return;
        }
        o.put("url", HOST + "/__wow_ncnn/result.png?t=" + f.lastModified());
        ncnnLastJson = o.toString();
        ncnnReadyFile = f;
      } catch (Throwable e) {
        clearLastResult();
      }
    }

    /* 异步启动：立刻返回，进度走 window.__wowNcnnProgress，完成走 __wowNcnnDone。
       完成后页面调 ncnnResult() 取一次结果（取走即复位）。 */
    @JavascriptInterface
    public String ncnnStart(final String dataUrl, final String model, final int scale) {
      return ncnnStartEx(dataUrl, model, scale, 64);
    }

    /* 带分块大小的入口：tile 由「性能与内存保护」页传入，越小越省内存。 */
    @JavascriptInterface
    public synchronized String ncnnStartEx(final String dataUrl, final String model,
                                           final int scale, final int tile) {
      if (destroyed) return "destroyed";
      /* 页面在 __wowNcnnDone 后可能立刻发起下一轮，而旧线程的 finally 还在
         删 cache/ncnn 的 in.png / mid*.png。此时 ncnnBusy 已被 ncnnResult()
         复位，但 ncnnRunning 仍为 true；只看 busy 会让两轮共用同一批临时文件，
         旧线程删掉新任务的输入导致推理莫名失败，所以这里一并挡住。 */
      if (ncnnBusy || ncnnRunning) {
        /* 上一轮已经算完、但页面没来取结果（页面重载、回调丢失）时，
           busy 会永久停在 true，之后每次点「开始」都只回 busy。这里把残留
           结果丢掉继续跑，别让用户只能杀进程 */
        if (!ncnnRunning) {
          Diag.warn("Infer", "上一轮结果未被取走，丢弃后继续", null);
          ncnnResultJson = null;
          dropNcnnReadyFile();
          clearLastResult();
          ncnnBusy = false;
        } else {
          Diag.warn("Infer", "上一次还没结束，拒绝新的请求", null);
          return "busy";
        }
      }
      /* 40 MB 上限：前端限制输入 20 MB（Base64 约 27 MB），留出余量；
         挡住超大字符串经 JS 桥直接顶爆 Java 堆。与 ncnnCancel/ncnnResult
         共用 Bridge 锁，避免两个并发调用同时通过 busy 检查、起两个子进程。 */
      /* 随包原生模型只有 x2（realsr x2.param/bin、cugan up2x-no-denoise.param/bin）：
         scale=2 跑 1 遍、scale=4 连跑 2 遍 x2；3 没有对应模型，也不能由 x2 叠出，
         必须明确拒绝，不能静默按 2x 出图却在外层报 3x。 */
      if (dataUrl == null || dataUrl.length() < 32
          || dataUrl.length() > 40 * 1024 * 1024
          || (!"RealESRGAN".equals(model) && !"RealCUGAN".equals(model))
          || (scale != 2 && scale != 4)) {
        Diag.warn("Infer", "参数不合法 model=" + model + " scale=" + scale
            + " len=" + (dataUrl == null ? 0 : dataUrl.length()), null);
        return "bad_args";
      }
      /* 同一版本内该模型已被证实 GPU+CPU 双路径都写不出有效图，
         直接让前端走包内 WASM 兼容引擎，不再每张先挂 30 秒 GPU 再试 CPU */
      if (nativeUnstable(model)) return "native_unavailable";
      ncnnBusy = true;
      ncnnRunning = true;
      ncnnCancelled = false;
      ncnnTile = (tile >= 16 && tile <= 256) ? tile : 64;
      Diag.info("Infer", "开始 " + model + " " + scale + "x tile=" + ncnnTile);
      final String du = dataUrl;
      new Thread(new Runnable() {
        @Override
        public void run() {
          runNcnn(du, model, scale);
        }
      }).start();
      return "started";
    }

    /* 取消正在进行的推理：杀掉当前子进程并置取消标志。
       runNcnn 读到进程结束、或结果封装时会按 ncnnCancelled 返回 error:"cancelled"。 */
    @JavascriptInterface
    public synchronized String ncnnCancel() {
      /* 进程还活着时即使 busy 已复位也必须杀掉，避免 onDestroy 漏掉孤儿子进程 */
      if (!ncnnBusy && ncnnProc == null) return "idle";
      ncnnCancelled = true;
      if (!destroyed) Diag.warn("Infer", "收到取消请求，结束子进程", null);
      /* 结果可能已经封装好、页面还没来取。这里一并改写成取消结果，
         否则用户点了取消，页面反而拿到上一轮算好的图。 */
      if (ncnnResultJson != null) {
        dropNcnnReadyFile();
        clearLastResult();
        try {
          JSONObject o = new JSONObject();
          o.put("ok", false);
          o.put("error", "cancelled");
          ncnnResultJson = o.toString();
        } catch (Throwable ignore) {
          ncnnResultJson = "{\"ok\":false,\"error\":\"cancelled\"}";
        }
      }
      Process p = ncnnProc;
      if (p != null) {
        try { p.destroy(); } catch (Throwable ignore) {}
        try { p.destroyForcibly(); } catch (Throwable ignore) {}
      }
      /* 关键：readLine 可能正阻塞在子进程 stdout 上（驱动挂死或被强杀后管道未及时关闭），
         从 cancel 线程直接关掉缓冲读端，立刻解除阻塞让 runNcnn 收尾并回 cancelled */
      BufferedReader r = ncnnBr;
      if (r != null) {
        try { r.close(); } catch (Throwable ignore) {}
      }
      return "ok";
    }

    @JavascriptInterface
    public synchronized String ncnnResult() {
      String s = ncnnResultJson;
      ncnnResultJson = null;
      ncnnBusy = false;
      /* 已取走的成功结果落到 filesDir + SharedPreferences：
         进程重建后仍能按站内 URL 重新绘制，且清缓存不会删掉结果图 */
      if (s != null && ncnnReadyFile != null && ncnnReadyFile.isFile()) {
        try {
          JSONObject o = new JSONObject(s);
          if (o.optBoolean("ok", false)) {
            File kept = persistLastResult(ncnnReadyFile);
            if (kept != null) {
              ncnnReadyFile = kept;
              o.put("url", HOST + "/__wow_ncnn/result.png?t=" + kept.lastModified());
              ncnnLastJson = o.toString();
              prefs().edit().putString(K_LAST_NCNN_JSON, ncnnLastJson).apply();
            } else {
              clearLastResult();
            }
          }
        } catch (Throwable ignore) {
        }
      }
      return s;
    }

    /* 页面/进程重建后取回最近一次已取走的成功结果 */
    @JavascriptInterface
    public synchronized String ncnnLastResult() {
      if (!lastResultReady()) {
        if (ncnnLastJson != null) restoreLastResult();
        if (!lastResultReady()) { ncnnLastJson = null; return null; }
      }
      return ncnnLastJson;
    }

    /* 页面重建/返回前台时查询原生推理状态，用来恢复进度、按钮与丢失的完成回调。
       resultReady=true 表示上一轮已算完、但页面没来取结果（回调在页面切换时丢了）；
       lastResultReady=true 表示结果已被取走且已持久化，进程重建后仍可恢复显示。 */
    @JavascriptInterface
    public synchronized String ncnnStatus() {
      boolean lastReady = lastResultReady();
      try {
        JSONObject o = new JSONObject();
        o.put("running", ncnnRunning);
        o.put("busy", ncnnBusy);
        o.put("resultReady", ncnnResultJson != null);
        o.put("lastResultReady", lastReady);
        return o.toString();
      } catch (Throwable e) {
        return "{\"running\":false,\"busy\":false,\"resultReady\":false,\"lastResultReady\":false}";
      }
    }

    private void ncnnPush(final String jsExpr) {
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          if (destroyed || web == null) return;
          try { web.evaluateJavascript(jsExpr, null); } catch (Throwable ignore) {}
        }
      });
    }

    private void runNcnn(String dataUrl, String model, int scale) {
      File baseDir = null, inFile = null, outFile = null;
      Process ownProc = null;
      BufferedReader br = null;
      try {
        boolean realsr = "RealESRGAN".equals(model);

        /* 1. 输入 PNG 流式落盘（页面传 data URL），不一次性解码成 byte[] */
        baseDir = new File(getCacheDir(), "ncnn");
        baseDir.mkdirs();
        inFile = new File(baseDir, "in.png");
        try (FileOutputStream fo = new FileOutputStream(inFile)) {
          streamBase64(dataUrl, fo);
        }
        /* 解码输入期间用户点了取消：别再解模型、起子进程 */
        if (ncnnCancelled) throw new IOException("cancelled");
        if (inFile.length() < 64) throw new IOException("输入图片数据不完整");

        /* 2. 模型从 assets 解到 filesDir（只解一次）。目录名有讲究：
           realcugan 二进制要求路径含 "models-pro"（据此定 prepadding），
           realsr（shaft 定制版）认 "models-Real-ESRGANv3-anime"，
           与 Pixiv-Shaft 的 extractDir 命名一致，否则报 unknown model dir type。
           realsr 只带 x2：4× = x2 连跑两遍，省一份 x4 模型。 */
        File modelDir = new File(getFilesDir(),
            "ncnn-models/" + (realsr ? "models-Real-ESRGANv3-anime" : "models-pro"));
        String[] names = realsr
            ? new String[]{"x2.bin", "x2.param"}
            : new String[]{"up2x-no-denoise.bin", "up2x-no-denoise.param"};
        boolean missing = false;
        for (String n : names) {
          File f = new File(modelDir, n);
          if (!f.exists() || f.length() == 0) missing = true;
        }
        if (missing) {
          modelDir.mkdirs();
          for (String n : names) {
            try (InputStream is = getAssets().open("models/upscale/" + n);
                 FileOutputStream mo = new FileOutputStream(new File(modelDir, n))) {
              byte[] buf = new byte[16 * 1024];
              int n2;
              while ((n2 = is.read(buf)) > 0) mo.write(buf, 0, n2);
            }
          }
        }

        /* 3. 起进程。tile 64 与 Pixiv-Shaft 一致（省内存、缓存友好）；
           -g 0 自动选 GPU，设备无 Vulkan 时 ncnn 自己回落 CPU。
           两个二进制都固定 -s 2（只有 x2 模型），scale=4 连跑两遍（中转盘临时文件）。
           realcugan 的 -n 必须配 -1 才会读 up2x-no-denoise.param/bin；
           传 -n 0 会去找并不存在的 up2x-denoise0.param 而直接失败。 */
        String nativeDir = getApplicationInfo().nativeLibraryDir;
        File exe = new File(nativeDir, realsr ? "librealsr_ncnn.so" : "librealcugan_ncnn.so");
        /* 结果固定落各 attempt 自己的 result.png，成功后由 /__wow_ncnn/result.png
           流式读给页面。开跑先作废上一轮结果，别让页面取到旧图。
           GPU/CPU 两条路径用不同子目录，万一被强杀的 Vulkan 进程没及时退出，
           也不会写坏 CPU 降级那轮的 in/mid/result 文件。 */
        dropNcnnReadyFile();
        clearLastResult();

        /* 4. 进度：realsr 每块打 %.2f%%，realcugan 每块打 TILE n。
           两者都是「每输入 tile 一行」，每遍块数 = ceil(W/tileN)*ceil(H/tileN)，
           没有额外的 5 遍（-c 是 syncgap-mode，且默认 3 不传）；总块数按遍数累加，
           否则 CUGAN 进度只会爬到 20% 就突然跳 100%。 */
        int passes = scale / 2;
        android.graphics.BitmapFactory.Options opt = new android.graphics.BitmapFactory.Options();
        opt.inJustDecodeBounds = true;
        android.graphics.BitmapFactory.decodeFile(inFile.getAbsolutePath(), opt);
        /* 原生侧统一输入像素预算：前端已有 20 MB 文件和内存保护询问，这里再挡一道
           硬上限，避免异常尺寸直接把子进程或 Java 堆打爆 */
        long maxSide = Math.max(opt.outWidth, opt.outHeight);
        long pixels = (long) opt.outWidth * opt.outHeight;
        if (maxSide > 16384 || pixels > 100_000_000L) {
          throw new IOException(L10n.t(MainActivity.this, "err_infer_too_large",
              "w", opt.outWidth, "h", opt.outHeight));
        }
        int total = 0;
        int tileN = ncnnTile > 0 ? ncnnTile : 64;
        /* 系统可用内存偏紧时只收小本次分块，不改用户设置，降低单次推理峰值 */
        try {
          android.app.ActivityManager am =
              (android.app.ActivityManager) getSystemService(Context.ACTIVITY_SERVICE);
          if (am != null) {
            android.app.ActivityManager.MemoryInfo mi = new android.app.ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            if (mi.availMem < 512L * 1024 * 1024 && tileN > 32) tileN = 32;
          }
        } catch (Throwable ignore) {
        }
        if (opt.outWidth > 0 && opt.outHeight > 0) {
          int tw = (opt.outWidth + tileN - 1) / tileN;
          int th = (opt.outHeight + tileN - 1) / tileN;
          total = tw * th * passes;
        }
        int exit = -1;
        boolean timedOut = false;
        File curIn = inFile;
        int tiles = 0;
        /* 非 progress 行存进错误缓冲，失败时能拿到真实报错 */
        java.util.ArrayDeque<String> errLines = new java.util.ArrayDeque<>();
        /* -g 0 自动选 GPU 在部分驱动上会段错误（#37，exit=139）或写出空图
           （#39，exit=0 但 encode image failed）。GPU 路径失败后自动退回
           -g -1 强制 CPU 重跑一次；CPU 也不能过才按失败上报，避免把可恢复的
           驱动兼容问题直接甩给用户。 */
        String firstErr = null;
        int usedGpu = 0;
        int maxAttempts = ncnnGpuUnstable ? 1 : 2;
        for (int attempt = 0; attempt < maxAttempts; attempt++) {
          if (ncnnCancelled) break;
          int gpu = (attempt == 0 && !ncnnGpuUnstable) ? 0 : -1;
          exit = -1;
          curIn = inFile;
          tiles = 0;
          errLines.clear();
          File dir = new File(baseDir, "a" + attempt);
          if (dir.exists()) deleteChildren(dir);
          dir.mkdirs();
          outFile = new File(dir, "result.png");
          if (attempt > 0) {
            Diag.info("Infer", "GPU 路径失败，改用 CPU 重试 " + model + " " + scale + "x");
          }
          for (int pass = 0; pass < passes; pass++) {
            boolean last = pass == passes - 1;
            File stepOut = last ? outFile : new File(dir, "mid" + pass + ".png");
            if (stepOut.exists()) stepOut.delete();

            ArrayList<String> args = new ArrayList<>();
            args.add(exe.getAbsolutePath());
            args.add("-i"); args.add(curIn.getAbsolutePath());
            args.add("-o"); args.add(stepOut.getAbsolutePath());
            args.add("-m"); args.add(modelDir.getAbsolutePath());
            args.add("-t"); args.add(String.valueOf(tileN));
            args.add("-g"); args.add(String.valueOf(gpu));
            if (realsr) {
              args.add("-s"); args.add("2");
            } else {
              args.add("-s"); args.add("2");
              args.add("-n"); args.add("-1");
            }

            ProcessBuilder pb = new ProcessBuilder(args);
            pb.environment().put("LD_LIBRARY_PATH", nativeDir);
            pb.redirectErrorStream(true);
            Process proc = pb.start();
            ownProc = proc;
            ncnnProc = proc;
            if (ncnnCancelled) { proc.destroyForcibly(); }
            int lastPct = -1;
            if (br != null) br.close();
            br = new BufferedReader(new InputStreamReader(proc.getInputStream()));
            ncnnBr = br;
            /* 无输出看门狗：Vulkan 驱动可能卡在某个 tile 上既不输出也不退出，
               90 秒没有任何 stdout 行就强杀；更常见的是 -g 0 在 0% 初始化阶段
               直接挂死，连第一条 TILE 都打不出来，30 秒即判死并降级 CPU。 */
            final long[] lastLineMs = new long[]{System.currentTimeMillis()};
            final java.util.concurrent.atomic.AtomicInteger tilesSeen =
                new java.util.concurrent.atomic.AtomicInteger(0);
            final boolean[] stopWatch = new boolean[]{false};
            final boolean[] stalledOut = new boolean[]{false};
            Thread watchdog = new Thread(new Runnable() {
              @Override public void run() {
                while (!stopWatch[0] && !ncnnCancelled) {
                  try { Thread.sleep(3000); } catch (InterruptedException ie) { return; }
                  long quiet = System.currentTimeMillis() - lastLineMs[0];
                  boolean gpuStuckAtInit = gpu == 0 && tilesSeen.get() == 0
                      && quiet > NCNN_GPU_INIT_MS;
                  if (quiet > NCNN_STALL_MS || gpuStuckAtInit) {
                    stalledOut[0] = true;
                    if (gpu == 0) ncnnGpuUnstable = true;
                    Diag.warn("Infer", (gpuStuckAtInit ? "GPU 初始化无进度" : "推理长时间无输出")
                        + "，强杀后降级 CPU " + model + " gpu=" + gpu, null);
                    /* 通知页面停掉按时间假爬升的进度环，并说明正在切 CPU */
                    ncnnPush("window.__wowNcnnFallback&&window.__wowNcnnFallback()");
                    proc.destroyForcibly();
                    return;
                  }
                }
              }
            });
            watchdog.setDaemon(true);
            watchdog.start();
            String line;
            /* 取消时子进程被 destroy、ncnnBr 被 cancel 线程关闭，阻塞中的 readLine
               会抛 IOException（read interrupted by close() on another thread）。
               这是取消的正常结果，不是故障：取消标志已置就安静退出循环。 */
            while (true) {
              try {
                line = br.readLine();
              } catch (java.io.IOException ie) {
                if (ncnnCancelled || stalledOut[0]) line = null;
                else throw ie;
              }
              if (line == null) break;
              lastLineMs[0] = System.currentTimeMillis();
              int pct = -1;
              int ti = line.indexOf("TILE ");
              if (ti >= 0 && total > 0) {              tiles++;
                pct = Math.min(99, tiles * 100 / total);
              } else {
                int pi = line.indexOf('%');
                if (pi > 0) {
                  tiles++;
                  int s2 = pi - 1;
                  while (s2 >= 0 && (Character.isDigit(line.charAt(s2)) || line.charAt(s2) == '.')) s2--;
                  String num = line.substring(s2 + 1, pi).trim();
                  try {
                    int lp = (int) Math.min(99, Math.max(0, Float.parseFloat(num)));
                    pct = Math.min(99, tiles * 100 / Math.max(1, total));
                    if (pct < lp) pct = lp;
                  } catch (NumberFormatException ignore) { }
                }
              }
              if (pct >= 0) tilesSeen.set(tiles);
              if (pct < 0) {
                if (errLines.size() >= 20) errLines.pollFirst();
                errLines.addLast(line);
              }
              if (pct >= 0 && pct != lastPct) {
                lastPct = pct;
                ncnnPush("window.__wowNcnnProgress&&window.__wowNcnnProgress(" + pct + ")");
              }
            }
            stopWatch[0] = true;
            watchdog.interrupt();
            boolean settled = true;
            if (stalledOut[0] || ncnnCancelled) {
              /* 看门狗强杀或用户取消后最多再等 5 秒收尸，别跟着 10 分钟总超时
                 耗着；卡在 GPU 内核态的进程可能一时不死，补一次强杀并记录，
                 下一轮用独立子目录，不受它影响 */
              try { settled = proc.waitFor(5000L, TimeUnit.MILLISECONDS); }
              catch (InterruptedException ie) { settled = false; Thread.currentThread().interrupt(); }
              if (!settled) {
                try { proc.destroyForcibly(); } catch (Throwable ignore) {}
                Diag.warn("Infer", "强杀后子进程仍未退出，改在独立目录重试 " + model, null);
              }
            }
            try {
              if (!settled || !proc.waitFor(NCNN_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                timedOut = true;
                proc.destroyForcibly();
                proc.waitFor(2000, TimeUnit.MILLISECONDS);
              }
            } catch (InterruptedException ie) {
              timedOut = true;
              proc.destroyForcibly();
              Thread.currentThread().interrupt();
            }
            exit = timedOut ? -1 : proc.exitValue();
            if (timedOut) {
              errLines.addLast("timeout");
              if (stalledOut[0]) errLines.addLast("stalled");
              break;
            }
            if (exit != 0) {
              if (stalledOut[0]) errLines.addLast("stalled");
              break;
            }
            curIn = stepOut;
          }
          if (ncnnCancelled) break;
          int expectW = opt.outWidth * (1 << passes);
          int expectH = opt.outHeight * (1 << passes);
          if (exit == 0 && validResultImage(outFile, inFile, errLines, expectW, expectH)) {
            usedGpu = gpu;
            break;
          }
          if (exit == 0 && attempt == 0) {
            Diag.warn("Infer", "结果图无效或空白，改用 CPU 重试 " + model + " " + scale + "x", null);
          }
          if (attempt == 0) {
            StringBuilder eb = new StringBuilder("ncnn exit=" + exit);
            for (String el : errLines) eb.append(" | ").append(el);
            firstErr = eb.toString().substring(0, Math.min(eb.length(), 300));
            /* 这台设备的 Vulkan 路径已证实不可用，本进程后续直接走 CPU，
               避免每张图都重复卡 30 秒再降级 */
            if (gpu == 0) ncnnGpuUnstable = true;
          }
          /* 清掉本轮半成品，防止下一次尝试或后续读取撞上旧结果 */
          if (outFile.exists()) outFile.delete();
          for (int p = 0; p < passes; p++) {
            File mp = new File(dir, "mid" + p + ".png");
            if (mp.exists()) mp.delete();
          }
        }

        /* 5. 结果：PNG 落盘后只回站内 URL（页面调 ncnnResult 取，流式读文件） */
        ncnnProc = null;
        JSONObject o = new JSONObject();
        if (ncnnCancelled) {
          o.put("ok", false);
          o.put("error", "cancelled");
        } else if (exit == 0 && validResultImage(outFile, inFile, errLines,
            opt.outWidth * (1 << passes), opt.outHeight * (1 << passes))) {
          /* 只回一个站内 URL（几十字节），PNG 本体由 shouldInterceptRequest
             流式读文件。不把整张图读进 byte[]/Base64/JSON 字符串，避免 OOM。 */
          if (usedGpu < 0) {
            Diag.info("Infer", "CPU 降级成功 " + model + " " + scale + "x");
          }
          ncnnReadyFile = outFile;
          o.put("ok", true);
          o.put("url", HOST + "/__wow_ncnn/result.png?t=" + System.currentTimeMillis());
        } else {
          if (outFile != null && outFile.exists()) outFile.delete();
          StringBuilder eb = new StringBuilder(exit == 0
              ? "blank output (GPU/CPU 均未产出有效图片，可在设置中关闭 GPU 重试)"
              : "ncnn exit=" + exit);
          for (String el : errLines) eb.append(" | ").append(el);
          if (firstErr != null) eb.append(" | GPU 首次失败: ").append(firstErr);
          /* 只有「驱动写出空图/编码失败/挂死」才记为原生不可用；
             偶发 OOM 或子进程异常退出不永久降级，换张小图或重启还能再试 */
          boolean broken = exit == 0;
          for (String el : errLines) {
            String low = el == null ? "" : el.toLowerCase(java.util.Locale.ROOT);
            if (low.contains("encode image") || low.contains("stalled")) broken = true;
          }
          if (broken) markNativeUnstable(model);
          o.put("ok", false);
          o.put("error", eb.toString().substring(0, Math.min(eb.length(), 600)));
        }
        ncnnResultJson = o.toString();
        if (o.optBoolean("ok", false)) {
          Diag.info("Infer", "完成 " + model + " " + scale + "x");
        } else if (ncnnCancelled) {
          Diag.info("Infer", "已取消 " + model + " " + scale + "x");
        } else {
          String failMsg = o.optString("error", "?");
          if (Diag.isOomMessage(failMsg)) {
            /* native 侧内存分配失败（#3、#7~#25、#27 的 stderr 形态）也按环境处理 */
            Diag.warn("Infer", "内存不足 " + model + " " + scale + "x: " + failMsg, null);
          } else {
            Diag.error("Infer", "失败 " + model + " " + scale + "x: " + failMsg, null);
          }
        }
        ncnnPush("window.__wowNcnnDone&&window.__wowNcnnDone()");
      } catch (Throwable e) {
        ncnnReadyFile = null;
        /* 取消触发的 IO 中断不算故障，记一行 INFO 就够，不打堆栈 */
        if (ncnnCancelled) {
          Diag.info("Infer", "已取消 " + model + " " + scale + "x");
        } else if (Diag.isOom(e)) {
          /* 内存不足是可恢复的用户环境问题，记 WARN 留本机，不刷自动上报议题 */
          Diag.warn("Infer", "内存不足 " + model + " " + scale + "x: "
              + e.getMessage(), null);
        } else {
          Diag.error("Infer", "异常 " + model + " " + scale + "x: " + e.getMessage(), e);
        }
        try {
          JSONObject o = new JSONObject();
          o.put("ok", false);
          o.put("error", ncnnCancelled ? "cancelled"
              : (e instanceof OutOfMemoryError
                  ? L10n.t(MainActivity.this, "err_oom_hint")
                  : (e.getMessage() == null ? "ncnn throw" : e.getMessage())));
          ncnnResultJson = o.toString();
        } catch (Throwable ignore) {
          ncnnResultJson = ncnnCancelled
              ? "{\"ok\":false,\"error\":\"cancelled\"}"
              : "{\"ok\":false,\"error\":\"ncnn throw\"}";
        }
        ncnnPush("window.__wowNcnnDone&&window.__wowNcnnDone()");
      } finally {
        if (ncnnBr == br) ncnnBr = null;
        if (br != null) {
          try { br.close(); } catch (Throwable ignore) {}
        }
        /* 结果被取走后 busy 可能已经放行下一轮。旧线程收尾时不能直接把
           ncnnProc 清成 null（会让新任务取消失效），也不能在清临时文件期间
           就放开 running（新任务会撞上同一批 mid*.png）。都放到最后。 */
        if (ncnnProc == ownProc) ncnnProc = null;
        if (inFile != null) inFile.delete();
        /* 成功的结果文件要留给页面 fetch；其余 a0/a1 子目录整层清掉，
           避免强杀残留的 mid/result 堆在缓存里或污染下一轮 */
        if (outFile != null && ncnnReadyFile != outFile) outFile.delete();
        File[] leftovers = (baseDir != null) ? baseDir.listFiles() : null;
        if (leftovers != null) {
          for (File f : leftovers) {
            if (!f.isDirectory() || !f.getName().startsWith("a")) continue;
            File keepDir = ncnnReadyFile == null ? null : ncnnReadyFile.getParentFile();
            if (keepDir != null && f.getName().equals(keepDir.getName())) continue;
            deleteChildren(f);
            f.delete();
          }
        }
        ncnnRunning = false;
      }
    }

    /* ── 历史记录 ─────────────────────────────────────────
       每张算完的图存进应用私有目录：全图一份 + 300px 缩略图一份，
       索引写在 index.json。条数与总字节都封顶，超出按时间删最旧的，
       免得算了几十张大图把手机塞满。缩略图随列表一起回传（data URL），
       页面拿到就能铺网格，不用一张一张再问原生要。 */

    private static final int HIST_MAX = 30;
    private static final long HIST_MAX_BYTES = 200L * 1024 * 1024;

    private boolean histTrashCleaned = false;

    private synchronized File histDir() {
      File d = new File(getFilesDir(), "history");
      if (!d.isDirectory()) d.mkdirs();
      /* 删除采用「先隔离 → 原子写索引 → 清隔离」；若进程在最后一步前中断，
         重启后清掉残留的 .trash-*，不留孤儿文件 */
      if (!histTrashCleaned) {
        histTrashCleaned = true;
        File[] fs = d.listFiles();
        if (fs != null) {
          try {
            File base = d.getCanonicalFile();
            for (File f : fs) {
              if (!f.getName().startsWith(".trash-")) continue;
              if (base.equals(f.getCanonicalFile().getParentFile())) f.delete();
            }
          } catch (Throwable ignore) {
          }
        }
      }
      return d;
    }

    private synchronized org.json.JSONArray histIndex() {
      File f = new File(histDir(), "index.json");
      if (!f.exists()) return new org.json.JSONArray();
      try {
        /* 顶层必须是 JSON 数组，且每项都是对象；半截 JSON 或 {} 都不能当索引用 */
        Object parsed = new org.json.JSONTokener(readText(f)).nextValue();
        if (!(parsed instanceof org.json.JSONArray)) return quarantineBadIndex(f, "历史索引顶层不是数组");
        org.json.JSONArray a = (org.json.JSONArray) parsed;
        for (int i = 0; i < a.length(); i++) {
          if (a.optJSONObject(i) == null) return quarantineBadIndex(f, "历史索引条目损坏");
        }
        return a;
      } catch (Throwable e) {
        return quarantineBadIndex(f, "历史索引解析失败");
      }
    }

    /* 损坏索引先改名留底，别让下一次写入直接覆盖掉唯一的恢复机会 */
    private org.json.JSONArray quarantineBadIndex(File f, String reason) {
      File bad = new File(histDir(), ".index.json.corrupt-" + System.currentTimeMillis());
      boolean kept = f.renameTo(bad);
      Diag.warn("History", reason + "，已隔离损坏索引" + (kept ? "：" + bad.getName() : ""), null);
      return new org.json.JSONArray();
    }

    private synchronized boolean histWrite(org.json.JSONArray a) {
      /* 先写临时文件再原子 rename，避免进程中断把 index.json 截断成半截 JSON */
      File tmp = new File(histDir(), ".index.json.tmp");
      try {
        try (FileOutputStream fo = new FileOutputStream(tmp)) {
          fo.write(a.toString().getBytes("UTF-8"));
          fo.flush();
        }
        boolean ok = tmp.renameTo(new File(histDir(), "index.json"));
        if (!ok) tmp.delete();
        return ok;
      } catch (Throwable ignore) {
        tmp.delete();
        return false;
      }
    }

    /* 历史 id 只允许字母/数字/下划线/短横线，禁止点号与路径分隔符：
       既挡住空 id 让 startsWith 恒真，也挡住 id 拼出额外后缀或伪造路径 */
    private static final Pattern HIST_ID = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");

    private static boolean validHistId(String id) {
      return id != null && HIST_ID.matcher(id).matches();
    }

    private void histDropFiles(String id) {
      if (!validHistId(id)) return;
      File dir = histDir();
      File[] fs = dir.listFiles();
      if (fs == null) return;
      File base;
      try { base = dir.getCanonicalFile(); } catch (IOException e) { return; }
      String a = id + ".";
      String b = id + "-t.";
      for (File f : fs) {
        String n = f.getName();
        if (!n.startsWith(a) && !n.startsWith(b)) continue;
        /* 软链指向目录外时跳过，避免删到历史目录以外的文件 */
        try {
          if (!base.equals(f.getCanonicalFile().getParentFile())) continue;
        } catch (IOException e) { continue; }
        f.delete();
      }
    }

    /* 把 data URL 的 base64 部分流式写盘，只用 8KB 缓冲。
       2× 输出 PNG 动辄几十 MB，Base64.decode(String) 会一次分配整张图的
       byte[]，叠加原 data URL 字符串与 Bitmap 很容易撞上堆上限（#24~#27）。
       Java 9+ 的 substring 会复制整段 base64（又一份 30~40MB），这里直接
       从原串下标读，堆里只留调用方传进来的那一份 data URL 字符串。 */
    private static void streamBase64(String dataUrl, OutputStream out) throws IOException {
      int comma = dataUrl == null ? -1 : dataUrl.indexOf(',');
      if (comma < 0) throw new IOException("data URL 格式错误");
      final String src = dataUrl;
      final int start = comma + 1, end = src.length();
      InputStream in = java.util.Base64.getMimeDecoder().wrap(new InputStream() {
        int pos = start;
        @Override public int read() {
          if (pos >= end) return -1;
          return src.charAt(pos++) & 0xFF;
        }
        @Override public int read(byte[] b, int off, int len) {
          if (pos >= end) return -1;
          int n = Math.min(len, end - pos);
          for (int i = 0; i < n; i++) b[off + i] = (byte) src.charAt(pos++);
          return n;
        }
      });
      try {
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
      } finally {
        in.close();
      }
    }

    /* 一次 read 不保证读满，大图会截断成坏图，这里读到 EOF 为止 */
    /* 只读历史缩略图：正常几 KB，设 256 KB 上限，防止异常/损坏的缩略图
       经 Base64 与 JS 桥顶爆 Java 堆（readAll 仅被 historyList 调用） */
    private byte[] readAll(File f) {
      FileInputStream fi = null;
      try {
        fi = new FileInputStream(f);
        long len = f.length();
        if (len <= 0 || len > 256L * 1024) return null;
        byte[] out = new byte[(int) len];
        int off = 0;
        while (off < out.length) {
          int n = fi.read(out, off, out.length - off);
          if (n <= 0) break;
          off += n;
        }
        if (off == out.length) return out;
        byte[] cut = new byte[off];
        System.arraycopy(out, 0, cut, 0, off);
        return cut;
      } catch (Throwable e) {
        return null;
      } finally {
        if (fi != null) try { fi.close(); } catch (IOException ignore) {}
      }
    }

    /* 按条数与总字节裁剪，从末尾（最旧）开始删。
       大小按磁盘上全图 + 缩略图的实际字节算，不盲信索引里可能过期或被改过的 bytes。 */
    private void histTrim(org.json.JSONArray a) {
      File dir = histDir();
      long[] sizes = new long[a.length()];
      long total = 0;
      for (int i = 0; i < a.length(); i++) {
        org.json.JSONObject o = a.optJSONObject(i);
        if (o == null) continue;
        long actual = histFileBytes(dir, o.optString("id", ""), o.optString("ext", "png"));
        sizes[i] = actual;
        total += actual;
        try { o.put("bytes", actual); } catch (Exception ignore) {}
      }
      int i = a.length() - 1;
      while (i >= 0 && (a.length() > HIST_MAX || total > HIST_MAX_BYTES)) {
        org.json.JSONObject o = a.optJSONObject(i);
        if (o != null) {
          total -= sizes[i];
          histDropFiles(o.optString("id", ""));
        }
        a.remove(i);
        i--;
      }
    }

    private static long histFileBytes(File dir, String id, String ext) {
      if (!validHistId(id)) return 0;
      String e = (ext == null || ext.isEmpty()) ? "png" : ext;
      File img = safeHistFile(dir, id + "." + e);
      File th = safeHistFile(dir, id + "-t.webp");
      return (img != null && img.isFile() ? img.length() : 0)
          + (th != null && th.isFile() ? th.length() : 0);
    }

    private boolean makeThumb(File src, File out) {
      Bitmap bm = null, small = null;
      FileOutputStream fo = null;
      boolean wrote = false;
      try {
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(src.getAbsolutePath(), o);
        int w = o.outWidth, h = o.outHeight;
        if (w <= 0 || h <= 0) return false;
        int sample = 1;
        while (w / (sample * 2) >= 300 && h / (sample * 2) >= 300) sample *= 2;
        o.inJustDecodeBounds = false;
        o.inSampleSize = sample;
        bm = BitmapFactory.decodeFile(src.getAbsolutePath(), o);
        if (bm == null) return false;
        int tw = 300, th = Math.max(1, Math.round(bm.getHeight() * 300f / bm.getWidth()));
        if (bm.getWidth() <= 300) { tw = bm.getWidth(); th = bm.getHeight(); }
        small = Bitmap.createScaledBitmap(bm, tw, th, true);
        fo = new FileOutputStream(out);
        wrote = small.compress(Bitmap.CompressFormat.WEBP, 72, fo);
        if (!wrote) {
          try { fo.close(); } catch (IOException ignore) {}
          fo = new FileOutputStream(out);
          wrote = small.compress(Bitmap.CompressFormat.WEBP, 45, fo);
        }
        if (fo != null) fo.flush();
      } catch (Throwable ignore) {
      } finally {
        if (fo != null) try { fo.close(); } catch (IOException ignore) {}
        if (small != null && small != bm) small.recycle();
        if (bm != null) bm.recycle();
      }
      if (!wrote) {
        try { out.delete(); } catch (Throwable ignore) {}
        return false;
      }
      return true;
    }

    @JavascriptInterface
    public String historySave(String dataUrl, String metaJson) {
      String id = "";
      boolean ok = false;
      try {
        int comma = dataUrl == null ? -1 : dataUrl.indexOf(',');
        if (comma < 0) return "";
        String head = dataUrl.substring(0, comma);
        boolean webp = head.indexOf("image/webp") >= 0;
        String mime = webp ? "image/webp" : "image/png";
        String ext = webp ? "webp" : "png";
        /* 与 ncnnStartEx 同档上限：挡住异常超大字符串经 JS 桥顶爆 Java 堆 */
        if (dataUrl.length() - comma < 64 || dataUrl.length() > 40 * 1024 * 1024) return "";

        File dir = histDir();
        String base = "h" + System.currentTimeMillis();
        id = base;
        /* 同一个毫秒里可能连存 png 与 webp，只查当前后缀会撞出重复 id；
           histDropFiles 按 id 前缀删文件、historyLoad 按 id 找记录，
           重复 id 会让删一条连带把另一张图删掉。两类后缀和缩略图都查一遍。 */
        for (int k = 2; (new File(dir, id + ".png").exists()
            || new File(dir, id + ".webp").exists()
            || new File(dir, id + "-t.webp").exists()); k++) id = base + "-" + k;
        File img = new File(dir, id + "." + ext);
        try (FileOutputStream fo = new FileOutputStream(img)) {
          streamBase64(dataUrl, fo);
        }
        long bytes = img.length();
        if (bytes < 64) { img.delete(); return ""; }
        if (!makeThumb(img, new File(dir, id + "-t.webp"))) {
          Diag.warn("History", "缩略图生成失败，列表时回退原图", null);
        }

        /* 元数据只取固定字段，先限长再解析，挡住超长 metaJson 经 JS 桥放大内存 */
        String meta = (metaJson == null || metaJson.isEmpty() || metaJson.length() > 16 * 1024)
            ? "{}" : metaJson;
        JSONObject m = new JSONObject(meta);
        JSONObject item = new JSONObject();
        item.put("id", id);
        item.put("ts", System.currentTimeMillis());
        item.put("model", m.optString("model", ""));
        item.put("scale", m.optInt("scale", 2));
        item.put("w", m.optInt("w", 0));
        item.put("h", m.optInt("h", 0));
        item.put("ow", m.optInt("ow", 0));
        item.put("oh", m.optInt("oh", 0));
        String nm = m.optString("name", "upscaled");
        item.put("name", nm.length() > 128 ? nm.substring(0, 128) : nm);
        item.put("bytes", bytes);
        item.put("mime", mime);
        item.put("ext", ext);

        org.json.JSONArray a = histIndex();
        org.json.JSONArray b = new org.json.JSONArray();
        b.put(item);
        for (int i = 0; i < a.length(); i++) b.put(a.get(i));
        histTrim(b);
        histWrite(b);
        ok = true;
        return id;
      } catch (Throwable e) {
        /* 图片已落盘但缩略图或索引失败时，别留孤儿文件：
           它们不在 index.json 里，之后的删除与容量裁剪都扫不到 */
        if (!ok) histDropFiles(id);
        return "";
      }
    }

    /* 列表：元数据 + 缩略图 data URL，按时间新到旧 */
    @JavascriptInterface
    public String historyList() {
      org.json.JSONArray out = new org.json.JSONArray();
      org.json.JSONArray a = histIndex();
      File dir = histDir();
      for (int i = 0; i < a.length(); i++) {
        JSONObject o = a.optJSONObject(i);
        if (o == null || !validHistId(o.optString("id"))) continue;
        try {
          JSONObject c = new JSONObject(o.toString());
          String hid = o.optString("id");
          File t = safeHistFile(dir, hid + "-t.webp");
          byte[] tb = (t != null && t.exists()) ? readAll(t) : null;
          if (tb != null && tb.length > 0) {
            c.put("thumb", "data:image/webp;base64,"
                + Base64.encodeToString(tb, Base64.NO_WRAP));
          } else {
            /* 缩略图缺失时回退读小体积原图，避免网格出现空白项；
               大图仍由点击后的流式 URL 打开，不经 JS 桥搬 Base64 */
            String ext = o.optString("ext", "png");
            if ("upscaled.png".equals(ext)) ext = "png";
            if (!"png".equals(ext) && !"webp".equals(ext)) ext = "png";
            String mime = "webp".equals(ext) ? "image/webp" : "image/png";
            File full = safeHistFile(dir, hid + "." + ext);
            if (full != null && full.isFile() && full.length() > 0
                && full.length() <= 256 * 1024) {
              byte[] fb = readAll(full);
              if (fb != null && fb.length > 0) {
                c.put("thumb", "data:" + mime + ";base64,"
                    + Base64.encodeToString(fb, Base64.NO_WRAP));
              }
            }
          }
          out.put(c);
        } catch (Throwable ignore) {
        }
      }
      return out.toString();
    }

    /* 全图：点开大图时才取，避免列表一次搬几十兆 */
    @JavascriptInterface
    public String historyLoad(String id) {
      if (!validHistId(id)) return "";
      try {
        org.json.JSONArray a = histIndex();
        for (int i = 0; i < a.length(); i++) {
          JSONObject o = a.optJSONObject(i);
          if (o == null || !id.equals(o.optString("id"))) continue;
          String hid = safeFileName(id);
          String ext = safeFileName(o.optString("ext", "png"));
          if ("upscaled.png".equals(ext)) ext = "png";
          String mime = o.optString("mime", "image/png");
          if (!"image/png".equals(mime) && !"image/webp".equals(mime)) mime = "image/png";
          File f = safeHistFile(histDir(), hid + "." + ext);
          if (f == null) return "";
          /* 64 MB 上限：再大的图转 Base64 字符串会顶爆 Java 堆（UTF-16 下
             每字节约 2.67 字符），与其必 OOM，不如让页面走「历史项缺失」提示 */
          if (!f.exists() || f.length() <= 0 || f.length() > 64L * 1024 * 1024) return "";
          /* 流式编码 + 按最终长度预分配：不再先 readAll 成 byte[]，
             也避免 StringBuilder 扩容时新旧字符数组同时驻留形成峰值 */
          final StringBuilder sb = new StringBuilder((int) (f.length() * 4 / 3) + 32);
          sb.append("data:").append(mime).append(";base64,");
          OutputStream enc = java.util.Base64.getEncoder().wrap(new OutputStream() {
            @Override public void write(int c) { sb.append((char) c); }
            @Override public void write(byte[] b, int off, int len) {
              for (int i = 0; i < len; i++) sb.append((char) b[off + i]);
            }
          });
          FileInputStream fi = new FileInputStream(f);
          try {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fi.read(buf)) > 0) enc.write(buf, 0, n);
            enc.flush();
          } finally {
            fi.close();
          }
          return sb.toString();
        }
      } catch (Throwable ignore) {
      }
      return "";
    }

    /* 站内 /__wow_hist/<id>.<ext> 的流式响应：页面查看历史大图直接用 URL，
       不经 JS 桥搬 Base64；id/ext 白名单 + canonical 路径防护。 */
    WebResourceResponse serveHistoryImage(String path) {
      String tail = path.substring("/__wow_hist/".length());
      int dot = tail.lastIndexOf('.');
      if (dot <= 0) return plain(404, "Not Found");
      String id = safeFileName(tail.substring(0, dot));
      String ext = safeFileName(tail.substring(dot + 1));
      if (!validHistId(id) || !("png".equals(ext) || "webp".equals(ext))) return plain(404, "Not Found");
      org.json.JSONArray a = histIndex();
      boolean found = false;
      for (int i = 0; i < a.length(); i++) {
        JSONObject o = a.optJSONObject(i);
        if (o != null && id.equals(o.optString("id"))
            && ext.equals(safeFileName(o.optString("ext", "png")))) { found = true; break; }
      }
      if (!found) return plain(404, "Not Found");
      File f = safeHistFile(histDir(), id + "." + ext);
      if (f == null || !f.isFile() || f.length() <= 0) return plain(404, "Not Found");
      String mime = "webp".equals(ext) ? "image/webp" : "image/png";
      try {
        FileInputStream in = new FileInputStream(f);
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Content-Length", String.valueOf(f.length()));
        headers.put("Content-Type", mime);
        return new WebResourceResponse(mime, null, 200, "OK", headers, in);
      } catch (IOException e) {
        return plain(404, "Not Found");
      }
    }

    /* 历史大图保存到相册：按 id 从历史文件读，不要求页面回传几十 MB dataUrl */
    @JavascriptInterface
    public void saveHistoryImage(final String id) {
      new Thread(new Runnable() {
        @Override public void run() {
          final boolean[] ok = new boolean[1];
          String msg;
          final String n = validHistId(id) ? safeFileName(id) : "";
          File src = null;
          String ext = "png";
          if (n.isEmpty()) {
            msg = L10n.t(MainActivity.this, "toast_hist_missing");
          } else {
            /* 从历史索引确认 id 与真实扩展名，再直接流式复制原文件到相册；
               不再经 historyLoad() 拼出几十 MB Base64 字符串，保存大图也不会顶爆 Java 堆 */
            org.json.JSONArray a = histIndex();
            for (int i = 0; i < a.length(); i++) {
              JSONObject o = a.optJSONObject(i);
              if (o != null && n.equals(o.optString("id"))) {
                String e = safeFileName(o.optString("ext", "png"));
                if ("png".equals(e) || "webp".equals(e)) ext = e;
                break;
              }
            }
            src = safeHistFile(histDir(), n + "." + ext);
          }
          if (src == null || !src.isFile() || src.length() <= 0) {
            msg = L10n.t(MainActivity.this, "toast_hist_missing");
          } else {
            final File file = src;
            final String finalExt = ext;
            final String mime = "webp".equals(ext) ? "image/webp" : "image/png";
            msg = saveWith("wow-history-" + n + "." + finalExt, mime, new ImageSink() {
              @Override public void write(OutputStream os) throws IOException {
                FileInputStream in = new FileInputStream(file);
                try {
                  byte[] buf = new byte[8192];
                  int c;
                  while ((c = in.read(buf)) > 0) os.write(buf, 0, c);
                } finally {
                  in.close();
                }
              }
            }, ok);
          }
          final String fmsg = msg;
          if (!ok[0]) Diag.error("Save", fmsg, null);
          else Diag.info("Save", fmsg);
          runOnUiThread(new Runnable() {
            @Override public void run() {
              Toast.makeText(MainActivity.this, fmsg, Toast.LENGTH_LONG).show();
            }
          });
        }
      }).start();
    }

    private static void restoreTrash(ArrayList<File[]> pairs) {
      for (int i = pairs.size() - 1; i >= 0; i--) {
        File[] p = pairs.get(i);
        try { p[1].renameTo(p[0]); } catch (Throwable ignore) {}
      }
    }

    @JavascriptInterface
    public synchronized boolean historyDelete(String id) {
      if (!validHistId(id)) return false;
      try {
        org.json.JSONArray a = histIndex();
        org.json.JSONArray b = new org.json.JSONArray();
        boolean found = false;
        for (int i = 0; i < a.length(); i++) {
          JSONObject o = a.optJSONObject(i);
          if (o == null) continue;
          if (id.equals(o.optString("id"))) found = true;
          else b.put(o);
        }
        if (!found) return true;
        File dir = histDir();
        File base = dir.getCanonicalFile();
        String pa = id + ".", pb = id + "-t.";
        ArrayList<File[]> pairs = new ArrayList<File[]>();
        File[] fs = dir.listFiles();
        if (fs != null) {
          for (File f : fs) {
            String n = f.getName();
            if (!n.startsWith(pa) && !n.startsWith(pb)) continue;
            if (!base.equals(f.getCanonicalFile().getParentFile())) continue;
            File q = new File(dir, ".trash-" + n);
            if (q.exists() && !q.delete()) { restoreTrash(pairs); return false; }
            if (!f.renameTo(q)) { restoreTrash(pairs); return false; }
            pairs.add(new File[] { f, q });
          }
        }
        /* 先把文件同目录原子改名隔离，再原子写索引，最后删隔离文件；
           任一步失败都把文件还原，避免「索引还在但原图已删」的死链 */
        if (!histWrite(b)) { restoreTrash(pairs); return false; }
        for (File[] p : pairs) p[1].delete();
        return true;
      } catch (Throwable e) {
        return false;
      }
    }

    @JavascriptInterface
    public void saveDataUrl(final String dataUrl, final String name) {
      new Thread(new Runnable() {
        @Override
        public void run() {
          final boolean[] ok = new boolean[1];
          final String msg = save(dataUrl, name, ok);
          if (!ok[0]) {
            Diag.error("Save", msg, null);
          } else {
            Diag.info("Save", String.valueOf(msg));
          }
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show();
            }
          });
        }
      }).start();
    }

    /* 设置里切深/浅色时调用：状态栏、导航栏、WebView 底色跟页面一起变。
       跟随系统时页面也会调这里，所以不依赖 Activity 重建。 */
    @JavascriptInterface
    public void setNight(final boolean night) {
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          applyBars(night);
        }
      });
    }

    /* 保存目录
       默认写「Download/Wow画质提升」；可以用 SAF 指定一个目录，权限持久化，
       重启后仍然有效。设置页的小字显示的就是文件管理里那一层目录。 */

    @JavascriptInterface
    public String getSaveDir() {
      JSONObject o = new JSONObject();
      try {
        String uri = prefs().getString(K_DIR, "");
        boolean configured = uri != null && !uri.isEmpty();
        boolean valid = configured && hasTreeWrite(Uri.parse(uri));
        o.put("custom", valid);
        o.put("needRegrant", configured && !valid);
        o.put("label", valid ? treeLabel(Uri.parse(uri)) : SAVE_LABEL);
      } catch (Exception ignore) {
      }
      return o.toString();
    }

    @JavascriptInterface
    public String pickSaveDir() {
      try {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(i, REQ_DIR);
        return "opened";
      } catch (Exception e) {
        return L10n.t(MainActivity.this, "err_dir_picker_fail", "msg", e.getMessage());
      }
    }

    @JavascriptInterface
    public void resetSaveDir() {
      String old = prefs().getString(K_DIR, "");
      if (old != null && !old.isEmpty()) {
        try {
          getContentResolver().releasePersistableUriPermission(Uri.parse(old),
              Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception ignore) {
        }
      }
      prefs().edit().remove(K_DIR).apply();
    }

    /* 设置里「GitHub 仓库」：交给系统浏览器打开，不在 WebView 里跳走。
       只放行 https，避免把 file:// 或 intent:// 这类地址递进浏览器。 */

    @JavascriptInterface
    public String openUrl(String url) {
      try {
        if (url == null || url.length() > 8192) {
          return L10n.t(MainActivity.this, "err_host_not_allowed", "url", "");
        }
        String s = url.trim();
        Uri u = Uri.parse(s);
        /* https + 禁止 userInfo：挡住 https://github.com@evil.com 这类视觉欺骗 */
        if (!"https".equalsIgnoreCase(u.getScheme()) || u.getUserInfo() != null) {
          return L10n.t(MainActivity.this, "err_https_only");
        }
        String h = u.getHost();
        if (h == null) return L10n.t(MainActivity.this, "err_host_not_allowed", "url", "");
        h = h.toLowerCase(Locale.US);
        boolean ok = false;
        for (String host : OPEN_HOSTS) {
          if (h.equals(host) || h.endsWith("." + host)) { ok = true; break; }
        }
        if (!ok) return L10n.t(MainActivity.this, "err_host_not_allowed", "url", h);
        Intent i = new Intent(Intent.ACTION_VIEW, u);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(i);
        return "ok";
      } catch (Exception e) {
        return L10n.t(MainActivity.this, "err_browser_fail", "msg", e.getMessage());
      }
    }

    /* 支持开发的收款码
       随包放在 assets/support/wechat.png。这里直接读那份资源写进相册，不经过页面：
       省一次 base64 编解码，也避免重新压缩把码糊掉。
       Android 10 起写 MediaStore 的 Pictures 集合，目录由系统建；
       26-28 没有免权限的公共图片目录，落到应用自己的外部图片目录。 */
    @JavascriptInterface
    public String saveSupportQr() {
      InputStream in = null;
      try {
        in = getAssets().open("support/wechat.png");
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        byte[] bytes = bos.toByteArray();

        String fileName = "wow-wechat-qr-" + System.currentTimeMillis() + ".png";
        if (Build.VERSION.SDK_INT >= 29) {
          ContentValues cv = new ContentValues();
          cv.put(MediaStore.Images.Media.DISPLAY_NAME, fileName);
          cv.put(MediaStore.Images.Media.MIME_TYPE, "image/png");
          cv.put(MediaStore.Images.Media.RELATIVE_PATH,
              Environment.DIRECTORY_PICTURES + "/" + SAVE_SUB);
          Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv);
          if (uri == null) return L10n.t(MainActivity.this, "err_qr_no_perm");
          try (OutputStream os = getContentResolver().openOutputStream(uri)) {
            if (os == null) {
              try { getContentResolver().delete(uri, null, null); } catch (Throwable ignore) {}
              return L10n.t(MainActivity.this, "err_qr_write_fail");
            }
            os.write(bytes);
          }
          return L10n.t(MainActivity.this, "msg_qr_saved", "sub", SAVE_SUB);
        }

        File base = getExternalFilesDir(Environment.DIRECTORY_PICTURES);
        if (base == null) return L10n.t(MainActivity.this, "err_no_writable_dir");
        File dir = new File(base, SAVE_SUB);
        if (!dir.exists() && !dir.mkdirs()) return L10n.t(MainActivity.this, "err_mkdir_fail");
        File f = new File(dir, fileName);
        boolean ok = false;
        try (FileOutputStream fo = new FileOutputStream(f)) {
          fo.write(bytes);
          ok = true;
        } finally {
          if (!ok) f.delete();
        }
        return L10n.t(MainActivity.this, "msg_saved_path", "path", f.getAbsolutePath());
      } catch (Exception e) {
        return L10n.t(MainActivity.this, "err_save_fail", "msg", e.getMessage());
      } finally {
        try {
          if (in != null) in.close();
        } catch (Exception ignore) {
        }
      }
    }

    /* 通知栏进度
       返回值给页面判断：on / off / denied / unsupported。
       Android 13 起要先拿到 POST_NOTIFICATIONS，没给就弹系统授权框。 */

    private boolean canNotify() {
      if (Build.VERSION.SDK_INT < 33) return true;
      return checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
          == PackageManager.PERMISSION_GRANTED;
    }

    private void ensureChannel() {
      if (Build.VERSION.SDK_INT < 26) return;
      NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
      if (nm == null) return;
      /* 两条通知分渠道：进度这条必须安静（每秒刷一次，响了没法用），
         完成那条要能出声、能弹横幅，所以走 HIGH 并把声音和震动显式写上 */
      if (nm.getNotificationChannel(CH_PROGRESS) == null) {
        NotificationChannel ch = new NotificationChannel(CH_PROGRESS,
            L10n.t(MainActivity.this, "notif_channel_progress"),
            NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        ch.enableVibration(false);
        ch.setSound(null, null);
        nm.createNotificationChannel(ch);
      }
      if (nm.getNotificationChannel(CH_DONE) == null) {
        NotificationChannel ch = new NotificationChannel(CH_DONE,
            L10n.t(MainActivity.this, "notif_channel_done"),
            NotificationManager.IMPORTANCE_HIGH);
        ch.setShowBadge(true);
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[] { 0, 180, 120, 180 });
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
        ch.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), attrs);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
      }
      /* 旧渠道留着会在系统设置里多出一个同样的「增强完成」，顺手清掉 */
      if (nm.getNotificationChannel(CH_DONE_OLD) != null) {
        nm.deleteNotificationChannel(CH_DONE_OLD);
      }
    }

    @JavascriptInterface
    public boolean getNotify() {
      return prefs().getBoolean(K_NOTIF, false);
    }

    @JavascriptInterface
    public String setNotify(boolean on) {
      if (!on) {
        prefs().edit().putBoolean(K_NOTIF, false).apply();
        cancelNotif();
        return "off";
      }
      if (!canNotify()) {
        /* 系统权限还没给：先别把开关写成开，等 onRequestPermissionsResult
           按真实结果落盘并回调页面，避免弹窗期间页面提前显示「已开启」 */
        prefs().edit().putBoolean(K_NOTIF, false).apply();
        if (Build.VERSION.SDK_INT >= 33) {
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_NOTIF);
            }
          });
        }
        return "denied";
      }
      prefs().edit().putBoolean(K_NOTIF, true).apply();
      return "on";
    }

    private void cancelNotif() {
      try {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        /* 进度与完成两条一起收：关掉开关后，通知栏不该还留着「画质提升完成」 */
        if (nm != null) {
          nm.cancel(NID_PROGRESS);
          nm.cancel(NID_DONE);
        }
      } catch (Throwable ignore) {
      }
    }

    /* 锁屏保活：开关存本机，锁由 Activity 持有，关掉时立刻还回去。
       开启时如果还没有「忽略电池优化」豁免，跳系统页让用户点允许；
       点了不允许直接返回，onResume 会把开关和锁一起撤销（见 checkKeepExempt）。 */
    @JavascriptInterface
    public boolean getKeepAwake() {
      return prefs().getBoolean(K_KEEP, false);
    }

    @JavascriptInterface
    public String setKeepAwake(boolean on) {
      if (!on) {
        prefs().edit().putBoolean(K_KEEP, false).apply();
        applyKeepAwake();
        keepAwaiting = false;
        keepLeft = false;
        return "off";
      }
      if (!batteryExempt()) {
        /* 先去系统页确认豁免，回来由 checkKeepExempt 再落盘开关并持锁，
           避免用户还没确认就显示「已加入白名单」 */
        askBatteryExempt();
        if (batteryExempt()) {
          prefs().edit().putBoolean(K_KEEP, true).apply();
          applyKeepAwake();
          return "on";
        }
        return "pending";
      }
      prefs().edit().putBoolean(K_KEEP, true).apply();
      applyKeepAwake();
      return "on";
    }

    /* 主题色：动态色彩走系统从壁纸生成的那整套色板（Android 12 起），
       关掉回默认蓝。12 以下没有这套调色板，直接告诉页面不支持，页面把开关置灰。 */
    @JavascriptInterface
    public String getThemeColor() {
      JSONObject o = new JSONObject();
      try {
        boolean supported = Build.VERSION.SDK_INT >= 31;
        boolean on = supported && prefs().getBoolean(K_TONE, false);
        o.put("supported", supported);
        o.put("dynamic", on);
        o.put("accent", on ? systemAccent() : DEFAULT_ACCENT);
        /* 深浅两套一起给：页面切外观时直接从缓存里换，不用再问一次原生 */
        if (on) {
          o.put("light", palette(false));
          o.put("dark", palette(true));
        }
      } catch (Exception ignore) {
      }
      return o.toString();
    }

    @JavascriptInterface
    public String setDynamicColor(boolean on) {
      if (Build.VERSION.SDK_INT < 31) return "unsupported";
      prefs().edit().putBoolean(K_TONE, on).apply();
      return on ? systemAccent() : DEFAULT_ACCENT;
    }

    /* 整套 Material 配色
       照 YunX 的 dynamicLightColorScheme / dynamicDarkColorScheme：读系统按壁纸
       生成的色板（system_accent1/2/3、system_neutral1/2），按 Material 3 的
       tone 档位取色 —— primary 浅色 tone40 / 深色 tone80，容器 90/30，描边 50/60。

       档位后缀各机型不统一：AOSP 里 system_accent1_100 是 tone10（深）、
       _1000 是 tone100（白），部分 ROM 正好反过来（实测 ColorOS 上 _100 是浅、
       _1000 是黑）。所以不按名字拼档位，而是把该色族读得到的档全取出来，
       按实际亮度挑最接近目标 tone 的那一档。换机型、换壁纸都只跟颜色本身有关。 */
    private JSONObject palette(boolean dark) throws Exception {
      JSONObject p = new JSONObject();
      p.put("primary", tone("system_accent1", dark ? 80 : 40, DEFAULT_ACCENT));
      p.put("onPrimary", tone("system_accent1", dark ? 20 : 100, dark ? "#201A00" : "#FFFFFF"));
      p.put("primaryContainer", tone("system_accent1", dark ? 30 : 90, "#DCE3FF"));
      p.put("onPrimaryContainer", tone("system_accent1", dark ? 90 : 10, "#00174B"));
      p.put("secondary", tone("system_accent2", dark ? 80 : 40, "#5A5D72"));
      p.put("onSecondary", tone("system_accent2", dark ? 20 : 100, "#FFFFFF"));
      p.put("tertiary", tone("system_accent3", dark ? 80 : 40, "#75546E"));
      p.put("background", tone("system_neutral1", dark ? 6 : 98, dark ? "#111318" : "#FDFBFF"));
      p.put("onBackground", tone("system_neutral1", dark ? 90 : 10, dark ? "#E2E2E9" : "#1A1C1F"));
      p.put("surfaceVariant", tone("system_neutral2", dark ? 30 : 90, dark ? "#44474F" : "#E2E2EC"));
      p.put("onSurfaceVariant", tone("system_neutral2", dark ? 80 : 30, dark ? "#C4C6D0" : "#45464F"));
      p.put("outline", tone("system_neutral2", dark ? 60 : 50, dark ? "#8E9099" : "#75777F"));
      p.put("outlineVariant", tone("system_neutral2", dark ? 30 : 80, dark ? "#44474F" : "#C5C6D0"));
      p.put("error", dark ? "#F2B8B5" : "#B3261E");
      return p;
    }

    /* 系统色板的档位后缀，机型之间存在的档位不完全一样，读不到的跳过 */
    private static final int[] TONES = {0, 10, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000};

    /* 在某个色族里挑亮度最接近 targetTone 的一档 */
    private String tone(String family, int targetTone, String fallback) {
      int best = -1;
      double bestDiff = Double.MAX_VALUE;
      for (int t : TONES) {
        int c = sys(family + "_" + t);
        if (c == -1) continue;
        double d = Math.abs(lum(c) * 100 - targetTone);
        if (d < bestDiff) {
          bestDiff = d;
          best = c;
        }
      }
      return best == -1 ? fallback : String.format("#%06X", 0xFFFFFF & best);
    }

    /* 感知亮度 0..1，只用来看这一档偏深还是偏浅 */
    private static double lum(int c) {
      int r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
    }

    /* 读一档系统色，没有这一档返回 -1（黑色是 0xFF000000，不能用 0 判空） */
    private int sys(String name) {
      try {
        int id = getResources().getIdentifier(name, "color", "android");
        if (id == 0) return -1;
        return getResources().getColor(id, getTheme());
      } catch (Throwable e) {
        return -1;
      }
    }

    /* pct < 0 表示收掉通知；0 表示开始（不确定进度），1..99 是百分比 */
    @JavascriptInterface
    public void notifyProgress(final int pct, final String title) {
      if (!prefs().getBoolean(K_NOTIF, false)) return;
      if (pct < 0) { cancelNotif(); return; }
      if (!canNotify()) return;
      final String safeTitle = (title == null || title.length() <= 200)
          ? title : title.substring(0, 200);
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          try {
            ensureChannel();
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            Intent open = new Intent(MainActivity.this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(MainActivity.this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(MainActivity.this, CH_PROGRESS)
                : new Notification.Builder(MainActivity.this);
            b.setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(safeTitle == null || safeTitle.isEmpty()
                    ? L10n.t(MainActivity.this, "notif_title") : safeTitle)
                .setContentIntent(pi)
                .setOngoing(pct < 100)
                .setOnlyAlertOnce(true);
            if (pct <= 0) {
              b.setContentText(L10n.t(MainActivity.this, "notif_calculating"))
                  .setProgress(0, 0, true);
            } else {
              b.setContentText(L10n.t(MainActivity.this, "notif_pct", "pct", pct))
                  .setProgress(100, pct, false);
            }
            nm.notify(NID_PROGRESS, b.build());
          } catch (Throwable ignore) {
          }
        }
      });
    }

    /* 出图之后单独弹一条完成通知：进度那条停在 100% 只是收尾，
       真正「好了」要让用户在别的界面也收到。换新 id 才能重新提示一次。 */
    @JavascriptInterface
    public void notifyDone() {
      if (!prefs().getBoolean(K_NOTIF, false)) return;
      if (!canNotify()) return;
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          try {
            ensureChannel();
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            nm.cancel(NID_PROGRESS);
            Intent open = new Intent(MainActivity.this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
            PendingIntent pi = PendingIntent.getActivity(MainActivity.this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(MainActivity.this, CH_DONE)
                : new Notification.Builder(MainActivity.this);
            b.setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(L10n.t(MainActivity.this, "notif_done_title"))
                .setContentText(L10n.t(MainActivity.this, "notif_done_text"))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setWhen(System.currentTimeMillis());
            if (Build.VERSION.SDK_INT < 26) {
              /* 8.0 以下没有渠道，声音和震动只能挂在通知上 */
              b.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION));
              b.setVibrate(new long[] { 0, 180, 120, 180 });
            }
            /* 同一个 id 连发两次，系统会当成内容更新静默处理，先收掉再发才能再提示一次 */
            nm.cancel(NID_DONE);
            nm.notify(NID_DONE, b.build());
          } catch (Throwable ignore) {
          }
        }
      });
    }

    /* 计算期间给窗口加 FLAG_KEEP_SCREEN_ON：
       熄屏后系统会把页面冻住，推理停摆，表现就是「进度条不动、特别慢」。 */
    @JavascriptInterface
    public void setBusy(final boolean on) {
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          if (on) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
          } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
          }
        }
      });
    }

    @JavascriptInterface
    public long cacheSize() {
      return measureCache();
    }

    /* 检查更新确认「已经是最新版」之后，清掉严格旧版的安装包残留。
       不能整目录清空：同版本包可能是用户正在重试安装（例如系统安装器拒签
       #28 后准备重装），清掉会直接导致 #29 的 ENOENT。判定与 startup 共用
       pruneOldApks，返回本次释放的字节数。 */
    @JavascriptInterface
    public long cleanUpdate() {
      return pruneOldApks().optLong("bytes", 0);
    }

    /* 设置里「清除旧版安装包」用的：启动自动清理只删严格旧版与残包，
       用户主动点开关时连同当前版本的安装残留一起清掉，但仍保护正等着装的那个包（#29）。 */
    @JavascriptInterface
    public String clearOldApks() {
      return pruneOldApks(true).toString();
    }

    /* 系统当前是不是深色。页面的「跟随系统」必须问这里，不能靠
       prefers-color-scheme：WebView 的媒体查询受 App 主题影响，
       系统明明没开深色也可能报 dark（上一版就是这么误判的）。 */
    @JavascriptInterface
    public boolean isSystemDark() {
      return (getResources().getConfiguration().uiMode
          & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /* 系统语言标签（zh-CN / zh-TW / en / ja …），给设置里的「跟随系统」用。
       Locale 在 API 17+ 都有 toLanguageTag；老设备退回 language + country 拼。 */
    @JavascriptInterface
    public String getSystemLang() {
      try {
        java.util.Locale loc = getResources().getConfiguration().locale;
        if (loc == null) loc = java.util.Locale.getDefault();
        String tag = loc.toLanguageTag();
        return tag == null ? "zh-CN" : tag;
      } catch (Throwable e) {
        return "zh-CN";
      }
    }

    /* 返回本次清掉的字节数。WebView.clearCache 只能在 UI 线程调，
       所以下派到主线程再等它一下；JS 跑在 WebView 的脚本线程，不会卡界面。
       只清缓存目录和 HTTP/代码缓存，localStorage 里的设置项与页面历史都留下。 */
    @JavascriptInterface
    public long clearCache() {
      final long before = measureCache();
      final WebView wv = web;
      final CountDownLatch lock = new CountDownLatch(1);
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          try {
            if (wv != null) wv.clearCache(true);
          } catch (Throwable ignore) {
            /* WebView 已经销毁也无所谓，下面照删目录 */
          } finally {
            lock.countDown();
          }
        }
      });
      try {
        lock.await(1500, TimeUnit.MILLISECONDS);
      } catch (InterruptedException ignore) {
      }
      wipeCacheDirs();
      return Math.max(0, before - measureCache());
    }

    /* 当前版本，设置页先拿它填右侧文字 */
    @JavascriptInterface
    public String appInfo() {
      JSONObject o = new JSONObject();
      try {
        o.put("versionName", localVersionName());
        o.put("versionCode", localVersionCode());
      } catch (Exception ignore) {
      }
      return o.toString();
    }

    /* 页面偏好的原生镜像。JS 侧只传偏好键的字符串值，不碰历史图片、
       诊断日志这些本来就在 filesDir 的数据。上限 16KB，防止误传大对象。 */
    @JavascriptInterface
    public String getJsSettings() {
      try {
        return prefs().getString(PREF_JS_SETTINGS, "");
      } catch (Throwable e) {
        return "";
      }
    }

    @JavascriptInterface
    public void setJsSettings(String json) {
      if (json == null || json.length() > 16 * 1024) return;
      try {
        /* 只接受 JSON 对象、白名单键与短字符串值，规范化后落盘，
           防止 JS 侧借桥接往 SharedPreferences 塞任意键或超大内容 */
        JSONObject in = new JSONObject(json);
        JSONObject clean = new JSONObject();
        for (String k : JS_SETTING_KEYS) {
          if (!in.has(k)) continue;
          Object v = in.get(k);
          if (!(v instanceof String)) continue;
          String s = (String) v;
          if (s.length() > 512) continue;
          clean.put(k, s);
        }
        prefs().edit().putString(PREF_JS_SETTINGS, clean.toString()).apply();
      } catch (Throwable ignore) {
      }
    }

    /* 诊断日志
       页面只负责展示与点击，报告的拼装、脱敏、落盘、分享都在原生做：
       环境信息只有原生拿得到，日志文件也只有原生能读。 */
    @JavascriptInterface
    public String diagReport(String extra) {
      return Diag.buildReport(MainActivity.this, extra);
    }

    @JavascriptInterface
    public String diagEntries(int limit) {
      return Diag.entriesJson(MainActivity.this, limit);
    }

    @JavascriptInterface
    public int diagCount() {
      return Diag.countErrors(MainActivity.this);
    }

    @JavascriptInterface
    public String feedbackUrl(String extra) {
      return Diag.feedbackUrl(MainActivity.this, extra);
    }

    @JavascriptInterface
    public void diagCopy(final String extra) {
      final String text = Diag.buildReport(MainActivity.this, extra);
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          android.content.ClipboardManager cm = (android.content.ClipboardManager)
              MainActivity.this.getSystemService(CLIPBOARD_SERVICE);
          if (cm == null) {
            L10n.toast(MainActivity.this, Toast.LENGTH_SHORT, "toast_clipboard_unsupported");
            return;
          }
          cm.setPrimaryClip(android.content.ClipData.newPlainText("Wow 诊断日志", text));
          L10n.toast(MainActivity.this, Toast.LENGTH_SHORT, "toast_diag_copied");
        }
      });
    }

    @JavascriptInterface
    public void diagExport(final String extra) {
      new Thread(new Runnable() {
        @Override
        public void run() {
          String msg;
          try {
            msg = Diag.saveReport(MainActivity.this,
                Diag.buildReport(MainActivity.this, extra));
          } catch (Throwable e) {
            msg = L10n.t(MainActivity.this, "err_export_fail", "msg", e.getMessage());
          }
          final String out = msg;
          runOnUiThread(new Runnable() {
            @Override
            public void run() {
              Toast.makeText(MainActivity.this, out, Toast.LENGTH_LONG).show();
            }
          });
        }
      }).start();
    }

    @JavascriptInterface
    public void diagShare(final String extra) {
      try {
        startActivity(Diag.shareIntent(MainActivity.this,
            Diag.buildReport(MainActivity.this, extra)));
      } catch (Throwable e) {
        L10n.toast(MainActivity.this, Toast.LENGTH_LONG, "toast_share_fail", "msg", e.getMessage());
      }
    }

    @JavascriptInterface
    public void diagClear() {
      Diag.clear(MainActivity.this);
    }

    /* 有异常自动上报。默认开；关掉后 ERROR / CRASH 只落本地日志 */
    @JavascriptInterface
    public boolean getAutoReportDiag() {
      return Diag.autoReport(MainActivity.this);
    }

    @JavascriptInterface
    public void setAutoReportDiag(boolean on) {
      Diag.setAutoReport(MainActivity.this, on);
      Diag.info("Diag", "异常自动上报=" + (on ? "开" : "关"));
    }

    @JavascriptInterface
    public boolean getAutoUpdate() {
      return Diag.autoCheck(MainActivity.this);
    }

    @JavascriptInterface
    public void setAutoUpdate(boolean on) {
      Diag.setAutoCheck(MainActivity.this, on);
      Diag.info("Update", "启动时自动检查更新=" + (on ? "开" : "关"));
    }

    /* 装完新版是否自动清旧安装包。默认开 */
    @JavascriptInterface
    public boolean getAutoCleanApk() {
      return Diag.autoCleanApk(MainActivity.this);
    }

    @JavascriptInterface
    public void setAutoCleanApk(boolean on) {
      Diag.setAutoCleanApk(MainActivity.this, on);
      Diag.info("Update", "清除旧版安装包=" + (on ? "开" : "关"));
    }

    /* 应用级通知级别被系统设成「默认」时，渠道里写的 HIGH 会被压回 DEFAULT，
       横幅和提示音都没了。这个值只有系统设置能改，页面那边摆个入口跳过去。 */
    @JavascriptInterface
    public void openNotifySettings() {
      runOnUiThread(new Runnable() {
        @Override
        public void run() {
          try {
            Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            i.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
            startActivity(i);
          } catch (Throwable e) {
            try {
              Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
              i.setData(Uri.parse("package:" + getPackageName()));
              startActivity(i);
            } catch (Throwable ignore) {
            }
          }
        }
      });
    }

    /* 引导完成标记独立保存在原生偏好里，页面重建或升级后不再显示引导页 */
    @JavascriptInterface
    public boolean isOnboarded() {
      try {
        return prefs().getBoolean(PREF_ONBOARDED, false);
      } catch (Throwable e) {
        return false;
      }
    }

    @JavascriptInterface
    public void setOnboarded(boolean done) {
      try {
        prefs().edit().putBoolean(PREF_ONBOARDED, done).apply();
      } catch (Throwable ignore) {
      }
    }

    /* 拉清单比版本号；结果统一走 window.__wowUpdate(type, data) 回页面 */
    @JavascriptInterface
    public void checkUpdate() {
      checkUpdate(false);
    }

    /* 网络环境类异常：断网、DNS 解析失败、连接被拒/重置、超时、TLS 握手失败。
       沿 cause 链找，HTTP 状态码等业务错误不算在内。 */
    private static boolean isNetError(Throwable t) {
      for (int i = 0; t != null && i < 8; i++) {
        if (t instanceof java.net.UnknownHostException
            || t instanceof java.net.ConnectException
            || t instanceof java.net.SocketTimeoutException
            || t instanceof java.net.SocketException
            || t instanceof java.net.NoRouteToHostException
            || t instanceof javax.net.ssl.SSLException
            || t instanceof java.util.concurrent.TimeoutException) {
          return true;
        }
        /* 部分机型/网络栈会把 DNS 失败或超时包装成普通 IOException，
           cause 链里没有 UnknownHostException / SocketTimeoutException，
           只有消息里带网络故障特征（#6 的 Unable to resolve host、#30 的 timeout）。
           按消息兜底，避免这类环境错误仍被当成应用异常上报开议题。 */
        String msg = t.getMessage();
        if (msg != null && isNetErrorMessage(msg)) return true;
        Throwable c = t.getCause();
        if (c == t) break;
        t = c;
      }
      return false;
    }

    private static boolean isNetErrorMessage(String s) {
      String m = s.toLowerCase(java.util.Locale.US);
      return m.contains("unable to resolve host")
          || m.contains("unknown host")
          || m.contains("no address associated")
          || m.contains("network is unreachable")
          || m.contains("connection reset")
          || m.contains("connection refused")
          || m.contains("connection abort")
          || m.contains("failed to connect")
          || m.contains("timed out")
          || m.contains("timeout");
    }

    /* 页面把来源（启动自动 / 手动点击）传进来，回传时原样带回。
       前端据此决定是否提示「已是最新」——来源跟着请求走，不会因页面里的
       可变标志被别的事件提前清掉而误判。无参版本留给旧页面调用。 */
    @JavascriptInterface
    public void checkUpdate(final boolean auto) {
      /* 快速双击会起两个网络线程、两次 emit("check")；拿不到标志就直接丢掉。
         拿到的一方在 finally 里释放，失败路径也不会把标志永久卡住。 */
      if (!updateChecking.compareAndSet(false, true)) {
        Diag.warn("Update", "已有检查在进行，忽略重复调用", null);
        return;
      }
      new Thread(new Runnable() {
        @Override
        public void run() {
          try {
            Diag.info("Update", "开始检查更新");
            JSONObject m = fetchJson(UPDATE_MANIFEST);
            int remote = m.optInt("versionCode", 0);
            int local = localVersionCode();
            JSONObject d = new JSONObject();
            d.put("auto", auto);
            d.put("hasUpdate", remote > local);
            d.put("versionName", m.optString("versionName", ""));
            d.put("versionCode", remote);
            d.put("size", m.optLong("size", 0));
            d.put("sha256", m.optString("sha256", ""));
            d.put("url", m.optString("url", ""));
            /* GitHub Release 的 APK 地址，两个镜像源都下不动时的第三备 */
            d.put("ghUrl", m.optString("ghUrl", ""));
            d.put("notes", m.optString("notes", ""));
            /* 更新日志正文（Release body 原文 Markdown）。前端优先渲染这个字段，
               漏传就会退回 notes 那句一行摘要，弹窗看起来和发行说明对不上 */
            d.put("changelog", m.optString("changelog", ""));
            d.put("currentName", localVersionName());
            d.put("currentCode", local);
            Diag.info("Update", "远端 " + m.optString("versionName", "?") + " (" + remote
                + ")，本地 " + localVersionName() + " (" + local
                + ")，hasUpdate=" + (remote > local));
            /* 手动检查，或自动检查发现新版时用系统 Toast 提示；
               自动检查且已是最新保持静默 */
            if (!auto || remote > local) {
              final String tip = remote > local
                  ? L10n.t(MainActivity.this, "toast_update_found", "v", m.optString("versionName", ""))
                  : L10n.t(MainActivity.this, "toast_update_latest");
              runOnUiThread(new Runnable() {
                @Override
                public void run() {
                  try { Toast.makeText(MainActivity.this, tip, Toast.LENGTH_LONG).show(); }
                  catch (Throwable ignore) {}
                }
              });
            }
            emit("check", d);
            /* 有新版就顺手测一下三条下载线路，挑最快的排到前面。
               测速在后台并发跑，结果 emit("speed") 回页面；这条检查线程
               等它跑完才释放 updateChecking，期间重复点击会被挡掉。 */
            if (remote > local) {
              probeSources(m.optString("url", ""), m.optString("ghUrl", ""), remote);
            }
          } catch (Exception e) {
            /* 断网 / DNS 失败 / 连接被重置是环境问题，不是应用 bug：记 WARN
               留在本机日志，但不自动上报开议题（否则离线时会刷出一串假异常）。 */
            if (isNetError(e)) {
              Diag.warn("Update", "检查更新失败（网络）: " + e.getMessage(), null);
            } else {
              Diag.error("Update", "检查更新失败: " + e.getMessage(), e);
            }
            JSONObject ed = errOf("check", e);
            try { ed.put("auto", auto); } catch (Exception ignore) {}
            emit("error", ed);
          } finally {
            updateChecking.set(false);
          }
        }
      }).start();
    }

    /* 下载 → 校验 sha256 + 包内版本号 → 交给系统安装器。
       文件名带版本号、下载前清空目录：绝不让上一次留下的旧包被安装器捡走。
       （曾出现「提示 1.8 装完却是 1.5」，多半就是固定文件名 + 安装器复用旧文件） */
    @JavascriptInterface
    public void downloadUpdate(final String url, final String sha256, final long size,
                               final int expectCode, final String ghUrl) {
      new Thread(new Runnable() {
        @Override
        public void run() {
          File out = null;
          try {
            /* 桥参数来自 JS：先校验来源域名与 sha256 格式，再动下载目录 */
            if (url != null && !url.trim().isEmpty() && !allowedHost(resolveUrl(url))) {
              throw new IOException(L10n.t(MainActivity.this, "err_bad_download_host"));
            }
            if (ghUrl != null && !ghUrl.trim().isEmpty() && !allowedHost(resolveUrl(ghUrl))) {
              throw new IOException(L10n.t(MainActivity.this, "err_bad_gh_host"));
            }
            if (sha256 == null || !sha256.matches("(?i)[0-9a-f]{64}")) {
              throw new IOException(L10n.t(MainActivity.this, "err_no_sha"));
            }
            File dir = new File(getCacheDir(), "update");
            if (!dir.exists() && !dir.mkdirs()) {
              throw new IOException(L10n.t(MainActivity.this, "err_export_mkdir"));
            }
            File target = new File(dir, "wow-upscale-v" + expectCode + ".apk");
            downloadingApk = target;
            /* 上次下好的包还在（安装器被取消、或者中途退出），校验通过就直接装，
               不要再清目录重下十几 MB */
            if (reusableApk(target, sha256, expectCode)) {
              Diag.info("Update", "复用已下载的 v" + expectCode + " 安装包");
              out = target;
              JSONObject d = new JSONObject();
              d.put("bytes", target.length());
              d.put("sha256", sha256Of(target));
              d.put("versionCode", expectCode);
              d.put("versionName", "");
              emit("downloaded", d);
              final File keep = target;
              runOnUiThread(new Runnable() {
                @Override
                public void run() {
                  installApk(keep);
                }
              });
              return;
            }
            Diag.info("Update", "开始下载 v" + expectCode + "，预期 " + size + "B");
            clearDir(dir);
            out = target;
            /* 三条下载地址依次试：先按测速排序，没测速结果就退回
               镜像 → GitHub Release → 代理加速。每条失败都清掉半截包再试下一条，
               全失败才把最后一个异常抛出去。测速只影响先后顺序，不删线路。 */
            ArrayList<String> sources = rankedSources(expectCode, url, ghUrl);
            long got = -1;
            Exception last = null;
            for (String u : sources) {
              try {
                got = download(resolveUrl(u), out, size);
                Diag.info("Update", "下载成功，来源: " + u);
                break;
              } catch (Exception e) {
                last = e;
                Diag.warn("Update", "下载源失败，换下一个: " + u + " -> " + e.getMessage(), null);
                if (out.exists() && !out.delete()) Diag.warn("Update", "半截包删除失败", null);
              }
            }
            if (got < 0) throw (last != null) ? last
                : new IOException(L10n.t(MainActivity.this, "err_no_sources"));
            String actual = sha256Of(out);
            if (sha256 != null && sha256.length() >= 32
                && !sha256.equalsIgnoreCase(actual)) {
              out.delete();
              throw new IOException(L10n.t(MainActivity.this, "err_sha_mismatch"));
            }
            /* 落盘的是哪个版本，就绝不让别的版本进安装器 */
            PackageInfo ap = getPackageManager().getPackageArchiveInfo(out.getAbsolutePath(), 0);
            if (ap == null) {
              out.delete();
              throw new IOException(L10n.t(MainActivity.this, "err_apk_parse"));
            }
            int apCode = Build.VERSION.SDK_INT >= 28
                ? (int) ap.getLongVersionCode() : ap.versionCode;
            if (!getPackageName().equals(ap.packageName) || (expectCode > 0 && apCode != expectCode)) {
              out.delete();
              throw new IOException(L10n.t(MainActivity.this, "err_apk_version",
                  "v", ap.versionName, "code", apCode, "expect", expectCode));
            }
            /* 最后一道：必须带官方签名证书，防止同 sha256 清单配套投放重签名包 */
            if (!apkCertMatches(out)) {
              out.delete();
              throw new IOException(L10n.t(MainActivity.this, "err_apk_cert"));
            }
            /* 校验通过的安装包在保存目录留一份，方便用户自己找到；
               这一步失败只记日志，安装照常走缓存里那份。 */
            copyApkToSaveDir(out, "wow-upscale-v" + expectCode + ".apk");
            JSONObject d = new JSONObject();
            d.put("bytes", got);
            d.put("sha256", actual);
            d.put("versionCode", apCode);
            d.put("versionName", ap.versionName == null ? "" : ap.versionName);
            Diag.info("Update", "下载完成 " + got + "B，sha256=" + actual
                + "，包内版本 " + ap.versionName + " (" + apCode + ")");
            emit("downloaded", d);
            final File apk = out;
            runOnUiThread(new Runnable() {
              @Override
              public void run() {
                installApk(apk);
              }
            });
          } catch (Exception e) {
            if (out != null && out.exists()) out.delete();
            if (e instanceof java.io.FileNotFoundException) {
              /* 系统安装器拒签后重试，包可能已被清理：这是可恢复的用户态问题，
                 给明确提示，不记 ERROR 也不刷自动上报议题（#29） */
              Diag.warn("Update", "安装包已不存在，请重新下载: " + e.getMessage(), null);
              emit("error", errOf("download",
                  new IOException(L10n.t(MainActivity.this, "err_apk_cleaned"))));
            } else {
              Diag.error("Update", "下载或安装失败: " + e.getMessage(), e);
              emit("error", errOf("download", e));
            }
          } finally {
            downloadingApk = null;
          }
        }
      }).start();
    }
  }

  /* 检查更新：网络 / 校验 / 安装 */

  /* 并发测速三条下载线路（镜像 / GitHub / GitHub 代理）：各取开头一小段，按吞吐排顺序。
     结果缓存给 downloadUpdate 用（只在同一版本号内有效），同时 emit("speed")
     把每条线路的情况回给页面。测速失败不挡下载：没有结果就退回清单原顺序。 */
  private void probeSources(String url, String ghUrl, int expectCode) {
    final String mirror = url;
    final String gh = (ghUrl == null || ghUrl.trim().isEmpty()) ? null : ghUrl.trim();

    final ArrayList<String> urls = new ArrayList<String>();
    final ArrayList<String> keys = new ArrayList<String>();
    if (mirror != null && !mirror.trim().isEmpty()) { urls.add(mirror); keys.add("mirror"); }
    if (gh != null) { urls.add(gh); keys.add("github"); }
    /* GitHub 代理加速：同一份 Release 资产换个入口，几个前缀同名同线。 */
    if (gh != null) {
      for (String p : GH_PROXIES) {
        String px = p + gh;
        if (!urls.contains(px)) { urls.add(px); keys.add("ghproxy"); }
      }
    }
    final int n = urls.size();
    if (n == 0) return;

    JSONObject testing = new JSONObject();
    try {
      testing.put("state", "testing");
      testing.put("versionCode", expectCode);
    } catch (Exception ignore) {}
    emit("speed", testing);

    final long[] bytes = new long[n];
    final long[] spent = new long[n];
    final boolean[] ok = new boolean[n];
    final CountDownLatch latch = new CountDownLatch(n);
    for (int i = 0; i < n; i++) {
      final int idx = i;
      final String target = urls.get(i);
      new Thread(new Runnable() {
        @Override
        public void run() {
          try {
            long[] r = probeOne(target);
            bytes[idx] = r[0];
            spent[idx] = r[1];
            ok[idx] = r[0] > 0 && r[1] > 0;
          } catch (Exception e) {
            ok[idx] = false;
            Diag.warn("Update", "测速失败 " + keys.get(idx) + ": " + e.getMessage(), null);
          } finally {
            latch.countDown();
          }
        }
      }).start();
    }
    try {
      latch.await(PROBE_TIMEOUT_MS + 2000, TimeUnit.MILLISECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }

    final long[] bps = new long[n];
    for (int i = 0; i < n; i++) {
      bps[i] = ok[i] ? Math.round(bytes[i] * 1000.0 / spent[i]) : 0;
    }
    Integer[] order = new Integer[n];
    for (int i = 0; i < n; i++) order[i] = i;
    Arrays.sort(order, new Comparator<Integer>() {
      @Override
      public int compare(Integer a, Integer b) {
        if (ok[a] != ok[b]) return ok[a] ? -1 : 1;
        if (bps[a] > bps[b]) return -1;
        if (bps[a] < bps[b]) return 1;
        return a - b;
      }
    });

    ArrayList<String> ranked = new ArrayList<String>();
    JSONArray lines = new JSONArray();
    for (int i = 0; i < n; i++) {
      int idx = order[i];
      ranked.add(urls.get(idx));
      JSONObject one = new JSONObject();
      try {
        one.put("key", keys.get(idx));
        one.put("ok", ok[idx]);
        one.put("bps", bps[idx]);
      } catch (Exception ignore) {
      }
      lines.put(one);
    }
    rankedSources = ranked.toArray(new String[n]);
    rankedCode = expectCode;

    JSONObject done = new JSONObject();
    try {
      done.put("state", "done");
      done.put("versionCode", expectCode);
      done.put("best", ok[order[0]] ? keys.get(order[0]) : "");
      done.put("lines", lines);
    } catch (Exception ignore) {
    }
    emit("speed", done);
    Diag.info("Update", "测速完成，最快线路: " + done.optString("best", "无"));
  }

  /* 取一个 URL 开头的一小段计时，返回 {拿到的字节数, 耗时毫秒}。
     服务器不认 Range 时会回 200 整包，这里读够一段就断开，不把整包拉下来。 */
  private long[] probeOne(String raw) throws IOException {
    return probeChecked(resolveUrl(raw), 0);
  }

  /* 测速同样受域名白名单约束，且逐跳校验重定向：
     线路地址来自清单，未校验时会向任意域名发请求并放任自动跳转。 */
  private long[] probeChecked(URL u, int hops) throws IOException {
    if (hops > 5) throw new IOException(L10n.t("err_redirect_limit"));
    if (!allowedHost(u)) throw new IOException(L10n.t("err_host_not_allowed", "url", u));
    HttpURLConnection c = (HttpURLConnection) u.openConnection();
    c.setConnectTimeout(PROBE_TIMEOUT_MS);
    c.setReadTimeout(PROBE_TIMEOUT_MS);
    c.setInstanceFollowRedirects(false);
    c.setRequestProperty("Range", "bytes=0-" + (PROBE_BYTES - 1));
    c.setRequestProperty("Accept-Encoding", "identity");
    c.setRequestProperty("Cache-Control", "no-cache");
    InputStream in = null;
    long t0 = System.currentTimeMillis();
    try {
      int code = c.getResponseCode();
      if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
        String loc = c.getHeaderField("Location");
        c.disconnect();
        if (loc == null) throw new IOException("重定向缺少 Location");
        return probeChecked(new URL(u, loc), hops + 1);
      }
      if (code != 200 && code != 206) {
        throw new IOException(L10n.t("err_http_status", "code", code));
      }
      in = new BufferedInputStream(c.getInputStream(), 32 * 1024);
      byte[] buf = new byte[32 * 1024];
      long got = 0;
      int r;
      while (got < PROBE_BYTES && (r = in.read(buf)) > 0) got += r;
      return new long[] { got, Math.max(1, System.currentTimeMillis() - t0) };
    } finally {
      if (in != null) try { in.close(); } catch (IOException ignore) {}
      c.disconnect();
    }
  }

  /* 下载线路顺序：优先用本次版本测速排好的结果；版本对不上或没测过，
     就退回清单原顺序（镜像 → GitHub Release → 代理加速）。 */
  private ArrayList<String> rankedSources(int expectCode, String url, String ghUrl) {
    ArrayList<String> fallback = new ArrayList<String>();
    if (url != null && !url.trim().isEmpty()) fallback.add(url);
    if (ghUrl != null && !ghUrl.trim().isEmpty() && !fallback.contains(ghUrl.trim())) {
      fallback.add(ghUrl.trim());
      for (String p : GH_PROXIES) {
        String px = p + ghUrl.trim();
        if (!fallback.contains(px)) fallback.add(px);
      }
    }
    if (rankedCode == expectCode && rankedSources != null && rankedSources.length > 0) {
      return new ArrayList<String>(Arrays.asList(rankedSources));
    }
    return fallback;
  }

  private void emit(String type, JSONObject data) {
    JSONObject o = new JSONObject();
    try {
      o.put("type", type);
      o.put("data", data);
    } catch (Exception ignore) {
    }
    /* JSON 本身就是合法的 JS 字面量，直接内联，不用再拼引号；
       但 U+2028/U+2029 在旧版 WebView 的 JS 解析里仍是行终止符，
       更新说明若含这两个字符会让整条 evaluateJavascript 语法错误 */
    String json = o.toString()
        .replace(String.valueOf((char) 0x2028), "\\u2028")
        .replace(String.valueOf((char) 0x2029), "\\u2029");
    final String js = "window.__wowUpdate&&window.__wowUpdate(" + json + ");";
    runOnUiThread(new Runnable() {
      @Override
      public void run() {
        if (web != null) web.evaluateJavascript(js, null);
      }
    });
  }

  /* 无签名兼容路径仅限两条官方托管源：第三方代理源无法证明内容未被中转篡改，
     在 .sig 尚未部署期间不参与「未验签」清单竞争；验签通过后代理源仍可正常采纳。 */
  private static boolean isOfficialManifestUrl(String url) {
    try {
      URL u = new URL(url);
      if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
      String h = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.US);
      return h.equals("wow-blog.app.workbuddy.host") || h.equals("raw.githubusercontent.com");
    } catch (Throwable ignore) {
      return false;
    }
  }

  /* 无签名兼容清单的最低可信约束：版本不得异常跳升，下载地址与 sha256 仍须合规。
     已验签清单始终绝对优先，这条路径只用于线上尚未挂 .sig 时的向后兼容。 */
  private boolean compatManifestOk(ManifestEntry e, int localCode) {
    JSONObject m = e == null ? null : e.json;
    if (m == null) return false;
    int code = m.optInt("versionCode", 0);
    String sha = m.optString("sha256", "");
    String url = m.optString("url", "");
    String ghUrl = m.optString("ghUrl", "");
    if (code <= localCode || code > localCode + 5) return false;
    if (!sha.matches("(?i)[0-9a-f]{64}")) return false;
    try {
      if (url.trim().isEmpty() || !allowedHost(new URL(url))) return false;
      if (!ghUrl.trim().isEmpty() && !allowedHost(new URL(ghUrl))) return false;
    } catch (Throwable ignore) {
      return false;
    }
    return true;
  }

  private static JSONObject errOf(String where, Exception e) {
    JSONObject o = new JSONObject();
    try {
      o.put("where", where);
      String m = e.getMessage();
      o.put("message", m == null || m.isEmpty() ? e.getClass().getSimpleName() : m);
    } catch (Exception ignore) {
    }
    return o;
  }

  private JSONObject fetchJson(String url) throws Exception {
    /* 四条清单源并发问，取 versionCode 最高的那份：镜像快就继续用镜像，
       镜像落后（例如平台侧还没刷新）也能立刻吃到 GitHub 上的新版，
       不再被任何一条单一线路卡住。每条各自 8 秒超时，整体最多等 9 秒。 */
    final ArrayList<String> sources = new ArrayList<String>();
    sources.add(url);
    sources.add(UPDATE_MANIFEST_GH);
    for (String p : UPDATE_MANIFEST_GH_PROXIES) sources.add(p);

    final long deadline = System.currentTimeMillis() + MANIFEST_TIMEOUT_MS + 1000;
    /* 签名探测按轮次汇总：sigStat[0] = 未附带签名(404/410)，sigStat[1] = 其他读取失败 */
    final int[] sigStat = new int[2];
    ExecutorService pool = Executors.newFixedThreadPool(sources.size());
    /* 按「谁先完成」收集，不按提交顺序：按提交顺序逐个 get 的话，
       第一条镜像卡到超时就会把后面早已秒回的 GitHub 结果一起丢掉。 */
    CompletionService<ManifestEntry> completed = new ExecutorCompletionService<ManifestEntry>(pool);
    int submitted = 0;
    for (final String u : sources) {
      if (u == null || u.trim().isEmpty()) continue;
      completed.submit(new Callable<ManifestEntry>() {
        @Override
        public ManifestEntry call() throws Exception {
          return fetchJsonOnce(u, sigStat);
        }
      });
      submitted++;
    }
    pool.shutdown();

    ManifestEntry bestVerified = null;
    ManifestEntry bestCompat = null;
    int bestVerifiedCode = -1;
    int bestCompatCode = -1;
    int compatDrop = 0;
    int localCode = localVersionCode();
    Exception last = null;
    int srcFail = 0;
    Exception firstFail = null;
    for (int i = 0; i < submitted; i++) {
      long wait = deadline - System.currentTimeMillis();
      if (wait <= 0) break;
      try {
        Future<ManifestEntry> f = completed.poll(wait, TimeUnit.MILLISECONDS);
        if (f == null) break;
        ManifestEntry e = f.get();
        JSONObject m = e.json;
        int code = m.optInt("versionCode", 0);
        String sha = m.optString("sha256", "");
        String apkUrl = m.optString("url", "");
        /* 字段不全的清单不能采纳，更不能写进缓存：
           某条代理返回残缺 JSON 时，不该顶掉正常源或让离线版弹出假更新 */
        if (code <= 0 || sha.length() < 32 || apkUrl.trim().isEmpty()) {
          Diag.warn("Update", "清单字段不全，忽略 versionCode=" + code, null);
          continue;
        }
        if (e.verified) {
          /* 验签通过的清单独立竞争，永远压过任何无签名兼容清单 */
          if (code > bestVerifiedCode) {
            bestVerified = e;
            bestVerifiedCode = code;
          }
        } else if (e.official && compatManifestOk(e, localCode)) {
          if (code > bestCompatCode) {
            bestCompat = e;
            bestCompatCode = code;
          }
        } else {
          compatDrop++;
        }
      } catch (Exception e) {
        last = (e.getCause() instanceof Exception) ? (Exception) e.getCause() : e;
        /* 四条线路并发，断网/DNS 抖动时可能同时挂好几条；按轮次汇总一条即可，
           别把同一轮网络故障刷成一串 WARN 把诊断日志顶满 */
        srcFail++;
        if (firstFail == null) firstFail = last;
      }
    }
    pool.shutdownNow();
    if (sigStat[0] > 0) {
      Diag.info("Update", "清单未附带签名 " + sigStat[0] + " 条，按兼容模式继续");
    }
    if (sigStat[1] > 0) {
      Diag.warn("Update", "清单签名读取失败 " + sigStat[1] + " 条，按兼容模式继续", null);
    }
    if (srcFail > 0) {
      Diag.warn("Update", "清单源失败 " + srcFail + "/" + submitted + " 条: "
          + shortReason(firstFail), null);
    }
    if (compatDrop > 0) {
      Diag.warn("Update", "忽略 " + compatDrop + " 条不符合兼容条件的无签名清单", null);
    }

    /* 已验签清单绝对优先；只有一条已验签都没有，才退回官方无签名兼容清单。
       兼容清单不进离线缓存，且须通过官方源、版本跨度与下载域名约束。 */
    ManifestEntry best = bestVerified;
    if (best == null && bestCompat != null) {
      best = bestCompat;
      Diag.info("Update", "采用官方无签名兼容清单 v" + bestCompatCode + "（不写离线缓存）");
    }
    if (best != null) {
      Diag.info("Update", "清单取最高版本 " + best.json.optInt("versionCode", 0)
          + (best.verified ? "（已验签）" : "（兼容模式）"));
      /* 只有 .sig 验签通过的清单才配进离线缓存：原始响应文本与签名一起落盘，
         兼容模式的无签名清单不写缓存，避免缓存被当作可信离线源 */
      if (best.verified && best.sig != null) {
        try {
          prefs().edit().putString(K_LAST_MANIFEST, best.raw)
              .putString(K_LAST_MANIFEST_SIG, best.sig).apply();
        } catch (Exception ignore) {
        }
      }
      return best.json;
    }
    /* 四条线路全断：只读回「已验签」缓存，读回时对原始文本再次验签，
       验签不过或字段不全一律丢弃，绝不让未验签缓存触发离线更新 */
    try {
      String cached = prefs().getString(K_LAST_MANIFEST, "");
      String sig = prefs().getString(K_LAST_MANIFEST_SIG, "");
      if (cached != null && cached.length() > 0
          && verifyManifestSig(cached.getBytes("UTF-8"), sig)) {
        JSONObject m = new JSONObject(cached);
        if (m.optInt("versionCode", 0) > 0
            && m.optString("sha256", "").length() >= 32
            && !m.optString("url", "").trim().isEmpty()) {
          Diag.warn("Update", "清单线路全断，使用已验签本地缓存", null);
          return m;
        }
      }
      if (cached != null && cached.length() > 0) {
        Diag.warn("Update", "本地清单缓存验签失败，已忽略", null);
        prefs().edit().remove(K_LAST_MANIFEST).remove(K_LAST_MANIFEST_SIG).apply();
      }
    } catch (Exception ignore) {
    }
    throw (last != null) ? last : new IOException(L10n.t("err_no_manifest_sources"));
  }

  /* 单条清单源的结果：raw 是签名时的原始响应字节文本，必须与 sig 配对缓存，
     不能拿 JSONObject.toString() 重新序列化后再验签（键序/空白会变）。 */
  private static final class ManifestEntry {
    JSONObject json;
    String raw;
    String sig;
    String url;
    boolean verified;
    boolean official;
  }

  /* 带状态码的 HTTP 异常：区分「源尚未附带 .sig（404/410）」的兼容路径
     与真正的网络/服务端故障，避免预期内的兼容分支每轮检查都记 WARN。 */
  private static final class HttpStatusException extends IOException {
    final int code;

    HttpStatusException(int code, String msg) {
      super(msg);
      this.code = code;
    }
  }

  private static String shortReason(Exception e) {
    if (e == null) return "unknown";
    String m = e.getMessage();
    if (m == null || m.trim().isEmpty()) return e.getClass().getSimpleName();
    m = m.replace('\r', ' ').replace('\n', ' ').trim();
    return m.length() > 120 ? m.substring(0, 120) : m;
  }

  private static boolean verifyManifestSig(byte[] body, String sigBase64) {
    if (sigBase64 == null || sigBase64.length() < 32 || sigBase64.length() > 4096) return false;
    try {
      PublicKey pub = KeyFactory.getInstance("RSA").generatePublic(
          new X509EncodedKeySpec(Base64.decode(MANIFEST_PUBKEY, Base64.DEFAULT)));
      Signature s = Signature.getInstance("SHA256withRSA");
      s.initVerify(pub);
      s.update(body);
      return s.verify(Base64.decode(sigBase64, Base64.DEFAULT));
    } catch (Throwable e) {
      return false;
    }
  }

  private ManifestEntry fetchJsonOnce(String url, int[] sigStat) throws Exception {
    String v = "v=" + System.currentTimeMillis();
    byte[] body = fetchBytesChecked(new URL(
        url + (url.indexOf('?') >= 0 ? "&" : "?") + v), 0, MANIFEST_TIMEOUT_MS);
    /* 同目录附带 .sig 时强制验签，签名不对的来源直接丢弃、不写缓存；
       尚未挂签名的线上清单保持兼容，由 APK 证书固定兜底。 */
    int q = url.indexOf('?');
    String sigUrl = (q >= 0 ? url.substring(0, q) : url) + ".sig"
        + (q >= 0 ? url.substring(q) + "&" + v : "?" + v);
    byte[] sigBytes = null;
    try {
      sigBytes = fetchBytesChecked(new URL(sigUrl), 0, 3000);
    } catch (Exception e) {
      /* 线上清单尚未挂 .sig 时 404/410 是预期兼容路径，计 INFO；
         签名文件确实存在却读不到（403/5xx/网络异常）才计 WARN。
         按轮次汇总，避免四条线路各刷一条。验签失败仍会拒收该源，
         安装阶段另有证书固定兜底。 */
      if (e instanceof HttpStatusException
          && (((HttpStatusException) e).code == 404 || ((HttpStatusException) e).code == 410)) {
        if (sigStat != null) sigStat[0]++;
      } else {
        if (sigStat != null) sigStat[1]++;
      }
    }
    String sig = sigBytes == null ? null : new String(sigBytes, "UTF-8").trim();
    boolean verified = sig != null && verifyManifestSig(body, sig);
    if (sig != null && !verified) {
      throw new IOException(L10n.t("err_manifest_sig"));
    }
    String raw = new String(body, "UTF-8");
    ManifestEntry e = new ManifestEntry();
    e.json = new JSONObject(raw);
    e.raw = raw;
    e.sig = verified ? sig : null;
    e.url = url;
    e.verified = verified;
    e.official = isOfficialManifestUrl(url);
    return e;
  }

  /* 清单源同样只允许白名单 https 域名，逐跳校验重定向，
     避免代理源被劫持后把清单请求引到站外 */
  private JSONObject fetchJsonChecked(URL u, int hops) throws Exception {
    return new JSONObject(new String(
        fetchBytesChecked(u, hops, MANIFEST_TIMEOUT_MS), "UTF-8"));
  }

  private byte[] fetchBytesChecked(URL u, int hops, int timeoutMs) throws Exception {
    if (hops > 5) throw new IOException(L10n.t("err_redirect_limit"));
    if (!allowedHost(u)) throw new IOException(L10n.t("err_host_not_allowed", "url", u));
    HttpURLConnection c = (HttpURLConnection) u.openConnection();
    c.setConnectTimeout(timeoutMs);
    c.setReadTimeout(timeoutMs);
    c.setInstanceFollowRedirects(false);
    c.setRequestProperty("Accept", "application/json, application/octet-stream, text/plain");
    c.setRequestProperty("Cache-Control", "no-cache");
    InputStream in = null;
    try {
      int code = c.getResponseCode();
      if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
        String loc = c.getHeaderField("Location");
        c.disconnect();
        if (loc == null) throw new IOException("重定向缺少 Location");
        return fetchBytesChecked(new URL(u, loc), hops + 1, timeoutMs);
      }
      if (code != 200) throw new HttpStatusException(code, L10n.t("err_http_status", "code", code));
      in = c.getInputStream();
      ByteArrayOutputStream bo = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      long got = 0;
      long limit = 2 * 1024 * 1024;
      while ((n = in.read(buf)) > 0) {
        got += n;
        if (got > limit) throw new IOException(L10n.t("err_manifest_too_big"));
        bo.write(buf, 0, n);
      }
      return bo.toByteArray();
    } finally {
      if (in != null) try { in.close(); } catch (IOException ignore) {}
      c.disconnect();
    }
  }

  /* 相对路径按站点根解析，清单里写 /dl/xxx.apk 即可 */
  private static URL resolveUrl(String rel) throws IOException {
    if (rel == null || rel.trim().isEmpty()) throw new IOException(L10n.t("err_manifest_no_url"));
    try {
      return new URL(rel.trim());
    } catch (Exception ignore) {
      try {
        return new URL(new URL(MIRROR_BASE), rel.trim());
      } catch (Exception e) {
        throw new IOException(L10n.t("err_download_url_invalid"));
      }
    }
  }

  private static boolean allowedHost(URL u) {
    if (u == null || !"https".equalsIgnoreCase(u.getProtocol())) return false;
    String h = u.getHost();
    if (h == null) return false;
    h = h.toLowerCase(Locale.US);
    for (String ok : UPDATE_HOSTS) {
      if (h.equals(ok) || h.endsWith("." + ok)) return true;
    }
    return false;
  }

  private long download(URL u, File out, long expect) throws IOException {
    return downloadChecked(u, out, expect, 0);
  }

  private long downloadChecked(URL u, File out, long expect, int hops) throws IOException {
    if (hops > 5) throw new IOException(L10n.t("err_redirect_limit"));
    if (!allowedHost(u)) throw new IOException(L10n.t("err_host_not_allowed", "url", u));
    HttpURLConnection c = (HttpURLConnection) u.openConnection();
    c.setConnectTimeout(NET_TIMEOUT_MS);
    c.setReadTimeout(DOWNLOAD_TIMEOUT_MS);
    /* 手动逐跳校验重定向，不允许跳到白名单外或明文 http */
    c.setInstanceFollowRedirects(false);
    /* 别让服务器回 gzip：APK 已经压缩过，压了反而要再解一遍，进度也对不上 */
    c.setRequestProperty("Accept-Encoding", "identity");
    InputStream in = null;
    FileOutputStream fo = null;
    try {
      int code = c.getResponseCode();
      if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
        String loc = c.getHeaderField("Location");
        c.disconnect();
        if (loc == null) throw new IOException("重定向缺少 Location");
        return downloadChecked(new URL(u, loc), out, expect, hops + 1);
      }
      if (code != 200) throw new IOException(L10n.t("err_http_status", "code", code));
      /* 不拿清单里的 expect 冒充 total：分块/动态响应给不出 Content-Length 时，
         前端应显示「已下载 X MB」的不确定进度，而不是一直停在 0% */
      long total = c.getContentLengthLong();

      /* 先写 .part 临时文件，完整落盘后才原子改成目标名。
         中途失败/进程被杀只会留下 .part，不会被安装器当成完整包捡走，
         启动清理也能统一按后缀清掉。 */
      File part = new File(out.getParentFile(), out.getName() + ".part");
      in = new BufferedInputStream(c.getInputStream(), 64 * 1024);
      fo = new FileOutputStream(part);
      byte[] buf = new byte[64 * 1024];
      long got = 0;
      long last = 0;
      int n;
      while ((n = in.read(buf)) > 0) {
        got += n;
        if (total > 0 && got > total) {
          throw new IOException(L10n.t("err_download_overflow", "got", got, "total", total));
        }
        fo.write(buf, 0, n);
        long now = System.currentTimeMillis();
        if (now - last > 250) {
          last = now;
          JSONObject d = new JSONObject();
          try {
            d.put("got", got);
            d.put("total", total);
          } catch (Exception ignore) {
          }
          emit("progress", d);
        }
      }
      if (total > 0 && got != total) {
        throw new IOException(L10n.t("err_download_incomplete", "got", got, "total", total));
      }
      fo.flush();
      /* 立刻落盘：安装器读的是磁盘上的文件，别让缓冲还没写完就交给系统 */
      try { fo.getFD().sync(); } catch (IOException ignore) {}
      fo.close(); fo = null;
      in.close(); in = null;
      c.disconnect();
      if (!part.renameTo(out)) {
        throw new IOException(L10n.t(MainActivity.this, "err_download_rename"));
      }
      return got;
    } finally {
      if (fo != null) try { fo.close(); } catch (IOException ignore) {}
      if (in != null) try { in.close(); } catch (IOException ignore) {}
      c.disconnect();
      /* 任何异常路径都不留半截 .part 占空间 */
      try { new File(out.getParentFile(), out.getName() + ".part").delete(); } catch (Throwable ignore) {}
    }
  }

  /* 清空我们自己的下载目录（只动 cache/update）：真实路径必须始终落在根目录内，
     符号链接只删链接本身、不跟随递归，避免目录里被塞软链后删到外部文件 */
  private static void clearDir(File dir) {
    File root;
    try { root = dir.getCanonicalFile(); } catch (IOException e) { return; }
    clearDirInner(root, root);
  }

  private static void clearDirInner(File root, File cur) {
    File[] fs = cur.listFiles();
    if (fs == null) return;
    for (File f : fs) {
      try {
        if (Files.isSymbolicLink(f.toPath())) { f.delete(); continue; }
        File c = f.getCanonicalFile();
        if (!c.getPath().startsWith(root.getPath() + File.separator)) continue;
        if (c.isDirectory()) clearDirInner(root, c);
        f.delete();
      } catch (IOException e) {
        /* 解析不了的文件直接跳过，不冒险删 */
      }
    }
  }

  private static byte[] hexToBytes(String hex) {
    byte[] out = new byte[hex.length() / 2];
    for (int i = 0; i < out.length; i++) {
      out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  /* 校验待安装 APK 的签名证书 DER 的 SHA-256 是否等于内置官方指纹。
     API 28+ 用 SigningInfo 读取证书历史（兼容后续密钥轮换），26/27 用 signatures。 */
  private boolean apkCertMatches(File apk) {
    try {
      int flags = Build.VERSION.SDK_INT >= 28
          ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
      PackageInfo p = getPackageManager().getPackageArchiveInfo(apk.getAbsolutePath(), flags);
      if (p == null) return false;
      ArrayList<byte[]> certs = new ArrayList<byte[]>();
      if (Build.VERSION.SDK_INT >= 28) {
        android.content.pm.SigningInfo si = p.signingInfo;
        if (si == null || si.hasMultipleSigners()) return false;
        android.content.pm.Signature[] hist = si.getSigningCertificateHistory();
        if (hist != null) {
          for (android.content.pm.Signature s : hist) certs.add(s.toByteArray());
        }
      } else if (p.signatures != null) {
        for (android.content.pm.Signature s : p.signatures) certs.add(s.toByteArray());
      }
      byte[] pin = hexToBytes(OFFICIAL_CERT_SHA256);
      for (byte[] der : certs) {
        if (MessageDigest.isEqual(MessageDigest.getInstance("SHA-256").digest(der), pin)) {
          return true;
        }
      }
      return false;
    } catch (Throwable e) {
      Diag.warn("Update", "签名证书校验异常: " + e.getMessage(), null);
      return false;
    }
  }

  private static String sha256Of(File f) throws Exception {
    MessageDigest md = MessageDigest.getInstance("SHA-256");
    FileInputStream in = new FileInputStream(f);
    try {
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
    } finally {
      in.close();
    }
    StringBuilder sb = new StringBuilder(64);
    for (byte b : md.digest()) {
      int v = b & 0xFF;
      if (v < 16) sb.append('0');
      sb.append(Integer.toHexString(v));
    }
    return sb.toString();
  }

  private int localVersionCode() {
    try {
      PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
      return Build.VERSION.SDK_INT >= 28 ? (int) pi.getLongVersionCode() : pi.versionCode;
    } catch (Exception e) {
      return 0;
    }
  }

  /* 读包里的 versionCode；读不出来给 -1，调用方按「旧包」处理 */
  private int apkCodeOf(File f) {
    try {
      PackageInfo pi = getPackageManager().getPackageArchiveInfo(f.getAbsolutePath(), 0);
      if (pi == null) return -1;
      return Build.VERSION.SDK_INT >= 28 ? (int) pi.getLongVersionCode() : pi.versionCode;
    } catch (Throwable e) {
      return -1;
    }
  }

  /* 正在等授权、或刚交给系统安装器的包不能删，否则安装会 ENOENT（#29） */
  private boolean isProtectedApk(File f) {
    if (f == null) return true;
    String path = f.getAbsolutePath();
    if (pendingInstall != null && path.equals(pendingInstall.getAbsolutePath())) return true;
    if (downloadingApk != null && path.equals(downloadingApk.getAbsolutePath())) return true;
    String saved = prefs().getString(K_PENDING_APK, "");
    if (saved != null && path.equals(saved)) return true;
    if (activeInstallPath != null && path.equals(activeInstallPath)
        && System.currentTimeMillis() - activeInstallMs < 10 * 60 * 1000L) return true;
    return false;
  }

  /* 待装包恢复路径必须落在 cache/update 内、是 .apk 且不是符号链接：
     防止 SharedPreferences 中的路径被改写成任意文件后交给系统安装器 */
  private boolean isPendingApkPath(File f) {
    try {
      if (f == null || !f.getName().endsWith(".apk")) return false;
      if (!Files.isRegularFile(f.toPath(), LinkOption.NOFOLLOW_LINKS)) return false;
      File root = new File(getCacheDir(), "update").getCanonicalFile();
      return f.getCanonicalPath().startsWith(root.getPath() + File.separator);
    } catch (Exception e) {
      return false;
    }
  }

  /* 删掉 cache/update 里已经不用的安装包。
     启动自动清理（includeSame=false）只删严格旧版和无法解析的残包；
     用户主动清旧包（includeSame=true）时连当前版本的安装残留也清掉。
     版本号高于当前已装版本的包、以及正等着安装的包始终保留（#29）。 */
  private JSONObject pruneOldApks() {
    return pruneOldApks(false);
  }

  private JSONObject pruneOldApks(boolean includeSame) {
    JSONObject r = new JSONObject();
    int n = 0;
    long bytes = 0;
    try {
      int local = localVersionCode();
      File dir = new File(getCacheDir(), "update").getCanonicalFile();
      File[] fs = dir.listFiles();
      if (fs != null) {
        for (File f : fs) {
          if (Files.isSymbolicLink(f.toPath())) {
            /* 软链只删链接本身，绝不跟随到外部目录 */
            if (f.delete()) { n++; bytes += f.length(); }
            continue;
          }
          if (!f.isFile()) continue;
          if (!dir.equals(f.getCanonicalFile().getParentFile())) continue;
          if (isProtectedApk(f)) continue;
          String name = f.getName().toLowerCase(Locale.US);
          boolean isApk = name.endsWith(".apk");
          /* 下载中断留下的 .part / .tmp 一定不是可安装包，直接清掉 */
          boolean isResidue = name.endsWith(".part") || name.endsWith(".tmp");
          if (!isApk && !isResidue) continue;
          if (isApk) {
            int code = apkCodeOf(f);
            if (code > local) continue;
            if (code == local && !includeSame) continue;
          }
          long len = f.length();
          if (f.delete()) {
            n++;
            bytes += len;
          }
        }
      }
      r.put("count", n);
      r.put("bytes", bytes);
    } catch (Throwable e) {
      Diag.warn("Update", "清理旧安装包失败: " + e.getMessage(), null);
    }
    return r;
  }

  /* 上次下好的包还在、sha、版本号与官方签名证书都对得上，就直接装，别再清目录重下 */
  private boolean reusableApk(File f, String sha, int code) {
    if (f == null || !f.isFile() || f.length() <= 0) return false;
    if (code > 0 && apkCodeOf(f) != code) return false;
    if (!apkCertMatches(f)) return false;
    if (sha != null && sha.length() >= 32) {
      try {
        if (!sha.equalsIgnoreCase(sha256Of(f))) return false;
      } catch (Exception e) {
        return false;
      }
    }
    return true;
  }

  private String localVersionName() {
    try {
      String v = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
      return v == null ? "?" : v;
    } catch (Exception e) {
      return "?";
    }
  }

  /* Android 8 起装 APK 要先有「安装未知应用」授权；没有就先跳系统开关页 */
  private void installApk(File apk) {
    try {
      if (apk == null || !isPendingApkPath(apk) || apk.length() <= 0) {
        emit("error", errOf("install",
          new IOException(L10n.t(MainActivity.this, "err_apk_missing"))));
        return;
      }
      if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
        pendingInstall = apk;
        pendingInstallNotified = false;
        prefs().edit().putString(K_PENDING_APK, apk.getAbsolutePath()).apply();
        try {
          Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
              Uri.parse("package:" + getPackageName()));
          startActivity(i);
        } catch (Exception e) {
          /* 个别厂商 ROM 没有这个设置页：别留着待装包，
             否则每次回前台都会再跳一次并卡死安装流程 */
          pendingInstall = null;
          pendingInstallNotified = false;
          prefs().edit().remove(K_PENDING_APK).apply();
          emit("error", errOf("install", new IOException(
              L10n.t(MainActivity.this, "err_unknown_source"))));
        }
        return;
      }
      activeInstallPath = apk.getAbsolutePath();
      activeInstallMs = System.currentTimeMillis();
      Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
      Intent i = new Intent(Intent.ACTION_VIEW);
      i.setDataAndType(uri, "application/vnd.android.package-archive");
      i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
      startActivity(i);
    } catch (Exception e) {
      emit("error", errOf("install", e));
    }
  }

  /* 缓存统计与清理 */

  private long measureCache() {
    long n = dirSize(getCacheDir());
    File ext = getExternalCacheDir();
    if (ext != null) n += dirSize(ext);
    File aw = new File(getApplicationInfo().dataDir, "app_webview");
    if (aw.isDirectory()) {
      n += dirSize(new File(aw, "Default/HTTP Cache"));
      n += dirSize(new File(aw, "Default/Code Cache"));
      n += dirSize(new File(aw, "Default/Service Worker"));
      n += dirSize(new File(aw, "GPUCache"));
      n += dirSize(new File(aw, "ShaderCache"));
    }
    return n;
  }

  /* cache/update 里只保护当前待安装的那个包，其余旧版包、同版本残留、
     半截包和临时文件都随清缓存一起删掉，和 cacheSize() 的统计口径对齐 */
  private void pruneUpdateDir(File dir) {
    File[] fs = dir == null ? null : dir.listFiles();
    if (fs == null) return;
    for (File f : fs) {
      if (isProtectedApk(f)) continue;
      deleteTree(f);
    }
  }

  private void wipeCacheDirs() {
    /* cache/update 里可能躺着已经下好、还没交给安装器的包：只保护那一个，
       其余照删，避免清完缓存后仍剩十几 MB 让用户以为没清干净。
       cache/ncnn 是正在跑的那一轮的输入/中间/结果文件：子进程写的是已经被 unlink
       的 inode，收尾时 out.png 找不到，这一轮就被判成失败；已算完但还没交付/
       保存到 filesDir 的结果图也在这一层，清掉就再也存不了。只有确认结果已
       持久化到 filesDir 且没有在跑的任务时，才允许整层清掉。 */
    File rf = (bridge == null) ? null : bridge.ncnnReadyFile;
    boolean rfInCache = false;
    if (rf != null) {
      try {
        /* 结果可能在 cache/ncnn 任意子目录（GPU/CPU 各用 a0/a1），
           沿父目录链判断是否在受保护范围内，不能只看直接父目录 */
        File root = new File(getCacheDir(), "ncnn").getCanonicalFile();
        File p = rf.getCanonicalFile();
        while (p != null) {
          if (root.equals(p)) { rfInCache = true; break; }
          p = p.getParentFile();
        }
      } catch (Throwable ignore) {
      }
    }
    boolean ncnnLive = bridge != null && (bridge.ncnnRunning
        || bridge.ncnnResultJson != null || rfInCache);
    if (ncnnLive) {
      deleteChildrenExcept(getCacheDir(), "update", "ncnn");
    } else {
      deleteChildrenExcept(getCacheDir(), "update");
    }
    pruneUpdateDir(new File(getCacheDir(), "update"));
    File ext = getExternalCacheDir();
    if (ext != null) {
      deleteChildrenExcept(ext, "update");
      pruneUpdateDir(new File(ext, "update"));
    }
    File aw = new File(getApplicationInfo().dataDir, "app_webview");
    if (aw.isDirectory()) {
      /* 只动缓存类子目录：Local Storage、IndexedDB 里存着主题设置，不能碰 */
      deleteChildren(new File(aw, "Default/HTTP Cache"));
      deleteChildren(new File(aw, "Default/Code Cache"));
      deleteChildren(new File(aw, "Default/Service Worker"));
      deleteChildren(new File(aw, "GPUCache"));
      deleteChildren(new File(aw, "ShaderCache"));
    }
  }

  private static long dirSize(File f) {
    if (f == null) return 0;
    /* 不跟随符号链接：软链既不计入体积，也不会被自指软链带进递归死循环 */
    BasicFileAttributes a;
    try {
      a = Files.readAttributes(f.toPath(), BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
    } catch (Throwable ignore) {
      return 0;
    }
    if (a.isSymbolicLink() || !a.isDirectory()) return a.isRegularFile() ? a.size() : 0;
    File[] kids = f.listFiles();
    if (kids == null) return 0;
    long n = 0;
    for (File k : kids) n += dirSize(k);
    return n;
  }

  private static void deleteChildren(File dir) {
    File[] kids = dir == null ? null : dir.listFiles();
    if (kids == null) return;
    for (File k : kids) deleteTree(k);
  }

  /* 同名子项跳过，其余照删（可同时保住多个子目录） */
  private static void deleteChildrenExcept(File dir, String... keep) {
    File[] kids = dir == null ? null : dir.listFiles();
    if (kids == null) return;
    for (File k : kids) {
      boolean skip = false;
      for (String n : keep) {
        if (n != null && n.equals(k.getName())) { skip = true; break; }
      }
      if (skip) continue;
      deleteTree(k);
    }
  }

  private static void deleteTree(File f) {
    if (f == null) return;
    final Path root;
    try {
      root = f.toPath();
      BasicFileAttributes a = Files.readAttributes(root,
          BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
      /* 入口是软链只删链接；普通文件直接删；只有真实目录才递归 */
      if (!a.isDirectory()) {
        Files.deleteIfExists(root);
        return;
      }
    } catch (Throwable ignore) {
      return;
    }
    /* 不传 FOLLOW_LINKS：目录内符号链接按普通文件 visitFile 处理，只删链接本身。
       walkFileTree 基于已打开的目录 fd 遍历，避免 lstat 与 listFiles 之间被替换成
       指向外部目录的软链（TOCTOU）而递归删到边界外。 */
    try {
      Files.walkFileTree(root, new SimpleFileVisitor<Path>() {
        @Override
        public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
          try { Files.deleteIfExists(file); } catch (IOException ignore) {}
          return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult visitFileFailed(Path file, IOException e) {
          return FileVisitResult.CONTINUE;
        }

        @Override
        public FileVisitResult postVisitDirectory(Path dir, IOException e) {
          if (e == null) {
            try { Files.deleteIfExists(dir); } catch (IOException ignore) {}
          }
          return FileVisitResult.CONTINUE;
        }
      });
    } catch (Throwable ignore) {
    }
  }

  /* 保存目录里只保留当前这一版安装包副本，清掉本应用之前留下的
     wow-upscale-v<数字>.apk，避免每次更新都在用户目录里越攒越多。
     只匹配自家固定前缀，不碰其他文件；任何异常都只记日志，不影响安装。 */
  private void pruneSavedApkCopies(String keepName) {
    try {
      String tree = prefs().getString(K_DIR, "");
      if (tree != null && !tree.isEmpty() && hasTreeWrite(Uri.parse(tree))) {
        Uri root = Uri.parse(tree);
        String id = DocumentsContract.getTreeDocumentId(root);
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(root, id);
        android.database.Cursor cur = getContentResolver().query(children,
            new String[] { DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
        if (cur != null) {
          try {
            while (cur.moveToNext()) {
              String docName = cur.getString(1);
              if (docName == null || docName.equals(keepName)
                  || !docName.matches("wow-upscale-v[0-9]+\\.apk")) continue;
              getContentResolver().delete(
                  DocumentsContract.buildDocumentUriUsingTree(root, cur.getString(0)), null, null);
            }
          } finally { cur.close(); }
        }
        return;
      }
      if (Build.VERSION.SDK_INT >= 29) {
        String rel = Environment.DIRECTORY_DOWNLOADS + "/" + SAVE_SUB + "/";
        String sel = MediaStore.MediaColumns.DISPLAY_NAME + " LIKE 'wow-upscale-v%.apk' AND "
            + MediaStore.MediaColumns.RELATIVE_PATH + "=?";
        android.database.Cursor cur = getContentResolver().query(
            MediaStore.Downloads.EXTERNAL_CONTENT_URI,
            new String[] { MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME },
            sel, new String[] { rel }, null);
        if (cur != null) {
          try {
            while (cur.moveToNext()) {
              String docName = cur.getString(1);
              if (docName == null || docName.equals(keepName)
                  || !docName.matches("wow-upscale-v[0-9]+\\.apk")) continue;
              long did = cur.getLong(0);
              getContentResolver().delete(
                  android.content.ContentUris.withAppendedId(
                      MediaStore.Downloads.EXTERNAL_CONTENT_URI, did), null, null);
            }
          } finally { cur.close(); }
        }
      } else {
        File base = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base != null) {
          File[] fs = new File(base, SAVE_SUB).listFiles();
          if (fs != null) for (File f : fs) {
            String docName = f.getName();
            if (!docName.equals(keepName) && docName.matches("wow-upscale-v[0-9]+\\.apk")) {
              f.delete();
            }
          }
        }
      }
    } catch (Throwable e) {
      Diag.warn("Update", "清理旧版安装包副本失败: " + e.getMessage(), null);
    }
  }

  /* 把校验过的安装包复制到用户选的保存目录：SAF 目录走 DocumentsContract，
     默认目录走 MediaStore / 外部下载目录。失败只记日志，不影响安装。 */
  private void copyApkToSaveDir(File apk, String name) {
    pruneSavedApkCopies(name);
    InputStream in = null;
    OutputStream os = null;
    Uri created = null;
    boolean ok = false;
    try {
      String tree = prefs().getString(K_DIR, "");
      /* 与保存图片同一条规则：SAF 持久写权限可能已被系统回收，
         此时不能硬写 K_DIR（createDocument 会抛 SecurityException，
         安装包副本直接丢失），按实际权限退回默认下载目录。 */
      if (tree != null && !tree.isEmpty() && !hasTreeWrite(Uri.parse(tree))) {
        Diag.warn("Update", "安装包保存目录持久化权限已失效，退回默认目录", null);
        tree = "";
        runOnUiThread(new Runnable() {
          @Override public void run() {
            L10n.toast(MainActivity.this, Toast.LENGTH_LONG, "toast_dir_fallback");
          }
        });
      }
      if (tree != null && !tree.isEmpty()) {
        Uri root = Uri.parse(tree);
        Uri dir = DocumentsContract.buildDocumentUriUsingTree(root,
            DocumentsContract.getTreeDocumentId(root));
        Uri file = DocumentsContract.createDocument(getContentResolver(), dir,
            "application/vnd.android.package-archive", name);
        if (file == null) throw new IOException("无法在保存目录创建安装包");
        created = file;
        os = getContentResolver().openOutputStream(file);
      } else if (Build.VERSION.SDK_INT >= 29) {
        ContentValues cv = new ContentValues();
        cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
        cv.put(MediaStore.Downloads.MIME_TYPE, "application/vnd.android.package-archive");
        cv.put(MediaStore.MediaColumns.RELATIVE_PATH,
            Environment.DIRECTORY_DOWNLOADS + "/" + SAVE_SUB);
        Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
        if (uri == null) throw new IOException("无法在下载目录创建安装包");
        created = uri;
        os = getContentResolver().openOutputStream(uri);
      } else {
        File base = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (base == null) throw new IOException("找不到可写目录");
        File d = new File(base, SAVE_SUB);
        if (!d.exists() && !d.mkdirs()) throw new IOException("无法创建保存目录");
        os = new FileOutputStream(new File(d, name));
      }
      if (os == null) throw new IOException("无法写入保存目录");
      in = new FileInputStream(apk);
      byte[] buf = new byte[65536];
      int n;
      while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
      os.flush();
      ok = true;
      Diag.info("Update", "安装包已复制到保存目录: " + name);
    } catch (Throwable e) {
      Diag.warn("Update", "安装包放进保存目录失败: " + e.getMessage(), null);
    } finally {
      if (in != null) try { in.close(); } catch (IOException ignore) {}
      if (os != null) try { os.close(); } catch (IOException ignore) {}
      /* 先关输出流再删空/半成品文档，否则 SAF/MediaStore 仍持有句柄会删不掉 */
      if (!ok && created != null) {
        try { getContentResolver().delete(created, null, null); } catch (Throwable ignore) {}
      }
    }
  }

  /* 写进 SAF 选中的目录；失败返回 null（调用方退回「下载」） */
  /* 保存数据汇：推理结果走 Base64 流，历史大图走文件流，共用同一套目录 / MediaStore 逻辑 */
  private interface ImageSink {
    void write(OutputStream os) throws IOException;
  }

  private String saveToTree(Uri tree, String fileName, String mime, ImageSink sink) {
    OutputStream os = null;
    Uri created = null;
    boolean ok = false;
    try {
      Uri dir = DocumentsContract.buildDocumentUriUsingTree(tree,
          DocumentsContract.getTreeDocumentId(tree));
      Uri file = DocumentsContract.createDocument(getContentResolver(), dir, mime, fileName);
      if (file == null) return null;
      created = file;
      os = getContentResolver().openOutputStream(file);
      if (os == null) return null;
      sink.write(os);
      os.flush();
      ok = true;
      return L10n.t(MainActivity.this, "msg_saved_to_dir", "dir", treeLabel(tree), "name", fileName);
    } catch (Exception e) {
      return null;
    } finally {
      if (os != null) try { os.close(); } catch (IOException ignore) {}
      /* 建了文档却没写完时删掉空/半成品，别在用户目录里留垃圾 */
      if (!ok && created != null) {
        try { getContentResolver().delete(created, null, null); } catch (Throwable ignore) {}
      }
    }
  }

  /* 崩溃记录统一走 Diag，这里只留一个读文本的小工具给索引和诊断用 */

  private static String readText(File f) throws IOException {
    /* 只读历史索引，正常情况下几 KB；设 2 MB 上限防止异常索引顶爆 Java 堆 */
    if (f.length() > 2L * 1024 * 1024) throw new IOException("历史索引超过 2 MB 上限");
    try (FileInputStream in = new FileInputStream(f)) {
      ByteArrayOutputStream bo = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
      return new String(bo.toByteArray(), "UTF-8");
    }
  }

  /* 文件名只取最后一段并做完整文件系统名称校验，防止 name 来自 JS 时发生路径遍历、
     控制字符注入或 Windows 保留设备名导致 MediaStore / SAF 建文件失败 */
  private static String safeFileName(String name) {
    if (name == null) return "upscaled.png";
    String n = name.trim().replace('\\', '/');
    int slash = n.lastIndexOf('/');
    if (slash >= 0) n = n.substring(slash + 1);
    n = n.replace("..", "").replace('\0', ' ');
    /* 仅保留字母、数字、空白与 . _ -；其余字符（控制字符、: * ? " < > | 等）统一替换 */
    n = n.replaceAll("[^\\p{L}\\p{N}._\\- ]", "_");
    /* 首尾点与空格在部分文件系统 / SAF 上会被忽略或拒绝 */
    n = n.replaceAll("^[. ]+|[. ]+$", "");
    if (n.isEmpty() || ".".equals(n)) return "upscaled.png";
    /* 文件名来自 JS 桥与用户选图，限长避免超长名让 MediaStore / SAF 建文件失败 */
    if (n.length() > 128) n = n.substring(0, 128).trim();
    n = n.replaceAll("[. ]+$", "");
    if (n.isEmpty() || ".".equals(n)) return "upscaled.png";
    /* Windows 保留设备名即使带扩展名也不可用，统一加前缀避开 */
    int dot = n.indexOf('.');
    String stem = dot >= 0 ? n.substring(0, dot) : n;
    if (stem.matches("(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])")) n = "_" + n;
    return n;
  }

  /* 历史文件真实路径必须直接落在历史目录内：canonical 解析掉 .. 与软链后，
     父目录必须正好等于目录本身。只清洗文件名挡不住目录里的软链。 */
  private static File safeHistFile(File dir, String name) {
    if (dir == null || name == null || name.isEmpty()) return null;
    try {
      File base = dir.getCanonicalFile();
      File f = new File(base, name).getCanonicalFile();
      if (!base.equals(f.getParentFile())) return null;
      return f;
    } catch (IOException e) {
      return null;
    }
  }

  /* SAF 目录权限可能被用户在系统设置里撤销、或换存储设备后失效：
     K_DIR 还留着但写权限没了，必须按实际持久化权限判断，不能盲信配置。 */
  private boolean hasTreeWrite(Uri tree) {
    if (tree == null) return false;
    String want = Uri.decode(tree.toString());
    for (android.content.UriPermission p
        : getContentResolver().getPersistedUriPermissions()) {
      if (!p.isWritePermission()) continue;
      if (p.getUri().equals(tree) || Uri.decode(p.getUri().toString()).equals(want)) {
        return true;
      }
    }
    return false;
  }

  private String saveWith(String name, String mime, ImageSink sink, boolean[] okOut) {
    OutputStream os = null;
    Uri created = null;
    File createdFile = null;
    boolean ok = false;
    try {
      String fileName = safeFileName(name);

      /* 指定过目录且持久化写权限仍有效才走 SAF；权限已被系统回收时
         直接退到下载目录，并在诊断里留痕，避免静默失败 */
      String tree = prefs().getString(K_DIR, "");
      if (tree != null && !tree.isEmpty()) {
        Uri root = Uri.parse(tree);
        if (!hasTreeWrite(root)) {
          Diag.warn("Save", "自定义保存目录持久化权限已失效，退回默认目录", null);
          runOnUiThread(new Runnable() {
            @Override public void run() {
              L10n.toast(MainActivity.this, Toast.LENGTH_LONG, "toast_dir_fallback");
            }
          });
        } else {
          String msg = saveToTree(root, fileName, mime, sink);
          if (msg != null) {
            /* 自定义目录保存成功也要回报 ok，否则 saveDataUrl 会把成功消息
               当成 Diag.error 自动上报开公开 Issue */
            if (okOut != null) okOut[0] = true;
            return msg;
          }
          /* 目录失效（被删 / 权限被回收）就退到下载，别白等一场 */
        }
      }

      if (Build.VERSION.SDK_INT >= 29) {
        ContentValues cv = new ContentValues();
        cv.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
        cv.put(MediaStore.Downloads.MIME_TYPE, mime);
        /* 目录写在下载下的专属文件夹里，系统会按需建好 */
        cv.put(MediaStore.MediaColumns.RELATIVE_PATH,
            Environment.DIRECTORY_DOWNLOADS + "/" + SAVE_SUB);
        Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
        if (uri == null) return L10n.t(MainActivity.this, "err_dl_no_perm");
        created = uri;
        os = getContentResolver().openOutputStream(uri);
        if (os == null) return L10n.t(MainActivity.this, "err_dl_write_fail");
        sink.write(os);
        os.flush();
        ok = true;
        if (okOut != null) okOut[0] = true;
        return L10n.t(MainActivity.this, "msg_saved_to_download", "name", fileName);
      }

      File base = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
      if (base == null) return L10n.t(MainActivity.this, "err_no_writable_dir");
      File dir = new File(base, SAVE_SUB);
      if (!dir.exists()) dir.mkdirs();
      File f = new File(dir, fileName);
      createdFile = f;
      os = new FileOutputStream(f);
      sink.write(os);
      os.flush();
      ok = true;
      if (okOut != null) okOut[0] = true;
      return L10n.t(MainActivity.this, "msg_saved_path", "path", f.getAbsolutePath());
    } catch (Exception e) {
      return L10n.t(MainActivity.this, "err_save_fail", "msg", e.getMessage());
    } finally {
      if (os != null) try { os.close(); } catch (IOException ignore) {}
      if (!ok && created != null) {
        try { getContentResolver().delete(created, null, null); } catch (Throwable ignore) {}
      }
      /* 旧版直接写私有外部目录，失败同样别留半成品图片 */
      if (!ok && createdFile != null) createdFile.delete();
    }
  }

  private String save(String dataUrl, String name, boolean[] okOut) {
    /* 与 historySave / ncnnStartEx 同档 40 MB 上限：saveDataUrl 也是 JS 桥入口，
       超大 data URL 会直接占住 Java 堆并在写 MediaStore 时放大内存开销 */
    if (dataUrl == null || dataUrl.length() > 40 * 1024 * 1024) {
      return L10n.t(MainActivity.this, "err_img_incomplete");
    }
    int comma = dataUrl.indexOf(',');
    if (comma < 0) return L10n.t(MainActivity.this, "err_img_incomplete");
    final String url = dataUrl;
    String head = url.substring(0, comma).toLowerCase(java.util.Locale.ROOT);
    String mime = head.contains("webp") ? "image/webp" : "image/png";
    return saveWith(name, mime, new ImageSink() {
      @Override public void write(OutputStream os) throws IOException {
        Bridge.streamBase64(url, os);
      }
    }, okOut);
  }

  /* 选图回填 */

  @Override
  protected void onActivityResult(int req, int res, @Nullable Intent data) {
    if (req == REQ_DIR) {
      if (res == RESULT_OK && data != null && data.getData() != null) {
        Uri tree = data.getData();
        try {
          getContentResolver().takePersistableUriPermission(tree,
              Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (Exception ignore) {
        }
        prefs().edit().putString(K_DIR, tree.toString()).apply();
        String label = treeLabel(tree);
        if (web != null) {
          web.evaluateJavascript("window.__wowDirChanged&&window.__wowDirChanged()", null);
        }
        L10n.toast(MainActivity.this, Toast.LENGTH_LONG, "toast_dir_changed", "label", label);
      }
      return;
    }
    if (req == REQ_PICK) {
      if (filePathCallback == null) return;
      Uri[] out = null;
      if (res == RESULT_OK && data != null) {
        if (data.getClipData() != null) {
          int n = data.getClipData().getItemCount();
          out = new Uri[n];
          for (int i = 0; i < n; i++) out[i] = data.getClipData().getItemAt(i).getUri();
        } else if (data.getData() != null) {
          out = new Uri[] { data.getData() };
        }
      }
      filePathCallback.onReceiveValue(out);
      filePathCallback = null;
      return;
    }
    super.onActivityResult(req, res, data);
  }

  /* 系统弹窗里给了通知权限：把开关状态再同步一次，页面上的小字也跟着变 */
  @Override
  public void onRequestPermissionsResult(int req, String[] perms, int[] grants) {
    super.onRequestPermissionsResult(req, perms, grants);
    if (req != REQ_NOTIF) return;
    boolean ok = grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED;
    prefs().edit().putBoolean(K_NOTIF, ok).apply();
    if (web != null) {
      web.evaluateJavascript("window.__wowNotifChanged&&window.__wowNotifChanged()", null);
    }
    if (!ok) L10n.toast(MainActivity.this, Toast.LENGTH_LONG, "toast_notif_denied");
  }

  @Override
  public boolean onKeyDown(int code, KeyEvent e) {
    if (code == KeyEvent.KEYCODE_BACK && web != null && web.canGoBack()) {
      web.goBack();
      return true;
    }
    return super.onKeyDown(code, e);
  }

  /* manifest 里声明了 uiMode，系统切深/浅色时 Activity 不重建，
     状态栏颜色交给页面重新算（手动模式下可能和系统不一致） */
  @Override
  public void onConfigurationChanged(Configuration cfg) {
    super.onConfigurationChanged(cfg);
    /* 先按新配置更新深浅色，再算栏色；沿用旧值会有一瞬间的错色 */
    nightMode = (cfg.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    applyBars(nightMode);
    if (web != null) {
      web.evaluateJavascript("window.__wowSyncNight&&window.__wowSyncNight()", null);
    }
  }

  /* 开关开着就一直持锁：屏幕熄灭后 CPU 照转、WiFi 不降频，推理和下载都不会
     被系统掐断；关掉或应用退出时立刻还回去，不在后台白耗电。 */
  private void applyKeepAwake() {
    if (!prefs().getBoolean(K_KEEP, false)) {
      releaseKeepAwake();
      return;
    }
    try {
      if (wakeLock == null) {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
          wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wow:upscale:keep");
          wakeLock.setReferenceCounted(false);
        }
      }
      if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
    } catch (Throwable ignore) {
    }
    try {
      if (wifiLock == null) {
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        if (wm != null) {
          wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "wow:upscale:wifi");
          wifiLock.setReferenceCounted(false);
        }
      }
      if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
    } catch (Throwable ignore) {
    }
  }

  private void releaseKeepAwake() {
    try {
      if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
    } catch (Throwable ignore) {
    }
    try {
      if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
    } catch (Throwable ignore) {
    }
  }

  /* 平台从壁纸取到的强调色，Android 12 起才有这套调色板。
     YunX 走 dynamicLightColorScheme/dynamicDarkColorScheme 从系统色板取 primary，
     这里照同一条路：把 Context 包进 values-v31 那两个只用于取色的轻量主题，
     colorPrimary 指向 system_accent1_600（浅）/ 200（深）。
     不引整个 Material 库 —— 包多 4MB 只为拿一个颜色不划算。 */
  private String systemAccent() {
    if (Build.VERSION.SDK_INT < 31) return DEFAULT_ACCENT;
    try {
      int style = nightMode ? R.style.DynamicAccentDark : R.style.DynamicAccentLight;
      android.view.ContextThemeWrapper ctx =
          new android.view.ContextThemeWrapper(this, style);
      android.util.TypedValue tv = new android.util.TypedValue();
      if (ctx.getTheme().resolveAttribute(android.R.attr.colorPrimary, tv, true)
          && tv.type >= android.util.TypedValue.TYPE_INT_COLOR_ARGB8
          && tv.type <= android.util.TypedValue.TYPE_INT_COLOR_RGB4) {
        return String.format("#%06X", 0xFFFFFF & tv.data);
      }
      int c = ctx.getResources().getColor(android.R.color.system_accent1_500, ctx.getTheme());
      return String.format("#%06X", 0xFFFFFF & c);
    } catch (Throwable e) {
      return DEFAULT_ACCENT;
    }
  }

  /* 部分机型的省电策略会顺手清掉后台进程，进白名单能少一层打扰 */
  private boolean batteryExempt() {
    if (Build.VERSION.SDK_INT < 23) return true;
    PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
    return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
  }

  private void askBatteryExempt() {
    if (batteryExempt()) return;
    keepAwaiting = true;
    keepLeft = false;
    runOnUiThread(new Runnable() {
      @Override
      public void run() {
        try {
          startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
              Uri.parse("package:" + getPackageName())));
        } catch (Throwable e) {
          /* 个别 ROM 不认这个弹窗，退到列表页自己勾 */
          try {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
          } catch (Throwable ignore) {
            /* 两种入口都打不开：豁免这条路走不通，开关别停在开着的状态 */
            checkKeepExempt(true);
          }
        }
      }
    });
  }

  /* 从「忽略电池优化」页回来，核对豁免结果：没给就把开关和锁一起撤掉，
     并把页面上的开关拨回去。force=true 用于系统页压根没打开的情况。 */
  private void checkKeepExempt(boolean force) {
    if (!keepAwaiting && !force) return;
    if (!force && !keepLeft) return;
    keepAwaiting = false;
    keepLeft = false;
    boolean ok = batteryExempt();
    prefs().edit().putBoolean(K_KEEP, ok).apply();
    applyKeepAwake();
    if (web != null) {
      web.evaluateJavascript("window.__wowKeepChanged&&window.__wowKeepChanged("
          + (ok ? "true" : "false") + ")", null);
    }
  }

  /* 跳系统页时会先 onPause：记下「确实离开过」，onResume 才敢按结果判定 */
  @Override
  protected void onPause() {
    super.onPause();
    if (keepAwaiting) keepLeft = true;
  }

  /* 从「安装未知应用」开关页回来：刚才下好的包直接接着装 */
  @Override
  protected void onResume() {
    super.onResume();
    /* 刚从「忽略电池优化」页回来：先按豁免结果定开关，再按最终状态拿锁 */
    checkKeepExempt(false);
    /* 进程被回收后重建，接着按设置把锁拿回来 */
    applyKeepAwake();
    /* 进程被回收过的话字段是空的，从磁盘把待装的包捞回来 */
    if (pendingInstall == null) {
      String p = prefs().getString(K_PENDING_APK, "");
      if (p != null && !p.isEmpty()) {
        File f = new File(p);
        if (isPendingApkPath(f)) {
          pendingInstall = f;
        } else {
          prefs().edit().remove(K_PENDING_APK).apply();
        }
      }
    }
    if (pendingInstall == null) return;
    File apk = pendingInstall;
    boolean allowed = Build.VERSION.SDK_INT < 26
        || getPackageManager().canRequestPackageInstalls();
    if (allowed) {
      pendingInstall = null;
      pendingInstallNotified = false;
      prefs().edit().remove(K_PENDING_APK).apply();
      installApk(apk);
    } else {
      /* 从系统开关页回来但还没给权限：保留包与待安装标记，等用户授完权
         再回前台直接接着装，不用重下十几 MB；错误提示只发一次，避免反复切
         前后台时一直弹失败。保留期间 isProtectedApk 也会护住这个文件。 */
      if (!pendingInstallNotified) {
        pendingInstallNotified = true;
        emit("error", errOf("install", new IOException(L10n.t(MainActivity.this, "err_unknown_source"))));
      }
    }
    /* 系统安装器返回后检查是否真的装上了：装成功就收尾并清同版本残留；
       用户取消则保留已下好的包供下次直接复用，不重复下载 */
    String active = activeInstallPath;
    if (active != null) {
      File af = new File(active);
      int target = af.isFile() ? apkCodeOf(af) : -1;
      if (target > 0 && localVersionCode() >= target) {
        Diag.info("Update", "安装完成 versionCode=" + localVersionCode());
        activeInstallPath = null;
        activeInstallMs = 0;
        prefs().edit().remove(K_PENDING_APK).apply();
        pruneOldApks(true);
      }
    }
  }

  @Override
  protected void onDestroy() {
    /* 渲染进程被回收触发 recreate、或用户退出时，ncnn 子进程是独立的 ProcessBuilder
       进程，不会随 Activity/应用退出自动结束。先杀掉它，避免孤儿进程继续吃内存
       把重建后的页面再次挤崩（#31），也避免旧线程往新 WebView 推进度。 */
    if (bridge != null) {
      bridge.destroyed = true;
      bridge.ncnnCancel();
    }
    releaseKeepAwake();
    if (web != null) {
      web.loadUrl("about:blank");
      web.destroy();
      web = null;
    }
    super.onDestroy();
  }
}
