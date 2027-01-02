package com.wow.upscale;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.DisplayMetrics;
import android.webkit.WebView;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/* 本地诊断日志

   目的只有一个：出问题时能拿到「当时发生了什么」，而不是让反馈只剩一句
   「用不了」。设计照着 ColorOS 图标工坊那套做，去掉它跟 ROOT、图标包相关
   的部分，只留通用的四件事：

   1. 滚动日志：filesDir/diagnostics 下两份文件，单份 128 KB，写满就把当前
      份改名成上一份，旧上一份直接丢掉。总量恒定，不会越用越大。
   2. 自动脱敏：Bearer、sk-、AIza、URL 里的 key/token、JSON 里的密钥字段，
      以及运行时登记的动态密钥，落盘前全部换成 ***。
   3. 崩溃兜底：未捕获异常在交给系统之前先同步写一条 CRASH，带前 36 行堆栈。
   4. 环境摘要：版本、机型、系统、ColorOS 版本、WebView、屏幕、内存、当前
      设置项，拼在报告最前面，反馈时不用再问一遍。

   日志写盘只落设备本地；ERROR / CRASH 摘要按开关脱敏后异步上报（见下方 autoReport）。
   写盘走单线程队列，调用方不会被 IO 卡住。
   崩溃那条是例外：进程马上要没了，必须同步写完再交给系统。 */
public final class Diag {

  private static final String DIR_NAME = "diagnostics";
  private static final String CUR_FILE = "diag_current.log";
  private static final String PREV_FILE = "diag_prev.log";
  private static final long MAX_FILE_BYTES = 128 * 1024L;

  private static final String REPO_URL = "https://github.com/JM508/Improvedimagequality";
  private static final String PREF = "wow_settings";
  private static final String K_AUTO = "auto_check_update";
  private static final String K_CLEAN_APK = "auto_clean_apk";
  private static final String K_REPORT = "auto_report_diag";
  private static final String K_REPORT_TS = "diag_report_ts";
  private static final String K_EXIT_TS = "diag_exit_seen_ts";
  private static final String K_REPORT_BACKOFF_UNTIL = "diag_report_backoff_until";
  private static final String K_REPORT_FAIL_STREAK = "diag_report_fail_streak";
  /* 弱网退避：30s 起、逐次翻倍，上限 30 分钟；成功一次立刻清零 */
  private static final long REPORT_BACKOFF_BASE_MS = 30 * 1000L;
  private static final long REPORT_BACKOFF_MAX_MS = 30 * 60 * 1000L;

  /* 异常自动上报：ERROR / CRASH 落盘后异步写入云服务数据面（国内腾讯云节点，
     实测单条 0.2~0.4 秒），由仓库的 GitHub Actions 定时拉取并开成公开 Issue。
     数据面需要构建期注入的 x-wb-webapp-access-key 鉴权；为空时自动跳过上报。
     失败不写日志（否则递归），每条只报一次；启动时只补报最近 2 小时未报出的日志。
     开关默认开，存在 wow_settings 里。 */
  private static final String REPORT_URL = "https://wow-blog.app.workbuddy.host/.cloud/database/rest/diag_reports";
  private static final String REPORT_ORIGIN = "https://wow-blog.app.workbuddy.host";
  /* 密钥由构建期从本机 diag.properties / 环境变量注入，不入库。
     为空时自动关闭上报，不报错、不影响应用其他功能。 */
  private static final String REPORT_KEY = BuildConfig.DIAG_KEY;
  private static final long PENDING_MAX_AGE_MS = 2 * 3600 * 1000L;
  private static final int REPORT_TIMEOUT_MS = 4000;
  private static final int REPORT_MAX_PER_RUN = 5;
  private static final int REPORT_MAX_PER_PROCESS = 20;
  private static final AtomicInteger REPORT_BUDGET = new AtomicInteger(REPORT_MAX_PER_PROCESS);
  private static final Set<String> REPORTED = ConcurrentHashMap.newKeySet();
  private static final ExecutorService REPORTER = Executors.newSingleThreadExecutor(r -> {
    Thread t = new Thread(r, "Wow-DiagReport");
    t.setDaemon(true);
    return t;
  });

  /* 日志时间戳固定 UTC+8，与 scripts/diag-sync.mjs 的 +08:00 解析严格对齐。
     设备时区若是其他地区，补报的旧日志会因时间偏移被误判为「新版复现」而顶开
     已关闭议题，或新日志被误判为早于议题创建时间而漏评论。 */
  private static final TimeZone LOG_TZ = TimeZone.getTimeZone("Asia/Shanghai");

  private static final Object FILE_LOCK = new Object();
  private static final ExecutorService IO = Executors.newSingleThreadExecutor(r -> {
    Thread t = new Thread(r, "Wow-Diag");
    t.setDaemon(true);
    return t;
  });
  private static final Set<String> SECRETS = ConcurrentHashMap.newKeySet();

  private static volatile Context appContext;
  private static volatile boolean crashHooked;

