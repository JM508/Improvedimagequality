package com.wow.upscale;

import android.content.Context;
import android.widget.Toast;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/* 原生层用户可见提示的十一语运行时。
   字典由 build/appbundle.js 从 build/native-i18n-data.js 生成到 assets/l10n_native.json，
   语言代码与别名和前端 build/i18n-data.js 完全一致。

   语言来源与页面同步：SharedPreferences("wow_settings") 里 js_settings_backup
   JSON 的 "wow.upscale.lang"；"follow" 或缺失时按系统 Locale + 别名映射。
   每次取提示时读偏好，用户在页面里切完语言，下一条 Toast 立刻换语言。

   诊断日志正文、Issue 正文、写盘日志不走这里：它们是给开发者看的，
   且 diag-sync.mjs 的去重指纹依赖原文稳定。 */
final class L10n {
  private static final String ASSET = "l10n_native.json";
  private static final String PREF = "wow_settings";
  private static final String KEY_JS = "js_settings_backup";
  private static final String KEY_LANG = "wow.upscale.lang";

  private static volatile JSONObject data;
  private static volatile boolean loaded;
  private static Context appCtx;

  private L10n() {}

  /* 在 Activity.onCreate 早期调用，供静态下载/校验方法直接取文案 */
  static void init(Context ctx) {
    appCtx = ctx.getApplicationContext();
  }

  private static synchronized JSONObject dict(Context ctx) {
    if (loaded) return data;
    loaded = true;
    try {
      InputStream in = ctx.getAssets().open(ASSET);
      ByteArrayOutputStream bos = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
      in.close();
      data = new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
    } catch (Throwable ignore) {
      data = null;
    }
    return data;
  }

  private static String langOf(Context ctx, JSONObject root) {
    String pref = "";
    try {
      String raw = ctx.getSharedPreferences(PREF, Context.MODE_PRIVATE).getString(KEY_JS, "");
      if (raw != null && !raw.isEmpty()) pref = new JSONObject(raw).optString(KEY_LANG, "");
    } catch (Throwable ignore) {
    }
    JSONObject alias = root.optJSONObject("alias");
    JSONObject dict = root.optJSONObject("dict");
    String tag = pref;
    if (tag == null || tag.isEmpty() || "follow".equals(tag)) {
      try {
        Locale loc = ctx.getResources().getConfiguration().locale;
        if (loc == null) loc = Locale.getDefault();
        tag = loc.toLanguageTag();
      } catch (Throwable ignore) {
        tag = "zh-CN";
      }
    }
    String norm = tag.toLowerCase(Locale.US).replace('_', '-');
    String mapped = alias == null ? "" : alias.optString(norm, "");
    if (mapped.isEmpty()) {
      int dash = norm.indexOf('-');
      String base = dash > 0 ? norm.substring(0, dash) : norm;
      mapped = alias == null ? "" : alias.optString(base, "");
    }
    if (mapped.isEmpty() || (dict != null && !dict.has(mapped))) mapped = "zh-CN";
    return mapped;
  }

  /* t(ctx, "toast_picker_fail", "msg", e.getMessage())：
     占位符成对传入，键名与中文原文一一对应，便于门禁静态核对。 */
  static String t(String key, Object... vars) {
    return t(appCtx, key, vars);
  }

  static String t(Context ctx, String key, Object... vars) {
    if (ctx == null) return "";
    JSONObject root = dict(ctx);
    if (root == null) return "";
    JSONObject dict = root.optJSONObject("dict");
    if (dict == null) return "";
    JSONObject zh = dict.optJSONObject("zh-CN");
    JSONObject cur = dict.optJSONObject(langOf(ctx, root));
    String s = cur == null ? null : cur.optString(key, null);
    if (s == null) s = zh == null ? key : zh.optString(key, key);
    if (vars != null && vars.length >= 2 && s != null) {
      for (int i = 0; i + 1 < vars.length; i += 2) {
        if (vars[i] != null && vars[i + 1] != null) {
          s = s.replace("{" + vars[i] + "}", String.valueOf(vars[i + 1]));
        }
      }
    }
    return s == null ? "" : s;
  }

  static void toast(Context ctx, int duration, String key, Object... vars) {
    Toast.makeText(ctx, t(ctx, key, vars), duration).show();
  }
}