  private static final Pattern SK_KEY = Pattern.compile("\\bsk-[A-Za-z0-9_\\-]{8,}");
  private static final Pattern WB_KEY = Pattern.compile("\\bwbpk_[A-Za-z0-9_\\-]{16,}");
  private static final Pattern AIZA_KEY = Pattern.compile("\\bAIza[A-Za-z0-9_\\-]{10,}");
  private static final Pattern BEARER = Pattern.compile("(?i)(\\bBearer\\s+)[A-Za-z0-9._\\-+/=:~]{8,}");
  private static final Pattern QUERY_KEY = Pattern.compile("(?i)([?&](?:key|api_key|apikey|token|access_token|sharecode|secret|client_secret|password|passwd|sig|signature|auth)=)[^&\\s\"']+");
  private static final Pattern JSON_KEY = Pattern.compile("(?i)(\"(?:apiKey|api_key|authorization|x-api-key|secret|client_secret|password|passwd|token|access_token)\"\\s*:\\s*\")[^\"]+(\")");
  /* 常见凭据格式：JWT、云访问密钥、私钥片段、邮箱与手机号。
     自动上报会开成公开 Issue，正则漏掉的敏感串必须尽量挡在客户端 */
  private static final Pattern JWT_KEY = Pattern.compile(
      "\\beyJ[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]{8,}");
  private static final Pattern AK_KEY = Pattern.compile("\\b(?:AKIA|ASIA|LTAI)[A-Za-z0-9]{12,}");
  private static final Pattern PEM_KEY = Pattern.compile(
      "-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----");
  private static final Pattern EMAIL = Pattern.compile(
      "(?i)\\b[A-Za-z0-9._%+\\-]+@[A-Za-z0-9.\\-]+\\.[A-Za-z]{2,}\\b");
  private static final Pattern PHONE_CN = Pattern.compile("(?<!\\d)1[3-9]\\d{9}(?!\\d)");
  /* 设备绝对路径与用户目录：ERROR/CRASH 自动上报会开成公开 Issue，
     java.io 异常与堆栈常带 /data/user/0/<包名>/... 或外置存储全路径，
     统一压成 <app>/文件名、<sdcard>/文件名，仅保留末级文件名便于定位 */
  private static final Pattern APP_PATH = Pattern.compile(
      "(?i)/data/(?:user/[0-9]+/|data/)[A-Za-z0-9._\\-]+(?:/[^\\s\"',;)\\]}]*)?");
  private static final Pattern SD_PATH = Pattern.compile(
      "(?i)(?:/storage/emulated/[0-9]+/|/mnt/sdcard/|/sdcard/)[^\\s\"',;)\\]}]*");
  private static final Pattern FILE_URI = Pattern.compile(
      "(?i)file://[^\\s\"',;)\\]}]+");
  private static final Pattern WIN_USER_PATH = Pattern.compile(
      "(?i)[A-Za-z]:\\\\(?:Users|Documents|Downloads|AppData)\\\\.{1,200}");
  private static final Pattern ENTRY = Pattern.compile(
      "^(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\.\\d{3}) \\[(\\w+)\\] ([^:]+): (.*)$");

  private Diag() {
  }

  /* 安装崩溃兜底。重复调用无副作用，onCreate 里直接调即可。 */
  public static void install(Context context) {
    appContext = context.getApplicationContext();
    if (crashHooked) return;
    synchronized (Diag.class) {
      if (crashHooked) return;
      final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
      Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
        try {
          String head = "Thread=" + t.getName() + ": " + e.getClass().getName()
              + ": " + String.valueOf(e.getMessage());
          /* 内存不足属设备内存环境，仍保留原崩溃行为与本机日志，
             但降为 WARN 不自动上报开议题（#26 类 CRASH 就是这么来的） */
          String level = isOom(e) ? "WARN" : "CRASH";
          writeSync(appContext, level, "UncaughtException", head, e, null);
        } catch (Throwable ignore) {
        }
        if (prev != null) prev.uncaughtException(t, e);
      });
      crashHooked = true;
    }
    info("App", "进程启动");
    final Context bootCtx = appContext;
    try {
      REPORTER.execute(() -> flushPending(bootCtx));
    } catch (Throwable ignore) {
    }
    /* 放在补报任务排队之后：这一次写入的条目由 reportAsync 自行上报，
       不会和 flushPending 撞车重复上报 */
    try {
      recordExitReasons(bootCtx);
    } catch (Throwable ignore) {
    }
  }

  /* 上一轮进程「静默退出」的补录（Android 11+）：
     Java 未捕获异常处理器只能记 Java 崩溃。native 层崩溃（Chromium/WebView、
     GPU/Vulkan 驱动）、ANR 被杀、被系统或第三方清理 SIGKILL、低内存回收，
     进程都没机会留下任何一行日志，表现就是「突然大退、诊断日志空白」。
     这些结束原因由系统保存，下次启动从 ActivityManager 读回来补进诊断日志。
     CRASH_NATIVE / CRASH / ANR / 资源占用过高 走 ERROR（脱敏自动上报），
     SIGKILL 清理、低内存、系统冻结等落本机 WARN；
     status=0 的正常退出与厂商后台停止（如 reason=13 OTHER / o-stop）只记 INFO，
     避免在诊断页出现误导性的黄色 WARN。 */
  public static void recordExitReasons(Context ctx) {
    if (ctx == null || Build.VERSION.SDK_INT < 30) return;
    SharedPreferences p = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE);
    long seen = p.getLong(K_EXIT_TS, -1L);
    long now = System.currentTimeMillis();
    if (seen < 0) {
      /* 首次启用只记基线不回补旧账：旧版本留下的退出记录会带着当前版本号上报，
         被误认成「新版本复现」（与 flushPending 的两小时窗口同一个原因） */
      p.edit().putLong(K_EXIT_TS, now).apply();
      return;
    }
    List<String[]> rows = exitReasons30(ctx);
    long maxTs = seen;
    for (String[] r : rows) {
      long ts;
      int reason;
      try {
        ts = Long.parseLong(r[0]);
        reason = Integer.parseInt(r[1]);
      } catch (Throwable ignore) {
        continue;
      }
      if (ts <= seen) continue;
      if (ts > maxTs) maxTs = ts;
      int status = 0;
      if (r.length > 3) {
        try { status = Integer.parseInt(r[3]); } catch (Throwable ignore) {}
      }
      boolean bad = reason == 4 /* CRASH */ || reason == 5 /* CRASH_NATIVE */
          || reason == 6 /* ANR */ || reason == 9 /* EXCESSIVE_RESOURCE_USAGE */;
      /* status=0 且属于正常退出/系统厂商回收（如 o-stop(40)）时不是故障 */
      boolean benign = status == 0 && (reason == 13 /* OTHER */
          || reason == 10 /* USER_REQUESTED */ || reason == 11 /* USER_STOPPED */
          || reason == 15 /* PACKAGE_STATE_CHANGE */ || reason == 16 /* PACKAGE_UPDATED */);
      if (bad) error("ExitInfo", r[2], null);
      else if (benign) info("ExitInfo", r[2]);
      else warn("ExitInfo", r[2], null);
    }
    if (maxTs > seen) p.edit().putLong(K_EXIT_TS, maxTs).apply();
  }

  @android.annotation.TargetApi(30)
  private static List<String[]> exitReasons30(Context ctx) {
    List<String[]> out = new ArrayList<>();
    ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
    if (am == null) return out;
    String pkg = ctx.getPackageName();
    List<ApplicationExitInfo> list =
        am.getHistoricalProcessExitReasons(pkg, 0, 16);
    if (list == null) return out;
    SimpleDateFormat f = fmt("yyyy-MM-dd HH:mm:ss");
    for (ApplicationExitInfo ei : list) {
      if (ei == null) continue;
      try {
        long ts = ei.getTimestamp();
        String pn = ei.getProcessName();
        /* 只记主进程（本应用没有其它 : 进程，防御性过滤） */
        if (pn != null && !pn.isEmpty() && !pn.equals(pkg)) continue;
        int reason = ei.getReason();
        StringBuilder sb = new StringBuilder(256);
        sb.append("reason=").append(reason).append('(').append(exitReasonName(reason)).append(')')
            .append(" at=").append(f.format(new Date(ts)))
            .append(" status=").append(ei.getStatus())
            .append(" importance=").append(ei.getImportance());
        String desc = ei.getDescription();
        if (desc != null) {
          desc = desc.replace('\r', ' ').replace('\n', ' ').trim();
          if (desc.length() > 600) desc = desc.substring(0, 600) + "…";
          if (!desc.isEmpty()) sb.append(" desc=").append(desc);
        }
        String trace = exitTrace(ei, 900);
        if (!trace.isEmpty()) sb.append(" trace=").append(trace);
        out.add(new String[]{String.valueOf(ts), String.valueOf(reason), sb.toString(),
            String.valueOf(ei.getStatus())});
      } catch (Throwable ignore) {
      }
    }
    return out;
  }

  /* ANR / 崩溃的系统 trace 片段：可能是文本也可能为空，含不可打印字节的直接丢掉 */
  @android.annotation.TargetApi(30)
  private static String exitTrace(ApplicationExitInfo ei, int max) {
    java.io.InputStream in = null;
    try {
      in = ei.getTraceInputStream();
      if (in == null) return "";
      ByteArrayOutputStream bo = new ByteArrayOutputStream();
      byte[] buf = new byte[1024];
      int total = 0, n;
      while (total < max && (n = in.read(buf, 0, Math.min(buf.length, max - total))) > 0) {
        bo.write(buf, 0, n);
        total += n;
      }
      String s = new String(bo.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);
      int printable = 0;
      for (int i = 0; i < s.length(); i++) {
        char c = s.charAt(i);
        if (c == '\n' || c == '\r' || c == '\t' || (c >= 0x20 && c < 0x7f) || Character.isLetterOrDigit(c)) {
          printable++;
        }
      }
      if (s.isEmpty() || printable * 10 < s.length() * 7) return "";
      s = redact(s).replaceAll("\\s+", " ").trim();
      if (s.length() > max) s = s.substring(0, max) + "…";
      return s;
    } catch (Throwable ignore) {
      return "";
    } finally {
      if (in != null) {
        try { in.close(); } catch (Throwable ignore) {}
      }
    }
  }

  private static String exitReasonName(int reason) {
    switch (reason) {
      case 0: return "UNKNOWN";
      case 1: return "EXIT_SELF";
      case 2: return "SIGNALED";
      case 3: return "LOW_MEMORY";
      case 4: return "CRASH";
      case 5: return "CRASH_NATIVE";
      case 6: return "ANR";
      case 7: return "INITIALIZATION_FAILURE";
      case 8: return "PERMISSION_CHANGE";
      case 9: return "EXCESSIVE_RESOURCE_USAGE";
      case 10: return "USER_REQUESTED";
      case 11: return "USER_STOPPED";
      case 12: return "DEPENDENCY_DIED";
      case 13: return "OTHER";
      case 14: return "FREEZER";
      case 15: return "PACKAGE_STATE_CHANGE";
      case 16: return "PACKAGE_UPDATED";
      default: return "R" + reason;
    }
  }

  public static void registerSecrets(Iterable<String> values) {
    for (String raw : values) {
      if (raw == null) continue;
      String s = raw.trim();
      if (s.length() >= 6) SECRETS.add(s);
    }
  }

  public static void info(String tag, String message) {
    enqueue("INFO", tag, message, null);
  }

  /* 内存不足判定：覆盖 Java OutOfMemoryError、native 分配失败文本及 cause 链。
     这类问题只留本机日志与用户提示，不自动上报开公开议题。 */
  public static boolean isOom(Throwable t) {
    for (int i = 0; t != null && i < 8; i++) {
      if (t instanceof OutOfMemoryError || isOomMessage(t.getMessage())) return true;
      Throwable c = t.getCause();
      if (c == t) break;
      t = c;
    }
    return false;
  }

  public static boolean isOomMessage(String s) {
    if (s == null) return false;
    String m = s.toLowerCase(Locale.US);
    return m.contains("outofmemoryerror")
        || m.contains("out of memory")
        || m.contains("failed to allocate")
        || m.contains("std::bad_alloc")
        || m.contains("cannot allocate memory");
  }

  public static void warn(String tag, String message, Throwable t) {
    enqueue("WARN", tag, message, t);
  }

  public static void error(String tag, String message, Throwable t) {
    enqueue("ERROR", tag, message, t);
  }

  private static void enqueue(String level, String tag, String message, Throwable t) {
    Context ctx = appContext;
    if (ctx == null) return;
    final String ts = stampMs();
    try {
      IO.execute(() -> writeSync(ctx, level, tag, message, t, ts));
    } catch (Throwable ignore) {
    }
  }

  /* 单条落盘。时间戳由调用方先取，异步排队时顺序才不会乱。 */
  private static void writeSync(Context ctx, String level, String tag, String message,
                                Throwable t, String fixedTs) {
    if (ctx == null) return;
    String ts = fixedTs == null ? stampMs() : fixedTs;
    /* tag 里带冒号或换行会把「时间 [级别] tag: 内容」的格式撑坏，
       解析正则认不出来，条目就从列表里消失了，先洗一遍 */
    String safeTag = tag == null ? "-" : tag.trim().replace(':', '.').replace('\n', ' ').replace('\r', ' ');
    if (safeTag.isEmpty()) safeTag = "-";
    /* WebView console 与异常消息可能带整段 JSON / 堆栈，单条不截断会突破
       128 KB 滚动日志上限，并拖慢 entriesJson / flushPending 的整文件解析 */
    String msg = redact(message == null ? "" : message.trim());
    if (msg.length() > 8000) msg = msg.substring(0, 8000) + "…(已截断)";
    StringBuilder sb = new StringBuilder(256);
    sb.append(ts).append(" [").append(level).append("] ")
        .append(safeTag).append(": ")
        .append(msg)
        .append('\n');
    if (t != null) {
      StringWriter sw = new StringWriter();
      t.printStackTrace(new PrintWriter(sw));
      String[] lines = redact(sw.toString()).split("\n");
      int n = Math.min(lines.length, 36);
      for (int i = 0; i < n; i++) {
        if (lines[i].trim().isEmpty()) continue;
        String ln = lines[i];
        if (ln.length() > 2000) ln = ln.substring(0, 2000) + "…(已截断)";
        sb.append("  ").append(ln).append('\n');
      }
    }
    byte[] bytes = sb.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
    synchronized (FILE_LOCK) {
      try {
        File dir = logDir(ctx);
        File cur = new File(dir, CUR_FILE);
        File prev = new File(dir, PREV_FILE);
        if (cur.isFile() && cur.length() + bytes.length > MAX_FILE_BYTES) {
          if (prev.exists()) prev.delete();
          cur.renameTo(prev);
        }
        try (FileOutputStream fo = new FileOutputStream(new File(dir, CUR_FILE), true)) {
          fo.write(bytes);
        }
      } catch (Throwable ignore) {
      }
    }
    if ("ERROR".equals(level) || "CRASH".equals(level)) {
      StringBuilder rb = new StringBuilder();
      rb.append(msg);
      if (t != null) {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        String[] lines = redact(sw.toString()).split("\n");
        int n = Math.min(lines.length, 12);
        for (int i = 0; i < n; i++) {
          if (lines[i].trim().isEmpty()) continue;
          rb.append('\n').append(lines[i].trim());
        }
      }
      reportAsync(ctx, level, safeTag, rb.toString(), ts);
    }
  }

  private static File logDir(Context ctx) {
    File dir = new File(ctx.getFilesDir(), DIR_NAME);
    if (!dir.exists()) dir.mkdirs();
    return dir;
  }

  private static SimpleDateFormat fmt(String pattern) {
    SimpleDateFormat f = new SimpleDateFormat(pattern, Locale.US);
    f.setTimeZone(LOG_TZ);
    return f;
  }

  private static String stampMs() {
    return fmt("yyyy-MM-dd HH:mm:ss.SSS").format(new Date());
  }

  private static String stampSec() {
    return fmt("yyyy-MM-dd HH:mm:ss Z").format(new Date());
  }

  public static String redact(String raw) {
    if (raw == null || raw.isEmpty()) return "";
    String out = raw;
    List<String> known = new ArrayList<>(SECRETS);
    known.sort((a, b) -> Integer.compare(b.length(), a.length()));
    for (String s : known) {
      if (s.length() >= 6 && out.contains(s)) out = out.replace(s, "***");
    }
    out = SK_KEY.matcher(out).replaceAll("sk-***");
    out = WB_KEY.matcher(out).replaceAll("wbpk_***");
    out = AIZA_KEY.matcher(out).replaceAll("AIza***");
    out = BEARER.matcher(out).replaceAll("$1***");
    out = QUERY_KEY.matcher(out).replaceAll("$1***");
    out = JSON_KEY.matcher(out).replaceAll("$1***$2");
    out = JWT_KEY.matcher(out).replaceAll("eyJ***");
    out = AK_KEY.matcher(out).replaceAll("***");
    out = PEM_KEY.matcher(out).replaceAll("<private-key>");
    out = EMAIL.matcher(out).replaceAll("<email>");
    out = PHONE_CN.matcher(out).replaceAll("<phone>");
    out = replacePaths(out, APP_PATH, "<app>/");
    out = replacePaths(out, SD_PATH, "<sdcard>/");
    out = FILE_URI.matcher(out).replaceAll("file://<redacted>");
    out = WIN_USER_PATH.matcher(out).replaceAll("<user-path>");
    return out;
  }

  /* 只保留最后一级文件名，抹掉包名、用户编号与中间目录层级 */
  private static String maskLeaf(String raw, String prefix) {
    String s = raw.replace('\\', '/');
    int cut = s.lastIndexOf('/');
    String leaf = cut >= 0 && cut + 1 < s.length() ? s.substring(cut + 1) : s;
    if (leaf.length() > 64) leaf = leaf.substring(0, 64) + "…";
    return prefix + leaf;
  }

  /* 上报字段长度上限：服务端字段校验不可从仓库证明，客户端先把异常超长串收住 */
  private static String clip(String s, int max) {
    if (s == null) return "";
    return s.length() > max ? s.substring(0, max) : s;
  }

  private static String replacePaths(String s, Pattern p, String prefix) {
    Matcher m = p.matcher(s);
    StringBuffer sb = new StringBuffer();
    while (m.find()) {
      m.appendReplacement(sb, Matcher.quoteReplacement(maskLeaf(m.group(), prefix)));
    }
    m.appendTail(sb);
    return sb.toString();
  }

  public static String readRaw(Context ctx) {
    synchronized (FILE_LOCK) {
      File dir = new File(ctx.getFilesDir(), DIR_NAME);
      if (!dir.isDirectory()) return "";
      String prev = readIfExists(new File(dir, PREV_FILE));
      String cur = readIfExists(new File(dir, CUR_FILE));
      return redact((prev + cur).trim());
    }
  }

  public static void clear(Context ctx) {
    synchronized (FILE_LOCK) {
      File dir = new File(ctx.getFilesDir(), DIR_NAME);
      new File(dir, PREV_FILE).delete();
      new File(dir, CUR_FILE).delete();
    }
  }

  public static int countErrors(Context ctx) {
    String raw = readRaw(ctx);
    if (raw.isEmpty()) return 0;
    int n = 0;
    for (String line : raw.split("\n")) {
      if (line.contains(" [ERROR] ") || line.contains(" [CRASH] ")) n++;
    }
    return n;
  }

  /* 最新在前，最多 150 条。堆栈行不单独成条，省得列表被刷屏。 */
  public static String entriesJson(Context ctx, int limit) {
    String raw = readRaw(ctx);
    JSONArray arr = new JSONArray();
    if (raw.isEmpty()) return arr.toString();
    List<JSONObject> items = new ArrayList<>();
    for (String line : raw.split("\n")) {
      Matcher m = ENTRY.matcher(line);
      if (!m.matches()) continue;
      try {
        JSONObject o = new JSONObject();
        o.put("t", m.group(1).substring(11, 19));
        o.put("d", m.group(1).substring(0, 10));
        o.put("lv", m.group(2));
        o.put("tag", m.group(3).trim());
        o.put("msg", m.group(4));
        items.add(o);
      } catch (Exception ignore) {
      }
    }
    /* 跨 JS 桥一次最多回传 500 条，避免超大 limit 把日志整包撑进 WebView */
    int from = Math.max(0, items.size() - Math.min(500, Math.max(1, limit)));
    for (int i = items.size() - 1; i >= from; i--) arr.put(items.get(i));
    return arr.toString();
  }

  /* 反馈用的环境摘要。字段顺序固定，贴进 Issue 里好读。 */
  public static String envHeader(Context ctx) {
    StringBuilder sb = new StringBuilder();
    sb.append("=== Wow 画质提升 诊断信息 ===\n");
    sb.append("导出时间: ").append(stampSec()).append('\n');
    sb.append("应用版本: ").append(versionName(ctx)).append(" (").append(versionCode(ctx)).append(")\n");
    sb.append("包名: ").append(ctx.getPackageName()).append('\n');
    try {
      PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
      SimpleDateFormat f = fmt("yyyy-MM-dd HH:mm");
      sb.append("安装时间: ").append(f.format(new Date(pi.firstInstallTime))).append('\n');
      sb.append("更新时间: ").append(f.format(new Date(pi.lastUpdateTime))).append('\n');
    } catch (Exception ignore) {
    }
    sb.append("设备型号: ").append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
        .append(" (").append(Build.DEVICE).append(")\n");
    sb.append("系统版本: Android ").append(Build.VERSION.RELEASE)
        .append(" (SDK ").append(Build.VERSION.SDK_INT).append(")\n");
    String cos = colorOsVersion();
    if (!cos.isEmpty()) sb.append("ColorOS: ").append(cos).append('\n');
    sb.append("ABI: ").append(Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "?").append('\n');
    try {
      DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
      sb.append("屏幕: ").append(dm.widthPixels).append('x').append(dm.heightPixels)
          .append(" @").append(dm.density).append('\n');
    } catch (Throwable ignore) {
    }
    try {
      ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
      ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
      if (am != null) {
        am.getMemoryInfo(mi);
        sb.append("内存: 总 ").append(mi.totalMem / 1048576).append(" MB / 可用 ")
            .append(mi.availMem / 1048576).append(" MB\n");
      }
    } catch (Throwable ignore) {
    }
    try {
      PackageInfo wv = WebView.getCurrentWebViewPackage();
      if (wv != null) sb.append("WebView: ").append(wv.packageName).append(' ')
          .append(wv.versionName).append('\n');
    } catch (Throwable ignore) {
    }
    SharedPreferences p = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE);
    boolean dark = (ctx.getResources().getConfiguration().uiMode
        & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
        == android.content.res.Configuration.UI_MODE_NIGHT_YES;
    sb.append("设置: 深色=").append(dark ? "开" : "关")
        .append(" / 通知栏进度=").append(p.getBoolean("notify_progress", false) ? "开" : "关")
        .append(" / 锁屏保活=").append(p.getBoolean("keep_awake", false) ? "开" : "关")
        .append(" / 自动检查更新=").append(p.getBoolean(K_AUTO, true) ? "开" : "关")
        .append(" / 清除旧版安装包=").append(p.getBoolean(K_CLEAN_APK, true) ? "开" : "关")
        .append(" / 异常自动上报=").append(autoReport(ctx) ? "开" : "关")
        .append('\n');
    String dir = p.getString("save_dir", "");
    sb.append("保存目录: ").append(dir == null || dir.isEmpty() ? "Download/Wow画质提升" : "自定义目录").append('\n');
    sb.append("================================");
    return sb.toString();
  }

  /* 页面经 JS 桥传来的运行参数只用于诊断报告与反馈，先限长再脱敏，
     防止异常超长字符串在 redact 的多次全串替换、报告导出或分享时放大内存开销 */
  private static String safeExtra(String extra) {
    if (extra == null) return "";
    String s = extra.trim();
    return s.length() > 4096 ? s.substring(0, 4096) : s;
  }

  /* 完整报告 = 环境摘要 + 日志正文。extra 是页面传来的性能参数，附在最后。 */
  public static String buildReport(Context ctx, String extra) {
    String header = envHeader(ctx);
    String raw = readRaw(ctx);
    StringBuilder sb = new StringBuilder();
    sb.append(header).append("\n\n");
    sb.append(raw.isEmpty() ? "（当前暂无错误或运行日志记录）" : raw).append('\n');
    String ex = safeExtra(extra);
    if (!ex.isEmpty()) {
      sb.append("\n[运行参数]\n").append(redact(ex)).append('\n');
    }
    return sb.toString();
  }

  /* 反馈 URL 硬上限：浏览器 / 系统 Intent / GitHub 对 GET query 都有长度限制，
     中文经 URLEncoder 会膨胀到 9 字符/字，必须按编码后长度控预算 */
  private static final int FEEDBACK_URL_MAX = 7800;

  /* 按 Unicode 码点边界逐字编码，超预算即停，不会切在半个中文或代理对上 */
  private static String encodeWithin(String s, int budget) throws IOException {
    StringBuilder out = new StringBuilder();
    int used = 0;
    for (int i = 0; i < s.length();) {
      int cp = s.codePointAt(i);
      String enc = URLEncoder.encode(new String(Character.toChars(cp)), "UTF-8");
      if (used + enc.length() > budget) break;
      out.append(enc);
      used += enc.length();
      i += Character.charCount(cp);
    }
    return out.toString();
  }

  /* GitHub Issue 预填：问题描述 / 复现步骤 / 环境信息 / 最近异常摘要。
     按「完整 → 去异常摘要 → 按预算截断」逐级降级，保证 URL 不超上限、不被截断报错。 */
  public static String feedbackUrl(Context ctx, String extra) {
    String raw = readRaw(ctx);
    List<String> alerts = new ArrayList<>();
    for (String line : raw.split("\n")) {
      if (line.startsWith("  ")) continue;
      if (line.contains("[ERROR]") || line.contains("[CRASH]") || line.contains("[WARN]")) {
        alerts.add(line);
      }
    }
    int from = Math.max(0, alerts.size() - 12);
    StringBuilder tail = new StringBuilder();
    for (int i = from; i < alerts.size(); i++) tail.append(alerts.get(i)).append('\n');
    String env = envHeader(ctx);
    String ex = safeExtra(extra);
    /* 完整报告允许 4096 字符的运行参数；URL 场景留 1200 给正文与异常摘要 */
    if (ex.length() > 1200) ex = ex.substring(0, 1200);
    if (!ex.isEmpty()) env += "\n运行参数: " + redact(ex);

    String base = "### 问题描述\n"
        + "（请在此简要描述遇到的问题或异常现象）\n\n"
        + "### 复现步骤\n"
        + "1. \n"
        + "2. \n\n"
        + "### 环境信息\n"
        + "```text\n" + env + "\n```\n";
    String tailBlock = "";
    if (tail.length() > 0) {
      String t = tail.toString();
      if (t.length() > 1200) t = t.substring(t.length() - 1200);
      tailBlock = "\n### 最近异常摘要（已自动脱敏）\n```text\n" + t + "```\n";
    }
    String urlBase = REPO_URL + "/issues/new?body=";
    int budget = FEEDBACK_URL_MAX - urlBase.length();
    try {
      String full = base + tailBlock;
      if (URLEncoder.encode(full, "UTF-8").length() <= budget) {
        return urlBase + URLEncoder.encode(full, "UTF-8");
      }
      if (URLEncoder.encode(base, "UTF-8").length() <= budget) {
        return urlBase + URLEncoder.encode(base, "UTF-8");
      }
      return urlBase + encodeWithin(base, budget);
    } catch (Exception e) {
      return REPO_URL + "/issues/new";
    }
  }

  /* 保存到系统「下载」。API 29 起走 MediaStore，更早的版本落到应用外部下载目录。 */
  public static String saveReport(Context ctx, String text) throws IOException {
    String name = "WowUpscale-diag-"
        + fmt("yyyyMMdd-HHmmss").format(new Date()) + ".txt";
    byte[] bytes = text.getBytes(java.nio.charset.StandardCharsets.UTF_8);
    if (Build.VERSION.SDK_INT >= 29) {
      ContentValues cv = new ContentValues();
      cv.put(MediaStore.Downloads.DISPLAY_NAME, name);
      cv.put(MediaStore.Downloads.MIME_TYPE, "text/plain");
      cv.put(MediaStore.Downloads.IS_PENDING, 1);
      Uri uri = ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
      if (uri == null) throw new IOException(L10n.t(ctx, "err_export_no_perm"));
      OutputStream os = null;
      boolean ok = false;
      try {
        os = ctx.getContentResolver().openOutputStream(uri);
        if (os == null) throw new IOException(L10n.t(ctx, "err_dl_write_fail"));
        os.write(bytes);
        os.flush();
        ok = true;
      } finally {
        if (os != null) try { os.close(); } catch (IOException ignore) {}
        /* 先关流再删 pending 空条目，不然文档还被持有会删不掉 */
        if (!ok) {
          try { ctx.getContentResolver().delete(uri, null, null); } catch (Throwable ignore) {}
        }
      }
      cv.clear();
      cv.put(MediaStore.Downloads.IS_PENDING, 0);
      try {
        ctx.getContentResolver().update(uri, cv, null, null);
      } catch (Throwable e) {
        /* 发布失败会把文件留在 IS_PENDING=1 的不可见状态，删掉并如实报错 */
        try { ctx.getContentResolver().delete(uri, null, null); } catch (Throwable ignore) {}
        throw new IOException(L10n.t(ctx, "err_export_publish", "msg", e.getMessage()));
      }
      return L10n.t(ctx, "msg_saved_to_download", "name", name);
    }
    File dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
    if (dir == null) throw new IOException(L10n.t(ctx, "err_no_writable_dir"));
    if (!dir.exists() && !dir.mkdirs()) throw new IOException(L10n.t(ctx, "err_export_mkdir"));
    try (FileOutputStream fo = new FileOutputStream(new File(dir, name))) {
      fo.write(bytes);
    }
    return L10n.t(ctx, "msg_saved_to_download", "name", name);
  }

  /* 分享用：报告写到 cache/shared_logs，经 FileProvider 换成 content://。
     每次先清空目录，避免旧报告越堆越多。 */
  public static Intent shareIntent(Context ctx, String text) throws IOException {
    File dir = new File(ctx.getCacheDir(), "shared_logs");
    if (!dir.exists() && !dir.mkdirs()) throw new IOException(L10n.t(ctx, "err_share_mkdir"));
    File[] old = dir.listFiles();
    if (old != null) for (File f : old) f.delete();
    String name = "WowUpscale-diag-"
        + fmt("yyyyMMdd-HHmmss").format(new Date()) + ".txt";
    File file = new File(dir, name);
    try (FileOutputStream fo = new FileOutputStream(file)) {
      fo.write(text.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }
    Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", file);
    Intent send = new Intent(Intent.ACTION_SEND);
    send.setType("text/plain");
    send.putExtra(Intent.EXTRA_STREAM, uri);
    send.putExtra(Intent.EXTRA_SUBJECT, L10n.t(ctx, "share_diag_subject"));
    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
    /* 只给 EXTRA_STREAM 不够：部分接收方（微信等）读的是 ClipData，
       拿不到 uri 就发出去一个空文件 */
    send.setClipData(new android.content.ClipData("diag", new String[]{"text/plain"}, new android.content.ClipData.Item(uri)));
    send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
    Intent chooser = Intent.createChooser(send, L10n.t(ctx, "share_diag_title"));
    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    return chooser;
  }

  public static boolean autoCheck(Context ctx) {
    return ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getBoolean(K_AUTO, true);
  }

  public static void setAutoCheck(Context ctx, boolean on) {
    ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putBoolean(K_AUTO, on).apply();
  }

  /* 异常自动上报开关。默认开，用户可在设置页关闭 */
  public static boolean autoReport(Context ctx) {
    return ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getBoolean(K_REPORT, true);
  }

  public static void setAutoReport(Context ctx, boolean on) {
    ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putBoolean(K_REPORT, on).apply();
  }

  /* ERROR / CRASH 落盘后调用。每条只报一次，每进程有预算上限；
     网络失败静默返回，不写日志（写日志又会触发上报，成死循环）。 */
  /* 弱网退避状态：失败次数与下次允许上报时间都落本机 SharedPreferences，
     进程重启后依然生效，避免断网期间每次冷启动都连着卡 4 秒超时。 */
  private static boolean inReportBackoff(Context ctx) {
    try {
      return System.currentTimeMillis() < ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE)
          .getLong(K_REPORT_BACKOFF_UNTIL, 0L);
    } catch (Throwable e) {
      return false;
    }
  }

  private static void noteReportFailure(Context ctx) {
    try {
      SharedPreferences p = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE);
      int streak = Math.min(6, p.getInt(K_REPORT_FAIL_STREAK, 0) + 1);
      long delay = Math.min(REPORT_BACKOFF_MAX_MS, REPORT_BACKOFF_BASE_MS << (streak - 1));
      p.edit().putInt(K_REPORT_FAIL_STREAK, streak)
          .putLong(K_REPORT_BACKOFF_UNTIL, System.currentTimeMillis() + delay).apply();
    } catch (Throwable ignore) {
    }
  }

  private static void resetReportBackoff(Context ctx) {
    try {
      ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit()
          .putInt(K_REPORT_FAIL_STREAK, 0)
          .putLong(K_REPORT_BACKOFF_UNTIL, 0L).apply();
    } catch (Throwable ignore) {
    }
  }

  private static void reportAsync(Context ctx, String level, String tag, String msg, String ts) {
    if (ctx == null || msg == null || msg.isEmpty()) return;
    if (!autoReport(ctx) || inReportBackoff(ctx)) return;
    String sig = level + "|" + tag + "|" + msg;
    if (!REPORTED.add(sig)) return;
    if (REPORT_BUDGET.decrementAndGet() < 0) return;
    try {
      REPORTER.execute(() -> {
        if (postReport(ctx, level, tag, msg, ts)) markReported(ctx, ts);
      });
    } catch (Throwable ignore) {
    }
  }

  /* 上次进程里产生、但没来得及报出去的异常，启动时补报最近几条。
     只补报最近 2 小时的日志：更旧的日志属于旧版本，补报时却会带上当前
     versionCode，导致已修复的问题在升级后被误判为「新版本复现」而顶开
     （#6、#30 就是这么来的）。断网时第一条就会失败，直接停手，不等超时。 */
  private static void flushPending(Context ctx) {
    if (ctx == null || !autoReport(ctx) || inReportBackoff(ctx)) return;
    if (REPORT_KEY == null || REPORT_KEY.isEmpty()) return;
    String raw = readRaw(ctx);
    if (raw.isEmpty()) return;
    SharedPreferences p = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE);
    String last = p.getString(K_REPORT_TS, "");
    if (last == null) last = "";
    long cutoff = System.currentTimeMillis() - PENDING_MAX_AGE_MS;
    SimpleDateFormat fmt = fmt("yyyy-MM-dd HH:mm:ss.SSS");
    List<String[]> pending = new ArrayList<>();
    for (String line : raw.split("\n")) {
      Matcher m = ENTRY.matcher(line);
      if (!m.matches()) continue;
      String lv = m.group(2);
      if (!"ERROR".equals(lv) && !"CRASH".equals(lv)) continue;
      String ts = m.group(1);
      if (ts.compareTo(last) <= 0) continue;
      try {
        if (fmt.parse(ts).getTime() < cutoff) continue;
      } catch (Exception ignore) {
        continue;
      }
      String msg = m.group(4);
      if (msg == null || msg.trim().isEmpty()) continue;
      pending.add(new String[]{ts, lv, m.group(3).trim(), msg});
    }
    int from = Math.max(0, pending.size() - REPORT_MAX_PER_RUN);
    for (int i = from; i < pending.size(); i++) {
      if (inReportBackoff(ctx)) break;
      String[] it = pending.get(i);
      if (!postReport(ctx, it[1], it[2], it[3], it[0])) break;
      markReported(ctx, it[0]);
    }
  }

  private static void markReported(Context ctx, String ts) {
    if (ctx == null || ts == null || ts.isEmpty()) return;
    SharedPreferences p = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE);
    String old = p.getString(K_REPORT_TS, "");
    if (old == null) old = "";
    if (ts.compareTo(old) > 0) p.edit().putString(K_REPORT_TS, ts).apply();
  }

  /* 发一条脱敏摘要。成功返回 true；任何失败都静默返回 false。 */
  private static boolean postReport(Context ctx, String level, String tag, String msg, String ts) {
    if (REPORT_KEY == null || REPORT_KEY.isEmpty()) return false;
    HttpURLConnection conn = null;
    try {
      JSONObject o = new JSONObject();
      o.put("app", "wow-upscale");
      o.put("ver", versionName(ctx));
      o.put("vc", versionCode(ctx));
      o.put("level", level);
      o.put("tag", redact(clip(tag == null ? "-" : tag, 64)));
      o.put("ts", clip(ts == null ? "" : ts, 40));
      String body = redact(msg == null ? "" : msg.trim());
      if (body.length() > 2000) body = body.substring(0, 2000);
      if (body.isEmpty()) return false;
      o.put("msg", body);
      /* 机型/系统/标签同样可能夹带凭据（如定制 ROM 或异常标签），
         自动上报会开成公开 Issue，统一先限长再脱敏 */
      o.put("model", redact(clip((Build.MANUFACTURER + " " + Build.MODEL).trim(), 120)));
      o.put("os", redact(clip("Android " + Build.VERSION.RELEASE + " (SDK " + Build.VERSION.SDK_INT + ")", 80)));
      String cos = colorOsVersion();
      if (!cos.isEmpty()) o.put("cos", redact(clip(cos, 64)));
      byte[] bytes = o.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
      conn = (HttpURLConnection) new URL(REPORT_URL).openConnection();
      conn.setConnectTimeout(REPORT_TIMEOUT_MS);
      conn.setReadTimeout(REPORT_TIMEOUT_MS);
      conn.setRequestMethod("POST");
      /* 固定上报地址无需重定向；关掉自动跟随，避免 3xx 时把 x-wb-webapp-access-key
         一并带到非预期目标（HttpURLConnection 同协议重定向会保留自定义请求头） */
      conn.setInstanceFollowRedirects(false);
      conn.setDoOutput(true);
      conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
      conn.setRequestProperty("User-Agent", "WowUpscale/" + versionName(ctx));
      conn.setRequestProperty("x-wb-webapp-access-key", REPORT_KEY);
      conn.setRequestProperty("Origin", REPORT_ORIGIN);
      conn.setRequestProperty("Prefer", "return=minimal");
      try (OutputStream os = conn.getOutputStream()) {
        os.write(bytes);
      }
      int code = conn.getResponseCode();
      if (code >= 200 && code < 300) {
        resetReportBackoff(ctx);
        return true;
      }
      noteReportFailure(ctx);
      return false;
    } catch (Throwable ignore) {
      noteReportFailure(ctx);
      return false;
    } finally {
      if (conn != null) {
        try { conn.disconnect(); } catch (Throwable ignore) {}
      }
    }
  }

  /* 装完新版后是否自动清掉 cache 里旧的安装包。默认开 */
  public static boolean autoCleanApk(Context ctx) {
    return ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getBoolean(K_CLEAN_APK, true);
  }

  public static void setAutoCleanApk(Context ctx, boolean on) {
    ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit().putBoolean(K_CLEAN_APK, on).apply();
  }

  private static String readIfExists(File f) {
    if (!f.isFile()) return "";
    /* 写盘受 MAX_FILE_BYTES 滚动约束，这里再留一道读取上限兜底 */
    if (f.length() > MAX_FILE_BYTES * 4) return "";
    try (FileInputStream in = new FileInputStream(f)) {
      ByteArrayOutputStream bo = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
      return new String(bo.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);
    } catch (Throwable e) {
      return "";
    }
  }

  private static String versionName(Context ctx) {
    try {
      return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
    } catch (Exception e) {
      return "?";
    }
  }

  private static long versionCode(Context ctx) {
    try {
      PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
      return Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
    } catch (Exception e) {
      return 0;
    }
  }

  /* ColorOS 版本各代属性名不一样，按新到旧挨个试，取第一个有值的。 */
  private static String colorOsVersion() {
    String[] keys = {
        "ro.build.version.oplusrom.display",
        "ro.build.version.oplusrom",
        "ro.build.version.opporom",
        "ro.oppo.version"
    };
    for (String k : keys) {
      String v = prop(k);
      if (v != null && !v.isEmpty()) return v;
    }
    return "";
  }

  private static String prop(String key) {
    try {
      Class<?> c = Class.forName("android.os.SystemProperties");
      Method get = c.getMethod("get", String.class);
      Object v = get.invoke(null, key);
      return v == null ? "" : String.valueOf(v);
    } catch (Throwable e) {
      return "";
    }
  }
}
