/* 代码回归门禁：四类长期风险的全量断言 + 语法/凭据/桥/生成物一致性。
   四类：A 异步回调代际、B 流与 URI 关闭顺序、C 输入与响应体上限、D 内联 JSON 与转义。
   无第三方依赖，Node 20+ 直接运行：node scripts/check-code.mjs */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "wow-check-"));
let pass = 0;
const fails = [];

function ok(name, cond) {
  if (cond) pass++;
  else fails.push(name);
}
function eq(name, a, b) {
  ok(name, Object.is(a, b));
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
}
function has(name, rel, needles) {
  const s = read(rel);
  ok(name, needles.every((n) => s.includes(n)));
}
function tracked() {
  /* CI 默认 core.quotepath=true，会把中文路径转成带引号的八进制转义；
     强制原始路径 + NUL 分隔，避免路径被误当成字面文件名。 */
  return execFileSync("git", ["-c", "core.quotepath=false", "ls-files", "-z"], {
    cwd: ROOT, encoding: "utf8",
  }).split("\0").filter(Boolean);
}

const files = tracked();
const textFiles = files.filter((f) => !/\.(png|jpg|jpeg|wasm|bin|param|so|onnx)$/i.test(f));

/* 0. 语法：JS/MJS、JSON、工作流 */
let jsOk = 0, jsBad = 0;
for (const f of files.filter((f) => /\.(js|mjs)$/.test(f))) {
  try {
    execFileSync(process.execPath, ["--check", path.join(ROOT, f)], { stdio: "pipe" });
    jsOk++;
  } catch (e) {
    jsBad++;
    fails.push(`语法 ${f}: ${String(e.stderr || e).slice(0, 160)}`);
  }
}
ok(`JS/MJS 语法 ${jsOk} 个通过、${jsBad} 个失败`, jsBad === 0);
for (const f of files.filter((f) => f.endsWith(".json"))) {
  try { JSON.parse(read(f)); ok(`JSON ${f}`, true); }
  catch { ok(`JSON ${f}`, false); }
}
has("工作流使用 Secrets 且权限最小", ".github/workflows/diag-issues.yml",
  ["secrets.DIAG_KEY", "issues: write", "contents: read"]);

/* 1. 凭据零残留 */
const CRED = /wbpk_[A-Za-z0-9_\-]{10,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_\-]{30,}|\bBearer\s+[A-Za-z0-9_\-\.]{20,}/i;
const credHits = textFiles.filter((f) => CRED.test(read(f)));
ok("凭据扫描 0 命中", credHits.length === 0);
if (credHits.length) console.error("  命中文件:", credHits.join(", "));

/* 2. JS 桥映射 */
const java = read("android-app/app/src/main/java/com/wow/upscale/MainActivity.java");
const diag = read("android-app/app/src/main/java/com/wow/upscale/Diag.java");
const sync = read("scripts/diag-sync.mjs");
const desk = read("desktop/main.js");
const bundle = read("build/appbundle.js");
const tools = read("_appsrc/tools.js");
const toolsGen = read("android-app/app/src/main/assets/tools.js");
const iface = new Set([...java.matchAll(/@JavascriptInterface\s+(?:public\s+)?[\w<>\[\],\s]+\s+(\w+)\s*\(/g)].map((m) => m[1]));
const allJs = textFiles.filter((f) => /\.(js|mjs|html)$/.test(f)).map(read).join("\n");
const called = new Set([
  ...[...allJs.matchAll(/(?:window\.)?WowNative\.(\w+)/g)].map((m) => m[1]),
  ...[...allJs.matchAll(/\bnative\(\s*["'](\w+)["']/g)].map((m) => m[1]),
]);
const missing = [...called].filter((k) => !iface.has(k));
ok(`JS 桥 ${iface.size} 声明 / ${called.size} 调用零缺失`, missing.length === 0);
if (missing.length) console.error("  缺失:", missing.join(", "));
const unused = [...iface].filter((k) => !called.has(k));
ok("Java 桥声明全部被前端实际调用（无预留死方法）", unused.length === 0);
if (unused.length) console.error("  未调用:", unused.join(", "));

/* 3. 类别 A：异步回调代际 */
has("A1 选图序号防旧图覆盖", "_appsrc/tools.js",
  ["state.pickSeq++", "if (seq !== state.pickSeq) { try { bmp.close(); } catch (e) {} return; }"]);
has("A2 画布代际与 toBlob 回调校验", "_appsrc/tools.js",
  ["state.drawSeq = (state.drawSeq || 0) + 1;", "if (seq !== state.drawSeq) return;",
   "if (seq !== state.drawSeq || !hc || !hc.width) return;"]);
has("A3 取消后不画旧结果（原生 + wasm）", "_appsrc/tools.js",
  ['var ce = new Error("cancelled"); ce.cancelled = true; reject(ce);',
   'var ce = new Error("cancelled"); ce.cancelled = true; throw ce;']);
has("A4 更新复位定时器与返回栈代际", "build/appbundle.js",
  ["if (up.seq !== seq || up.phase !== \"done\") return;", "if (skipPop > 0) { skipPop--; return; }"]);
has("A5 原生线程销毁与重建节流", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["if (destroyed || web == null) return;", "if (now - lastRebuildMs > 5000)"]);
has("A6 生成 tools.js 与源一致", "android-app/app/src/main/assets/tools.js",
  ["if (seq !== state.drawSeq || !hc || !hc.width) return;"]);

/* 4. 类别 B：流与 URI 关闭顺序 */
has("B1 所有失败路径先关流再删空 URI", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["if (!ok && created != null) {", "if (!ok && createdFile != null) createdFile.delete();",
   "if (!ok) f.delete();"]);
has("B2 Diag 发布失败清理与先关流", "android-app/app/src/main/java/com/wow/upscale/Diag.java",
  ["if (!ok) {\n          try { ctx.getContentResolver().delete(uri, null, null); }",
   "err_export_publish"]);
has("B3 历史索引原子写与子进程取消", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  [".index.json.tmp", "if (!ncnnBusy && ncnnProc == null) return \"idle\";",
   "bridge.destroyed = true;", "bridge.ncnnCancel();"]);

/* 5. 类别 C：输入与响应体上限 */
has("C1 桥接输入与历史读取上限", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["dataUrl.length() > 40 * 1024 * 1024", "dataUrl.length() > 40 * 1024 * 1024",
   "f.length() > 64L * 1024 * 1024", "历史索引超过 2 MB 上限", "json.length() > 16 * 1024"]);
has("C2 更新清单、下载与保存上限", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["err_manifest_too_big", "err_download_overflow", "err_download_incomplete"]);
has("C3 诊断日志与上报上限", "android-app/app/src/main/java/com/wow/upscale/Diag.java",
  ["msg.length() > 8000", "ln.length() > 2000", "body.length() > 2000", "MAX_FILE_BYTES * 4"]);
has("C4 前端文件大小与画布面积上限", "_appsrc/tools.js",
  ["var MAX_FILE_MB = 20;", "var MAX_SIDE = 16384, MAX_AREA = 64 * 1024 * 1024;"]);
ok("C5 所有 HTTP 请求均设超时",
  (java.match(/setConnectTimeout\(/g) || []).length >= 3
  && (java.match(/setReadTimeout\(/g) || []).length >= 3
  && (sync.match(/AbortSignal\.timeout\(20000\)/g) || []).length === 2);

/* 6. 类别 D：内联 JSON 与转义 */
has("D1 内联 i18n JSON 转义", "build/appbundle.js",
  [String.raw`return JSON.stringify(obj).replace(/[<>\u2028\u2029]/g, (c) =>`,
   "inlineJson(I18N)", "inlineJson(LANG_ALIAS)"]);
ok("D1b 内联字典用回调替换防 $& 展开",
  /\.replace\("__I18N_DICT__",\s*\(\)\s*=>\s*inlineJson\(I18N\)\)/.test(bundle)
  && /\.replace\("__I18N_ALIAS__",\s*\(\)\s*=>\s*inlineJson\(LANG_ALIAS\)\)/.test(bundle));
has("D2 JS 桥事件转义行终止符", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ['0x2028', '0x2029', '"https".equalsIgnoreCase(scheme)',
   '"https".equalsIgnoreCase(u.getScheme())', "Content-Security-Policy",
   "safeFileName", "HOST_AUTHORITY", "registerSecrets"]);
ok("D2b 下载白名单覆盖 GitHub Release 302 目标",
  (java.match(/private static final String\[\] UPDATE_HOSTS = \{[\s\S]*?\};/) || [""])[0]
    .includes("release-assets.githubusercontent.com"));
has("D3 议题注入防护与禁 3xx", "scripts/diag-sync.mjs",
  ["safeFence", "safeCell", "safeAtom", 'redirect: "error"']);
has("D3 诊断时间戳固定 UTC+8", "android-app/app/src/main/java/com/wow/upscale/Diag.java",
  ["Asia/Shanghai"]);
has("D4 桌面 CSP 与文件流错误保护", "desktop/main.js",
  ["Content-Security-Policy", 'fs.createReadStream(file).on("error"']);

/* D5 inlineJson 行为验证（含 </script>、$&、U+2028/U+2029） */
const m = bundle.match(/function inlineJson\(obj\) \{[\s\S]*?\n\}/);
ok("D5 inlineJson 函数可解析", !!m);
if (m) {
  const inlineJson = new Function(`return (${m[0]})`)();
  const out = inlineJson({ a: "</script><!-- $&", b: "x\u2028y\u2029z" });
  ok("D5 内联 JSON 转义行为",
    !out.includes("</script>") && !out.includes("\u2028") && !out.includes("\u2029")
    && out.includes("$&") && out.includes("\\u003c/script\\u003e"));
}

/* 7. 多语言与 localizeTools 生成一致性 */
const { I18N, LANG_ALIAS } = requireUncached(path.join(ROOT, "build/i18n-data.js"));
const langs = Object.keys(I18N);
ok("十一语齐备", langs.length === 11);
const keyCounts = langs.map((l) => Object.keys(I18N[l]).length);
ok(`十一语键数一致 (${keyCounts.join("/")})`, new Set(keyCounts).size === 1);
ok("LANG_ALIAS 覆盖十一语", langs.every((l) => Object.values(LANG_ALIAS).includes(l)));
const { localizeTools } = requireUncached(path.join(ROOT, "build/localize-tools.js"));
let localized = "";
try { localized = localizeTools(tools); } catch (e) { fails.push("localizeTools: " + e.message); }
ok("生成 tools.js 与源逐字节一致", localized === toolsGen);

/* 8. 类别 E：缓存统计与清理口径一致、旧包清理覆盖同版本残留与残包 */
ok("E1 清缓存与统计口径一致，仅保护待安装/下载中的包",
  java.includes('pruneUpdateDir(new File(getCacheDir(), "update"))')
  && java.includes("private boolean isProtectedApk(File f)")
  && java.includes("downloadingApk != null")
  && java.includes("activeInstallPath != null"));
ok("E2 清旧包覆盖同版本残留与不可解析残包",
  java.includes("return pruneOldApks(true).toString();")
  && java.includes("if (code == local && !includeSame) continue;")
  && !java.includes("if (code < 0 || code >= local) continue;"));
ok("E3 清旧包无残留时给出十一语提示",
  bundle.includes('tr("toast_no_apk")')
  && langs.every((l) => typeof I18N[l].toast_no_apk === "string"));
ok("E4 性能设置对象不被推理脚本覆盖",
  tools.includes("window.__wowPerfDiag = function ()")
  && !/window\.__wowPerf\s*=/.test(tools)
  && !/window\.__wowPerf\s*=/.test(toolsGen)
  && bundle.includes("window.__wowPerf = perf;")
  && bundle.includes("window.__wowPerfDiag"));
ok("E5 确认弹窗文案全走字典",
  bundle.includes('confirmAsk(tr("diag_clear_title"), tr("diag_clear_msg"), tr("clear_now"), tr("clear_cancel"))')
  && bundle.includes('confirmAsk(tr("hist_clear_title"), tr("hist_clear_msg"), tr("hist_yes"), tr("hist_no"), true)')
  && bundle.includes('confirmAsk(tr("hist_del_one_title"), "", tr("delete_short"), tr("confirm_no"), true)')
  && !/confirmAsk\("/.test(bundle));

/* 8b. 类别 F：原生层用户可见提示十一语 */
const { NATIVE_I18N: ni18n } = requireUncached(path.join(ROOT, "build/native-i18n-data.js"));
const nLangs = Object.keys(ni18n);
const nKeys = Object.keys(ni18n["zh-CN"]);
const nPh = (s) => (s.match(/\{[a-z]+\}/g) || []).sort().join(",");
ok("F1 原生字典十一语齐备且键与占位符一致",
  nLangs.length === 11
  && langs.every((l) => ni18n[l] && Object.keys(ni18n[l]).length === nKeys.length
    && nKeys.every((k) => k in ni18n[l]
      && nPh(ni18n[l][k]) === nPh(ni18n["zh-CN"][k]))));
const l10nSrc = read("android-app/app/src/main/java/com/wow/upscale/L10n.java");
const nativeCode = java + "\n" + diag;
const nRefs = new Set();
for (const m of nativeCode.matchAll(/L10n\.(?:t|toast)\(/g)) {
  let i = m.index + m[0].length, d = 1, args = "";
  while (i < nativeCode.length && d > 0) {
    const c = nativeCode[i];
    if (c === "(") d++;
    if (c === ")") d--;
    if (d > 0) args += c;
    i++;
  }
  const hit = args.match(/"([a-z_]+)"/);
  /* 不管字典有没有都记下来：只在存在时才加入会让漏配的键悄悄通过 */
  if (hit) nRefs.add(hit[1]);
}
ok("F2 原生代码引用的键全部存在且没有死键",
  [...nRefs].every((k) => k in ni18n["zh-CN"])
  && nRefs.size === nKeys.length
  && nKeys.every((k) => nRefs.has(k)));
ok("F3 原生用户可见文案无硬编码中文",
  !/Toast\.makeText\([^)]*[\u4e00-\u9fa5]/.test(nativeCode)
  && !/return\s+"[^"]*[\u4e00-\u9fa5]/.test(nativeCode)
  && !/setContent(?:Title|Text)\([^)]*[\u4e00-\u9fa5]/.test(nativeCode)
  && !/createChooser\([^)]*[\u4e00-\u9fa5]/.test(nativeCode));
ok("F4 构建产出原生语言包并在启动时初始化",
  bundle.includes("l10n_native.json") && bundle.includes("NATIVE_I18N")
  && l10nSrc.includes("js_settings_backup") && java.includes("L10n.init(this)"));
ok("G1 支持开发页右上角感谢名单入口与十一语齐备",
  bundle.includes('id="st-go-thanks"') && bundle.includes(">" + I18N["zh-CN"].thanks_list + "<")
  && bundle.includes('id="st-thanks-list"') && bundle.includes("function renderThanks")
  && bundle.includes("var THANKS = ")
  && ["thanks_list", "thanks_desc", "thanks_empty"].every((k) =>
    langs.every((l) => typeof I18N[l][k] === "string" && I18N[l][k].trim().length > 0)));
const genHtml = read("android-app/app/src/main/assets/tools/upscale/index.html");
const langLabels = (genHtml.match(/var LANG_LABELS = \{[\s\S]*?\};/) || [""])[0];
ok("G2 语言页按钮与字典语言一一对应",
  new Set([...bundle.matchAll(/class="st-row st-lang-row" data-lang="([^"]+)"/g)].map((m) => m[1]))
    .size === langs.length + 1
  && langs.every((l) => bundle.includes('data-lang="' + l + '"')
    && langLabels.includes('"' + l + '":')));
const obKeys = ["ob_welcome", "ob_subtitle", "ob_ver", "ob_feat_1", "ob_feat_2", "ob_feat_3",
  "ob_repo", "ob_repo_s", "ob_prev", "ob_next", "ob_start", "ob_terms_title", "ob_terms_h1",
  "ob_terms_p1", "ob_terms_h2", "ob_terms_p2", "ob_terms_h3", "ob_terms_p3",
  "ob_ready_title", "ob_ready_sub", "ob_ready_lang", "ob_ready_theme", "ob_replay", "ob_replay_s",
  "ob_website", "ob_line1", "ob_line2", "ob_wasm_warn",
  "ob_perm_title", "ob_perm_sub", "ob_perm_notify", "ob_perm_notify_s",
  "ob_perm_awake", "ob_perm_awake_s", "ob_perm_awake_done",
  "ob_perm_storage", "ob_perm_storage_s", "ob_perm_no_storage",
  "ob_perm_on", "ob_perm_done", "ob_perm_skip", "ob_perm_web"];
ok("G3 首次启动引导页四页与十一语齐备",
  genHtml.includes('id="ob-layer"') && genHtml.includes('window.__wowOnboarding')
  && [0, 1, 2, 3].every((i) => genHtml.includes('data-ob="' + i + '"'))
  && genHtml.includes('wow.upscale.onboarded') && genHtml.includes('id="st-replay-ob"')
  && bundle.includes('"wow.upscale.onboarded"')
  && genHtml.includes('var LANGS = ' + JSON.stringify(langs))
  && obKeys.every((k) => langs.every((l) => typeof I18N[l][k] === "string" && I18N[l][k].trim().length > 0))
  && obKeys.every((k) => genHtml.includes(I18N["zh-CN"][k])));
ok("G4 首次启动引导页文案跟随系统语言",
  read("build/i18n-runtime.js").includes('localStorage.getItem(LANG_KEY) || "follow"')
  && read("build/i18n-runtime.js").includes("WowNative.getSystemLang")
  && java.includes("public String getSystemLang()")
  && genHtml.includes("applyStatic")
  && genHtml.includes('id="ob-layer"'));
ok("G5 引导页首屏图标与 launcher 原图标一致",
  genHtml.includes('<img class="ob-logo" src="data:image/png;base64,'
    + fs.readFileSync("_appsrc/ob-icon.png").toString("base64") + '"'));
ok("G6 引导页首屏网页版双线路、警告提示与右下角下一步",
  genHtml.includes('data-ob-url="https://wow-d9s.pages.dev/tools/upscale/"')
  && genHtml.includes('data-ob-url="https://wow-blog.app.workbuddy.host/tools/upscale/"')
  && genHtml.includes('class="ob-web-card"')
  && genHtml.includes('class="ob-warn"')
  && genHtml.includes('<circle cx="12" cy="12" r="9.5" fill="currentColor"/>')
  && !/\.ob-warn svg \{[^}]*#[0-9a-fA-F]{3,6}/.test(bundle)
  && genHtml.includes("function openExternal(url)")
  && /\.ob-bar \{[^}]*justify-content: flex-end;/.test(bundle));
ok("G8 引导页权限准备页复用原生通知与后台运行桥",
  genHtml.includes('data-ob="2"') && genHtml.includes('data-ob-perm="notify"')
  && genHtml.includes('data-ob-perm="awake"')
  && genHtml.includes('data-ob-state="notify"') && genHtml.includes('data-ob-state="awake"')
  && genHtml.includes('class="ob-perm-skip"')
  && genHtml.includes("画质提升只用下面这几项系统授权") && !genHtml.includes("云析")
  && genHtml.includes('native("setNotify", true)')
  && genHtml.includes('native("setKeepAwake", true)')
  && genHtml.includes("window.__wowObPerms = renderPerms")
  && genHtml.includes('if (r === "on" || r === null) renderPerms();')
  && (genHtml.match(/if \(window\.__wowObPerms\) window\.__wowObPerms\(\);/g) || []).length === 2
  && java.includes("public boolean getNotify()")
  && java.includes("public String setNotify(boolean on)")
  && java.includes("public boolean getKeepAwake()")
  && java.includes("public String setKeepAwake(boolean on)")
  && /if \(!canNotify\(\)\) \{\s*\/\*[\s\S]{0,220}?putBoolean\(K_NOTIF, false\)/.test(java)
  && java.includes('return "pending";')
  && java.includes('window.__wowKeepChanged&&window.__wowKeepChanged('));
ok("G9 设置页与引导页权限文案及状态同步",
  langs.every((l) => I18N[l].keep_s === I18N[l].ob_perm_awake_s)
  && genHtml.includes("if (keepS) keepS.textContent = tr(\"keep_s\");")
  && genHtml.includes('if (r === "pending") { keepAsk = true; return; }')
  && genHtml.includes('if (keepOn && !was) toast(tr("toast_keep_on"));'));
ok("G10 拒绝白名单提示、重放引导回调、单卡缺图保护与历史失败清理",
  genHtml.includes('var denied = !keepOn && (was || keepAsk);')
  && genHtml.includes('if (denied) toast(tr("toast_keep_denied"));')
  && genHtml.includes('if (r === "pending" && window.__wowKeepAsk) window.__wowKeepAsk();')
  && genHtml.includes('window.__wowObPerms = renderPerms;\n    render();')
  && genHtml.includes('if (supDead[0] || supDead[1]) return;')
  && java.includes("boolean ok = false;")
  && java.includes("if (!ok) histDropFiles(id);"));
ok("G11 SAF 保存成功回报、推理重入保护、通知等待系统与历史 id 防撞",
  /if \(okOut != null\) okOut\[0\] = true;\s+return msg;/.test(java)
  && java.includes("if (ncnnBusy || ncnnRunning) {")
  && java.includes('new File(dir, id + ".webp").exists()')
  && !genHtml.includes('toast(tr("toast_no_notif_perm"));')
  && genHtml.includes("由原生 onRequestPermissionsResult 按真实结果回调 __wowNotifChanged"));
/* 生成页内联脚本必须是合法 JS：模板字符串里的反斜杠会被吞掉，
   只查 build/appbundle.js 语法抓不到生成后坏掉的正则等字面量。 */
const genScripts = [...genHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
let scriptsOk = genScripts.length > 0;
for (let i = 0; scriptsOk && i < genScripts.length; i++) {
  const f = path.join(TMP, "gen-script-" + i + ".js");
  fs.writeFileSync(f, genScripts[i]);
  try { execFileSync(process.execPath, ["--check", f], { stdio: "pipe" }); }
  catch (e) { scriptsOk = false; }
}
ok("G7 生成页所有内联脚本语法合法", scriptsOk);

/* 8. diag-sync.mjs 纯函数与成功/失败路径 */
const src = sync.split("main().catch(")[0]
  + "\nexport { main, sigOf, safeFence, safeCell, safeAtom, reportTimeOf, vcOf, plausibleVc, fixedVcOf, buildBody };\n";
const testMod = path.join(TMP, "diag-sync-test.mjs");
fs.writeFileSync(testMod, src, "utf8");
process.env.DIAG_KEY = "test-key";
process.env.GITHUB_TOKEN = "test-token";
process.env.GITHUB_REPOSITORY = "JM508/Improvedimagequality";
process.env.DIAG_API = "https://example.invalid/.cloud/database/rest";
const ds = await import(pathToFileURL(testMod).href);
eq("safeCell 管道与换行", ds.safeCell("a|b\nc"), "a\\|b c");
ok("safeCell 中和客户端字段里的注释与围栏",
  !ds.safeCell("X<!-- diag-fixed-vc:999 -->", 64).includes("<!--")
  && !ds.safeCell("X```-->", 64).includes("```"));
ok("safeFence 围栏与注释中和", !ds.safeFence("```\n<!-- diag-sig:abc -->\n</details>~~~").includes("<!--"));
eq("vcOf 提取", ds.vcOf("| 应用版本 | 2.4（vc46） |"), 46);
eq("plausibleVc 正常值", ds.plausibleVc("50"), 50);
eq("plausibleVc 异常值归零", ds.plausibleVc("999999999"), 0);
eq("fixedVcOf 关闭基线标记", await ds.fixedVcOf({ body: "<!-- diag-fixed-vc:47 -->", number: 7 }), 47);
eq("reportTimeOf +08:00", new Date(ds.reportTimeOf({ ts: "2026-12-22 10:00:00.000" })).toISOString(),
  "2026-12-22T02:00:00.000Z");
ok("sigOf OOM 归一化",
  ds.sigOf({ level: "ERROR", tag: "Infer", msg: "Failed to allocate 65019064 bytes" })
  === ds.sigOf({ level: "ERROR", tag: "Infer", msg: "Failed to allocate 17034244 bytes" }));
ok("buildBody 含去重标记",
  ds.buildBody({ level: "ERROR", tag: "Update", msg: "x" }, "0123456789abcdef")
    .includes("<!-- diag-sig:0123456789abcdef -->"));

function mockFetch({ issues, comments = [], commentStatus = 200, patchStatus = 200, createStatus = 201 }) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const u = String(url);
    calls.push({ method, url: u, signal: init.signal });
    let status = 200, data = null;
    if (u.includes("/diag_reports?synced_at")) {
      /* 相对当前时间生成 +08:00 时间戳，避免测试随时间推移而语义漂移 */
      const now = new Date(Date.now() - 60 * 1000);
      const ts = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().replace("T", " ").replace("Z", "");
      data = [{ id: 1, level: "ERROR", tag: "Update", msg: "timeout", vc: 47, ver: "2.5",
        ts, created_at: now.toISOString(), model: "m", os: "o" }];
    } else if (u.includes("/issues?state=all")) data = issues;
    else if (u.includes("/labels")) status = 422;
    else if (u.includes("/issues/") && u.includes("/comments")) { status = commentStatus; data = method === "GET" ? comments : {}; }
    else if (u.includes("/issues/") && method === "PATCH") { status = patchStatus; data = {}; }
    else if (u.endsWith("/issues") && method === "POST") {
      status = createStatus;
      data = { number: 99, state: "open", body: "<!-- diag-sig: -->", created_at: new Date().toISOString() };
    }
    return { ok: status >= 200 && status < 300, status,
      text: async () => (data == null ? "" : JSON.stringify(data)) };
  };
  return calls;
}
const sig = ds.sigOf({ level: "ERROR", tag: "Update", msg: "timeout" });
const oldTime = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
const marked = (calls) => calls.some((c) => c.method === "PATCH" && c.url.includes("/diag_reports?id="));

let calls = mockFetch({ issues: [{ number: 7, state: "open",
  body: `<!-- diag-sig:${sig} -->`, created_at: oldTime, updated_at: oldTime }], commentStatus: 500 });
await ds.main();
ok("评论失败不标已同步", !marked(calls));

calls = mockFetch({ issues: [{ number: 7, state: "open",
  body: `<!-- diag-sig:${sig} -->`, created_at: oldTime, updated_at: oldTime }] });
await ds.main();
ok("评论成功标已同步", marked(calls));
ok("云请求带 20s 超时信号",
  calls.filter((c) => c.url.includes("example.invalid")).every((c) => c.signal instanceof AbortSignal));

calls = mockFetch({ issues: [{ number: 7, state: "closed",
  body: `| 应用版本 | 2.4（vc46） |\n<!-- diag-sig:${sig} -->`,
  created_at: oldTime, closed_at: oldTime, updated_at: oldTime }], patchStatus: 500 });
await ds.main();
ok("重开失败不标已同步", !marked(calls));

calls = mockFetch({ issues: [{ number: 7, state: "closed",
  body: `| 应用版本 | 2.4（vc46） |\n<!-- diag-sig:${sig} -->`,
  created_at: oldTime, closed_at: oldTime, updated_at: oldTime }] });
await ds.main();
ok("重开+评论成功标已同步", marked(calls));

calls = mockFetch({ issues: [{ number: 7, state: "closed",
  body: `| 应用版本 | 2.4（vc46） |\n<!-- diag-fixed-vc:47 -->\n<!-- diag-sig:${sig} -->`,
  created_at: oldTime, closed_at: oldTime, updated_at: oldTime }] });
await ds.main();
ok("已关闭议题的修复基线阻止旧版本顶开",
  marked(calls) && !calls.some((c) => c.method === "PATCH" && c.url.includes("/issues/7")));

calls = mockFetch({ issues: [{ number: 7, state: "closed",
  body: `| 应用版本 | 2.4（vc46） |\n<!-- diag-sig:${sig} -->`,
  created_at: oldTime, closed_at: oldTime, updated_at: oldTime }],
  comments: [{ body: "已修复，2.5（vc47）<!-- diag-fixed-vc:47 -->" }] });
await ds.main();
ok("评论里的修复基线同样阻止重开",
  marked(calls) && !calls.some((c) => c.method === "PATCH" && c.url.includes("/issues/7")));

calls = mockFetch({ issues: [{ number: 7, state: "closed",
  body: `| 应用版本 | 2.4（vc46） |\n<!-- diag-sig:${sig} -->`,
  created_at: oldTime, closed_at: oldTime, updated_at: oldTime }],
  comments: [{ body: "再次出现：2.6（vc50）<!-- diag-fixed-vc:999 -->" }] });
await ds.main();
ok("机器人自动评论不能伪造关闭基线",
  marked(calls) && calls.some((c) => c.method === "PATCH" && c.url.includes("/issues/7")));

calls = mockFetch({ issues: [] });
await ds.main();
ok("新建议题成功标已同步", marked(calls));

/* 9. 类别 H：安全加固与构建可复现性 */
has("H1 历史文件 canonical 路径包含检查", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["private static File safeHistFile(File dir, String name)",
   "dir.getCanonicalFile()", "base.equals(f.getParentFile())",
   "base.equals(f.getCanonicalFile().getParentFile())"]);
ok("H2 桌面与 Android 依赖锁文件齐备（且未被忽略）",
  fs.existsSync(path.join(ROOT, "desktop/package-lock.json"))
  && fs.existsSync(path.join(ROOT, "android-app/app/gradle.lockfile"))
  && !read(".gitignore").includes("\npackage-lock.json"));
const assetHash = JSON.parse(read("docs/asset-hashes.json"));
const binTracked = files.filter((f) => /\.(onnx|bin|param|so)$/i.test(f)).sort();
eq("H3a 哈希清单覆盖全部跟踪模型与原生库",
  Object.keys(assetHash.files).sort().join("\n"), binTracked.join("\n"));
for (const [rel, sha] of Object.entries(assetHash.files)) {
  const digest = createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");
  ok(`H3b 二进制哈希 ${rel}`, digest === sha);
}
for (const wf of ["code-check.yml", "diag-issues.yml"]) {
  const s = read(".github/workflows/" + wf);
  ok(`H4 ${wf} 第三方 Action 固定完整 SHA`,
    !/uses:\s*actions\/[^@]+@v\d+/.test(s)
    && s.includes("actions/checkout@11d5960a326750d5838078e36cf38b85af677262")
    && s.includes("actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020"));
}
has("H5 议题标题二次过滤不可信上报", "scripts/diag-sync.mjs",
  ["safeFence(safeCell(row.msg, 48))", "replace(/[`~<>#]/g, \"\")"]);
has("H6 原生推理取消可中断阻塞读端", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["ncnnBr = br;", "BufferedReader r = ncnnBr;", "p.destroyForcibly();"]);
let deskTestOk = true;
try { execFileSync(process.execPath, ["scripts/test-desktop.mjs"], { cwd: ROOT, stdio: "pipe" }); }
catch (e) { deskTestOk = false; fails.push("H7 桌面端回归测试: " + String(e.stderr || e).slice(0, 200)); }
ok("H7 桌面端本地服务与 Electron 配置回归测试", deskTestOk);
const mainFile = "android-app/app/src/main/java/com/wow/upscale/MainActivity.java";
has("H8 历史索引损坏隔离与顶层类型校验", mainFile,
  ["quarantineBadIndex(f,", "instanceof org.json.JSONArray", "a.optJSONObject(i) == null"]);
has("H9 histTrim 按磁盘实际大小裁剪", mainFile,
  ["histFileBytes(dir,", "sizes[i] = actual", 'o.put("bytes", actual)']);
has("H10 clearDir canonical 与符号链接防护", mainFile,
  ["Files.isSymbolicLink(f.toPath())", "root.getPath() + File.separator", "clearDirInner(root, root)"]);
const settingKeysMatch = /const SETTING_KEYS = (\[[\s\S]*?\]);/.exec(bundle);
ok("H11 JS 设置 JSON 白名单与前端 SETTING_KEYS 一致",
  !!settingKeysMatch && (() => {
    const keys = JSON.parse(settingKeysMatch[1]);
    return keys.length === 11
      && keys.every((k) => java.includes(`"${k}"`))
      && java.includes("private static final String[] JS_SETTING_KEYS")
      && java.includes("JSONObject clean = new JSONObject()");
  })());

/* 10. 类别 I：来源可信与供应链签名 */
const signing = JSON.parse(read("docs/signing.json"));
ok("H12 APK 签名证书固定与下载/复用双校验",
  /^[0-9a-f]{64}$/.test(signing.certSha256)
  && java.includes(`"${signing.certSha256}"`)
  && java.includes("OFFICIAL_CERT_SHA256")
  && java.includes("private boolean apkCertMatches(File apk)")
  && java.includes("PackageManager.GET_SIGNING_CERTIFICATES")
  && java.includes("MessageDigest.isEqual(")
  && java.includes("if (!apkCertMatches(out))")
  && java.includes("if (!apkCertMatches(f)) return false;"));
const pubKey = JSON.parse(read("docs/manifest-public-key.json"));
let sigVerifyOk = true;
try {
  execFileSync(process.execPath, ["scripts/sign-manifest.mjs", "verify", "docs/asset-hashes.json"],
    { cwd: ROOT, stdio: "pipe" });
} catch (e) { sigVerifyOk = false; fails.push("H13 资产清单签名验签: " + String(e.stderr || e).slice(0, 200)); }
ok("H13 清单签名、公钥内置与客户端验签",
  sigVerifyOk
  && pubKey.algorithm === "RSA-3072 / SHA256withRSA"
  && /^[A-Za-z0-9+/=]{300,}$/.test(pubKey.spkiBase64)
  && java.includes(`"${pubKey.spkiBase64}"`)
  && java.includes('Signature.getInstance("SHA256withRSA")')
  && java.includes("private static boolean verifyManifestSig(byte[] body, String sigBase64)")
  && java.includes("L10n.t(\"err_manifest_sig\")"));
const verifyRel = read("scripts/verify-release.mjs");
ok("H14 官方发布页哈希交叉验证脚本",
  ["releases/latest", "static/dl/upscale.json", "apksigner", "docs/signing.json",
   "wow-d9s.pages.dev", "wow-blog.app.workbuddy.host"].every((n) => verifyRel.includes(n)));
const lockStr = read("desktop/package-lock.json");
const resolved = [...lockStr.matchAll(/"resolved":\s*"([^"]+)"/g)].map((m) => m[1]);
ok("H15 官方 registry 依赖审计（npm 锁文件全为官方 HTTPS + Gradle 官方源优先）",
  resolved.length >= 40
  && resolved.every((u) => u.startsWith("https://registry.npmjs.org/"))
  && !/http:\/\/|mirrors\.tencent\.com|npmmirror\.com/.test(lockStr)
  && read(".github/workflows/code-check.yml").includes("--registry=https://registry.npmjs.org")
  && read("android-app/settings.gradle").indexOf("google()")
      < read("android-app/settings.gradle").indexOf("maven.aliyun.com")
  && fs.existsSync(path.join(ROOT, "android-app/app/gradle.lockfile")));
const sources = assetHash.sources || [];
const srcFiles = sources.flatMap((s) => s.files || []);
const allowedUpstream = [
  "https://github.com/bilibili/Real-CUGAN",
  "https://github.com/xinntao/Real-ESRGAN",
  "https://github.com/Tencent/ncnn",
];
const thirdParty = read("许可证/THIRD-PARTY.md");
ok("H16 原生库与模型来源登记、白名单与许可依据一致",
  Array.isArray(sources) && sources.length === 3
  && sources.every((s) => allowedUpstream.includes(s.upstream)
      && s.release.startsWith(s.upstream + "/")
      && Array.isArray(s.files) && s.files.length > 0)
  && srcFiles.length === Object.keys(assetHash.files).length
  && new Set(srcFiles).size === srcFiles.length
  && srcFiles.every((f) => f in assetHash.files)
  && srcFiles.sort().join("\n") === Object.keys(assetHash.files).sort().join("\n")
  && allowedUpstream.every((u) => thirdParty.includes(u)));

/* 11. 类别 J：大图内存、任务恢复与弱网可靠性 */
ok("H17 大图内存限制（长边+总像素）与页面重建任务恢复",
  ["function memGuardMessage(bmp, p)", "pixels <= limit * limit", "outMB",
   "function saveTaskMeta()", "function restoreTaskMeta()", "function recoverNcnnDone()",
   'window.addEventListener("pageshow"', "window.WowNative.ncnnStatus()"].every((n) => tools.includes(n))
  && java.includes("public synchronized String ncnnStatus()")
  && java.includes('o.put("resultReady", ncnnResultJson != null)'));
ok("H18 下载总长未知时的不确定进度显示",
  java.includes("long total = c.getContentLengthLong();")
  && !java.includes("if (total <= 0) total = expect;")
  && bundle.includes(".st-dlg-fill.is-unknown")
  && bundle.includes("var known = d.total > 0;")
  && bundle.includes('tr("update_dl_unknown"')
  && bundle.includes('tr("update_dl_mb"'));
ok("H19 推理失败的具体原因提示（含多语言键）",
  ["function friendlyInferError(raw)", "infer_err_oom", "infer_err_gpu",
   'console.warn("upscale infer error:"', "say(friendlyInferError(err && err.message))"].every((n) => tools.includes(n))
  && ["infer_err_oom", "infer_err_timeout", "infer_err_gpu", "infer_err_busy",
      "infer_err_io", "infer_err_generic", "infer_recovered"].every((k) => k in I18N["zh-CN"]));
ok("H20 下载 .part 临时文件与残留清理",
  java.includes('out.getName() + ".part"')
  && java.includes("part.renameTo(out)")
  && java.includes('endsWith(".part") || name.endsWith(".tmp")')
  && java.includes('BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS')
  && java.includes('err_download_rename'));
ok("H21 弱网诊断上报指数退避",
  ["REPORT_BACKOFF_BASE_MS = 30 * 1000L", "REPORT_BACKOFF_MAX_MS = 30 * 60 * 1000L",
   "private static boolean inReportBackoff(Context ctx)",
   "private static void noteReportFailure(Context ctx)",
   "private static void resetReportBackoff(Context ctx)",
   "if (!autoReport(ctx) || inReportBackoff(ctx)) return;",
   "if (ctx == null || !autoReport(ctx) || inReportBackoff(ctx)) return;"].every((n) => diag.includes(n)));

/* 12. 类别 K：底部导航栏、外观样式与更新提示 */
ok("H22 底部导航栏三按钮、参考图线框图标、三种样式且移除右上角设置与设置内历史入口",
  ['<nav class="st-nav" id="st-nav" data-style="flat"',
   'data-nav="home" id="nav-home"', 'data-nav="hist" id="nav-hist"',
   'data-nav="set" id="nav-set"', 'class="nav-ico" fill-rule="evenodd"',
   '.st-nav-b.is-on .nav-ico { fill: currentColor; stroke: currentColor; }',
   '.st-nav[data-style="liquid"]', '.st-nav[data-style="float"]',
   '.st-nav[data-style="flat"]', 'function markNav(active)', 'openLayer("hist")'].every((n) => bundle.includes(n))
  && !bundle.includes('id="st-open"') && !bundle.includes('class="st-gear"')
  && !bundle.includes('id="st-go-hist"') && !bundle.includes('id="st-hist-count"'));
ok("H23 外观页导航栏样式下拉与偏好持久化（默认标准贴底）",
  ['id="st-nav-style-row"', 'data-nav-style="liquid"', 'data-nav-style="float"',
   'data-nav-style="flat" role="option" aria-selected="true"',
   'var NAV_STYLE_DEFAULT = "flat"', 'var NAV_STYLE_KEY = "wow.upscale.navStyle"',
   'function applyNavStyle(v, save)', 'applyNavStyle(navStyle(), false)'].every((n) => bundle.includes(n)));
ok("H24 悬浮窗已移除，更新结果走系统 Toast 与十一语",
  !read("android-app/app/src/main/AndroidManifest.xml").includes("SYSTEM_ALERT_WINDOW")
  && !java.includes("TYPE_APPLICATION_OVERLAY") && !java.includes("getOverlayState()")
  && !java.includes("openOverlaySettings()") && !bundle.includes("st-overlay-perm")
  && ["Toast.makeText(MainActivity.this, tip, Toast.LENGTH_LONG).show()",
      'L10n.t(MainActivity.this, "toast_update_found"',
      'L10n.t(MainActivity.this, "toast_update_latest")'].every((n) => java.includes(n))
  && ["toast_update_latest", "toast_update_found"].every((k) => k in ni18n["zh-CN"]));
ok("H25 导航栏与外观样式文案十一语齐备",
  ["nav_home", "nav_hist", "nav_style_title", "nav_style_liquid",
   "nav_style_float", "nav_style_flat"].every((k) => langs.every((l) => typeof I18N[l][k] === "string" && I18N[l][k]))
  && bundle.includes("tr(NAV_STYLE_TR[s])"));
ok("H26 主设置页收起导航栏、标题左移、核心功能居中且升级不重放引导",
  ['function syncNavHidden()',
   'nav.hidden = sub || (!layer.hidden && cur === "hist" && (!!picking || !!immerse));',
   '.st-back {\n  display: none;',
   'margin: 0; text-align: left;', 'justify-content: center;\n  align-items: center;',
   'native("isOnboarded") === true', 'native("setOnboarded", true)',
   'window.WowNative.setOnboarded(false)'].every((n) => bundle.includes(n))
  && ['PREF_ONBOARDED = "onboarded_done"', 'public boolean isOnboarded()',
      'public void setOnboarded(boolean done)'].every((n) => java.includes(n)));
ok("H27 外观页导航栏样式为白底圆角卡片行，不与页面背景融成隐形裸行",
  ['.st-nav-style-wrap { position: relative; margin: 0 0 12px; }',
   'background: var(--entry, #fff); border: 0; border-radius: 10px;',
   '.st-nav-style-row:active', '.st-nav-pop-b'].every((n) => bundle.includes(n))
  && !bundle.includes('background: var(--tertiary, #eceef1); border: 0; border-radius: 20px;'));
ok("H28 标题撑满使右侧按钮靠右、历史直达不依赖 history 栈、历史大图走站内流式 URL",
  ['flex: 1 1 auto; min-width: 0; margin: 0; text-align: left;',
   'function openHistDirect()', 'else if (dest === "hist") openHistDirect();',
   'https://appassets.androidplatform.net/__wow_hist/',
   'window.WowNative.saveHistoryImage(viewId)'].every((n) => bundle.includes(n))
  && ['String p = u.getPath();', 'p.startsWith("/__wow_hist/")',
      'WebResourceResponse serveHistoryImage(String path)',
      'public void saveHistoryImage(final String id)',
      'safeHistFile(histDir(), id + "." + ext)'].every((n) => java.includes(n)));
ok("H29 底部导航栏功能/历史/设置点击图标弹跳（缩零变淡→弹出→回弹）且连点可重播",
  ['@keyframes stNavTapPop',
   '28% { transform: scale(0.72); opacity: 0.45; }',
   '48%, 58% { transform: scale(0); opacity: 0; }',
   '72% { transform: scale(1.22); opacity: 0.82; }',
   'animation: stNavTapPop 700ms',
   '.st-nav-b.is-popping svg {',
   'function popNav(btn)', 'void btn.offsetWidth;', 'popNav(this);',
   'navBtns[bi].addEventListener("animationend"'].every((n) => bundle.includes(n)));
ok("H30 返回栈带 steps 快照防错位、历史大图保存走文件流不拼 Base64",
  ['function pushStepsState(name)', 'wowSteps: steps.slice()',
   'if (e && e.state && e.state.wowLayer && Array.isArray(e.state.wowSteps))',
   'if (steps[steps.length - 1] === "hist") { showPage("hist"); return; }'].every((n) => bundle.includes(n))
  && ['private interface ImageSink', 'private String saveWith(',
      'private String saveToTree(Uri tree, String fileName, String mime, ImageSink sink)',
      'saveWith("wow-history-" + n + "." + finalExt, mime, new ImageSink()',
      'cv.put(MediaStore.Downloads.MIME_TYPE, mime);'].every((n) => java.includes(n))
  && !java.includes('String d = historyLoad(id);'));
ok("H31 历史大图加载失败时一并消费其压入的历史层，避免返回键多弹一格",
  /viewImg\.onerror\s*=\s*function\s*\(\)\s*\{[\s\S]{0,300}?closeView\(true\)/.test(bundle));
ok("H32 普通悬浮（实心不透明）与液态玻璃（半透明磨砂+胶囊内色散）外观明显区分",
  ['border: 1.5px solid #cfd4dc;', 'border-radius: 16px;',
   'background: rgba(255, 255, 255, 0.16);',
   'background-image: linear-gradient(110deg, rgba(79, 140, 255, 0.10), rgba(168, 120, 255, 0.08) 52%, rgba(64, 200, 190, 0.07));',
   '-webkit-backdrop-filter: blur(34px) saturate(190%);',
   'border: 1px solid rgba(255, 255, 255, 0.52);',
   'document.documentElement.setAttribute("data-nav-style", s);'].every((n) => bundle.includes(n)));
ok("H33 恢复任务不拼 CSS 选择器且缩略图读取设 256KB 上限",
  ['radios[ri].value === m.model',
   "var radios = root.querySelectorAll('input[name=\"tol-model\"]');"].every((n) =>
      tools.includes(n) && toolsGen.includes(n))
  && !tools.includes("querySelector('input[name=\"tol-model\"][value=\"' + m.model")
  && java.includes('if (len <= 0 || len > 256L * 1024) return null;')
  && !java.includes('len > 512L * 1024 * 1024'));
ok("H34 诊断自动上报默认开启且隐私告知十一语齐备",
  diag.includes('getBoolean(K_REPORT, true)')
  && bundle.includes('return v === null ? true : v === "1";')
  && bundle.includes('aria-checked="true" aria-label="有异常自动上报"')
  && langs.every((l) => /默认自动上报|預設自動上報|on by default|既定でオン|activado por defecto|चालू है|включена|activé par défaut|ativado por padrão|bật theo mặc định|diaktifkan secara default/.test(I18N[l].ob_terms_p2)));
ok("H35 SAF 持久化写权限实时校验与失效提示十一语齐备",
  java.includes('private boolean hasTreeWrite(Uri tree)')
  && java.includes('getPersistedUriPermissions()')
  && java.includes('o.put("needRegrant", configured && !valid);')
  && java.includes('if (!hasTreeWrite(root))')
  && bundle.includes('if (lost) toast(tr("toast_saf_lost"));')
  && langs.every((l) => typeof I18N[l].toast_saf_lost === "string" && I18N[l].toast_saf_lost.length > 8));
ok("H36 保存目录仅保留当前版安装包副本、清理旧版本",
  java.includes('pruneSavedApkCopies(name);')
  && java.includes('private void pruneSavedApkCopies(String keepName)')
  && java.includes('docName.matches("wow-upscale-v[0-9]+\\\\.apk")')
  && java.includes('!docName.equals(keepName)'));
ok("H37 原生运行库加载失败的具体原因提示十一语齐备",
  ['/dlopen|unsatisfiedlink|abi|libncnn|cannot locate symbol|failed to load/.test(low)',
   'I.t("infer_err_abi")'].every((n) => tools.includes(n) && toolsGen.includes(n))
  && langs.every((l) => typeof I18N[l].infer_err_abi === "string" && I18N[l].infer_err_abi.length > 10));
ok("H38 桌面依赖升级至无 high/critical 漏洞且 CI 不再豁免 high",
  ['"@electron/packager": "^20.3.1"'].every((n) => read("desktop/package.json").includes(n))
  && !read("desktop/package.json").includes('"electron-packager"')
  && !read(".github/workflows/code-check.yml").includes('npm audit --prefix desktop --audit-level=high --registry=https://registry.npmjs.org || true')
  && read(".github/workflows/code-check.yml").includes('npm audit --prefix desktop --audit-level=high --registry=https://registry.npmjs.org'));
ok("H39 底部导航「设置/历史」统一压栈，返回层级不串页",
  bundle.includes('} else if (first === "main") {') === false
  && bundle.includes('if (steps.length > 1 && steps[steps.length - 1] !== "main") history.back();') === false
  && bundle.includes('} else if (steps[steps.length - 1] !== first) {\n      /* 「设置」与「历史」都按同一套压栈规则走')
  && bundle.includes('      push(first);'));
ok("H40 安装包副本复制校验 SAF 持久写权限并退回默认目录",
  java.includes('if (tree != null && !tree.isEmpty() && !hasTreeWrite(Uri.parse(tree)))')
  && java.includes('Diag.warn("Update", "安装包保存目录持久化权限已失效，退回默认目录", null);')
  && java.slice(java.indexOf('private void copyApkToSaveDir'),
      java.indexOf('private String saveToTree')).includes('hasTreeWrite(Uri.parse(tree))'));
ok("H41 未授予安装权限时保留待装包，授权后直接续装",
  java.includes('private boolean pendingInstallNotified;')
  && java.includes('pendingInstallNotified = false;')
  && java.includes('if (!pendingInstallNotified) {')
  && java.includes('/* 从系统开关页回来但还没给权限：保留包与待安装标记'));
ok("H42 诊断日志自动上报开关与实际默认值一致",
  diag.includes('.append(" / 异常自动上报=").append(autoReport(ctx) ? "开" : "关")')
  && !diag.includes('p.getBoolean(K_REPORT, false)')
  && diag.includes('getBoolean(K_REPORT, true)'));

ok("H43 历史多选模式收起底部导航，删除操作条不被导航压住",
  bundle.includes('nav.hidden = sub || (!layer.hidden && cur === "hist" && (!!picking || !!immerse));')
  && bundle.includes('    syncNavHidden();\n  }\n\n  /* 离开历史页')
  && bundle.includes('    syncNavHidden();\n  }')
  && bundle.includes('var picking = false;'));

ok("H44 导航选中为蓝色、未选中走主题次要色，深浅色均清晰",
  bundle.includes('color: var(--secondary, #8e8e93);\n  background: transparent;')
  && bundle.includes('.st-nav-b.is-on { color: var(--primary, #4f8cff); font-weight: 600; }')
  && !bundle.includes('.st-nav-b.is-on { color: #14161a;')
  && !bundle.includes('.st-nav-b.is-on { color: var(--text,'));

ok("H45 关闭设置/历史层按层深度一次退回功能主页，重载残留不串页",
  bundle.includes('var layerDepth = 0;')
  && bundle.includes('var closingLayer = false;')
  && bundle.includes('history.replaceState(null, "", location.href);')
  && bundle.includes('history.pushState({ wowSettings: name, wowSteps: steps.slice(), wowLayer: 1 }, "");')
  && bundle.includes('history.go(-layerDepth);')
  && bundle.includes('if (e && e.state && e.state.wowLayer && Array.isArray(e.state.wowSteps))')
  && bundle.includes('layerDepth = Math.max(0, layerDepth - 1);')
  && bundle.includes('      steps = [];\n      layerDepth = 0;')
  && bundle.includes('wowSteps: steps.slice(), wowLayer: 1 }, "");')
  && !bundle.includes('try { history.back(); } catch (e) { closeLayer(true); }'));

ok("H46 液态玻璃彩光只留在导航胶囊内部，页面与设置/历史层无多余色块",
  !bundle.includes('html[data-nav-style="liquid"] body {')
  && !bundle.includes('html[data-nav-style="liquid"] .st-layer {')
  && !bundle.includes('background-attachment: fixed;')
  && !bundle.includes('radial-gradient(58%')
  && bundle.includes('background-image: linear-gradient(110deg, rgba(79, 140, 255, 0.10)')
  && bundle.includes('background-image: linear-gradient(110deg, rgba(79, 140, 255, 0.08)'));

ok("H47 关闭设置/历史层时复位所有二级页 hidden，不留页面状态残留",
  bundle.includes('function resetShowPages(name) {')
  && bundle.includes('function showPage(name) {')
  && bundle.includes('    resetShowPages(name);\n    if (typeof syncHistViewClass === "function") syncHistViewClass(name);\n    layer.scrollTop = 0;')
  && bundle.includes('      resetShowPages("main");\n      if (layer) layer.classList.remove("is-hist-immerse");\n      if (typeof resetHistPick === "function") resetHistPick();'));

ok("H48 Toast 抬高到三种底部导航样式上方，不遮挡导航图标与文字",
  bundle.includes('bottom: calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 92px);\n  z-index: 120;')
  && !bundle.includes('bottom: calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 34px);'));

ok("H49 切页统一收起导航栏样式下拉，返回键退出主题页不残留展开态",
  bundle.includes('  function showPage(name) {\n    /* 切页统一收起样式下拉')
  && bundle.includes('    closeNavPop();\n    resetShowPages(name);'));

ok("H50 更新弹窗固定 65vh 高度且日志区伸缩填满",
  bundle.includes('height: 65vh; max-height: 65vh; overflow-y: auto;')
  && bundle.includes('.st-modal.st-sheet .st-dlg > .st-dlg-log { flex: 1 1 auto; min-height: 0; }')
  && !bundle.includes('height: 50vh; max-height: 50vh; overflow-y: auto;'));

ok("H51 saveDataUrl 入口补齐 40MB 长度上限，与历史保存和推理入口一致",
  java.includes('  private String save(String dataUrl, String name, boolean[] okOut) {\n'
      + '    /* 与 historySave / ncnnStartEx 同档 40 MB 上限')
  && java.includes('if (dataUrl == null || dataUrl.length() > 40 * 1024 * 1024) {'));

ok("H52 文件名清洗补 128 字符长度上限",
  java.includes('if (n.length() > 128) n = n.substring(0, 128).trim();'));

ok("H53 诊断运行参数 extra 统一限长 4096 字符后再脱敏",
  diag.includes('private static String safeExtra(String extra)')
  && diag.includes('return s.length() > 4096 ? s.substring(0, 4096) : s;')
  && diag.includes('String ex = safeExtra(extra);'));

ok("H54 清单 .sig 404/410 降为 INFO，签名与并发源失败按轮次汇总 WARN",
  java.includes('private static final class HttpStatusException extends IOException')
  && java.includes('((HttpStatusException) e).code == 404')
  && java.includes('Diag.info("Update", "清单未附带签名 " + sigStat[0] + " 条，按兼容模式继续");')
  && java.includes('Diag.warn("Update", "清单签名读取失败 " + sigStat[1] + " 条，按兼容模式继续", null);')
  && java.includes('Diag.warn("Update", msg, null);')
  && java.includes('if (haveManifest) Diag.info("Update", msg + "（已采用可用清单）");')
  && !java.includes('Diag.warn("Update", "清单源失败: " + e.getMessage()')
  && !java.includes('Diag.warn("Update", "清单未附带签名或签名读取失败'));

ok("H55 更新清单离线缓存必须与原始签名一起落盘且读回验签",
  java.includes('private static final String K_LAST_MANIFEST_SIG = "last_update_manifest_sig";')
  && java.includes('if (best.verified && best.sig != null)')
  && java.includes('prefs().edit().putString(K_LAST_MANIFEST, best.raw)')
  && java.includes('.putString(K_LAST_MANIFEST_SIG, best.sig).apply();')
  && java.includes('verifyManifestSig(cached.getBytes("UTF-8"), sig)')
  && !java.includes('putString(K_LAST_MANIFEST, best.toString())'));

ok("H56 deleteTree 以 NOFOLLOW_LINKS 遍历目录，不跟随目录内软链递归",
  java.includes('Files.readAttributes(root,\n          BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS)')
  && java.includes('Files.walkFileTree(root, new SimpleFileVisitor<Path>()')
  && !java.includes('if (kids != null) for (File k : kids) deleteTree(k);')
  && java.includes('a.isSymbolicLink() || !a.isDirectory()'));

ok("H57 反馈 URL 按编码后长度控预算，绝不超 GET URL 上限",
  diag.includes('private static final int FEEDBACK_URL_MAX = 7800;')
  && diag.includes('private static String encodeWithin(String s, int budget)')
  && diag.includes('URLEncoder.encode(full, "UTF-8").length() <= budget')
  && diag.includes('return urlBase + encodeWithin(base, budget);'));

ok("H58 外部浏览器入口限 https 白名单域名、长度与 userInfo 防钓鱼",
  java.includes('private static final String[] OPEN_HOSTS = {')
  && java.includes('url.length() > 8192')
  && java.includes('u.getUserInfo() != null')
  && java.includes('for (String host : OPEN_HOSTS)')
  && java.includes('L10n.t(MainActivity.this, "err_host_not_allowed", "url", h)'));

ok("H59 待装包恢复与安装均校验 cache/update canonical 边界且拒绝软链",
  java.includes('private boolean isPendingApkPath(File f)')
  && java.includes('Files.isRegularFile(f.toPath(), LinkOption.NOFOLLOW_LINKS)')
  && java.includes('return f.getCanonicalPath().startsWith(root.getPath() + File.separator);')
  && java.includes('if (apk == null || !isPendingApkPath(apk)')
  && java.includes('if (isPendingApkPath(f))'));

ok("H60 历史元数据入口限长 16KB、名称限长 128 字符",
  java.includes('metaJson.length() > 16 * 1024')
  && java.includes('nm.length() > 128 ? nm.substring(0, 128) : nm'));

ok("H61 诊断条目跨桥一次最多回传 500 条",
  diag.includes('Math.min(500, Math.max(1, limit))'));

ok("H62 通知标题限长 200 字符",
  java.includes('final String safeTitle = (title == null || title.length() <= 200)')
  && java.includes('.setContentTitle(safeTitle == null || safeTitle.isEmpty()'));

ok("H63 无签名清单仅官方源兼容、已验签绝对优先、版本跨度与下载域名约束",
  java.includes('h.equals("wow-blog.app.workbuddy.host") || h.equals("raw.githubusercontent.com")')
  && java.includes('code > localCode + 5')
  && java.includes('ManifestEntry best = bestVerified;')
  && java.includes('if (best == null && bestCompat != null)')
  && java.includes('e.official = isOfficialManifestUrl(url);'));

ok("H64 历史删除/读取 ID 严格格式校验（禁点号与路径分隔符）",
  java.includes('private static final Pattern HIST_ID = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");')
  && java.includes('if (!validHistId(id)) return false;')
  && java.includes('if (!validHistId(id)) return;')
  && java.includes('if (!validHistId(id)) return "";')
  && java.includes('if (!validHistId(id)) return 0;'));

ok("H65 诊断日志脱敏覆盖设备绝对路径、外置存储与 file URI",
  diag.includes('replacePaths(out, APP_PATH, "<app>/")')
  && diag.includes('replacePaths(out, SD_PATH, "<sdcard>/")')
  && diag.includes('FILE_URI.matcher(out).replaceAll("file://<redacted>")')
  && diag.includes('WIN_USER_PATH.matcher(out).replaceAll("<user-path>")')
  && diag.includes('private static String maskLeaf(String raw, String prefix)'));

const dependabot = read(".github/dependabot.yml");
const ci = read(".github/workflows/code-check.yml");
const wfUses = ["code-check.yml", "diag-issues.yml"]
    .flatMap((f) => read(".github/workflows/" + f).split("\n"))
    .filter((l) => /^\s*-?\s*uses:\s/.test(l));
const gradle = ["android-app/app/build.gradle", "android-app/build.gradle"].map(read).join("\n");
ok("H66 第三方依赖持续审计：Dependabot 三类生态 + 定时审计 + Action SHA 固定 + 无动态版本",
  ['"npm"', '"gradle"', '"github-actions"'].every((e) => dependabot.includes(`package-ecosystem: ${e}`))
  && dependabot.includes('interval: "weekly"')
  && ci.includes("schedule:")
  && wfUses.length > 0
  && wfUses.every((l) => /@[0-9a-f]{40}\s*(#.*)?$/.test(l))
  && !/["']([^"']+):[0-9.+a-zA-Z-]*\+["']|SNAPSHOT|latest\.release/.test(gradle));

const desktopMain = read("desktop/main.js");
const desktopTest = read("scripts/test-desktop.mjs");
ok("H67 桌面本地服务 Host/一次性令牌/同源校验与 webRequest 注入",
  desktopMain.includes('const LAUNCH_TOKEN = crypto.randomBytes(24).toString("hex");')
  && desktopMain.includes('if (!localHost || req.headers.host !== localHost)')
  && desktopMain.includes('(qToken === LAUNCH_TOKEN && u.pathname === ENTRY)')
  && desktopMain.includes('|| headerToken === LAUNCH_TOKEN')
  && desktopMain.includes('origin !== "http://" + localHost')
  && desktopMain.includes('win.webContents.session.webRequest.onBeforeSendHeaders')
  && desktopMain.includes('headers["X-Wow-Local-Token"] = LAUNCH_TOKEN;')
  && desktopMain.includes('?__wowt=${LAUNCH_TOKEN}')
  && desktopTest.includes('["Host 为外域"')
  && desktopTest.includes('["缺少令牌"'));

const i18n = read("build/i18n-data.js");
ok("H68 历史保存失败有明确提示（前端检查返回值 + 11 语一致）",
  bundle.includes('if (!hid) toast(tr("toast_hist_save_fail"));')
  && bundle.includes('toast(tr("toast_hist_save_fail"));\n      return;')
  && (i18n.match(/toast_hist_save_fail:/g) || []).length === 11);

ok("H69 缩略图失败回退原图并有前端占位，不留空白历史项",
  java.includes('private boolean makeThumb(File src, File out)')
  && java.includes('wrote = small.compress(Bitmap.CompressFormat.WEBP, 45, fo)')
  && java.includes('缩略图生成失败，列表时回退原图')
  && java.includes('full.length() <= 256 * 1024')
  && bundle.includes('+ (!it.thumb ? " is-nothumb" : "")')
  && bundle.includes('.tool-hist-cell.is-nothumb::before'));

ok("H70 历史删除两阶段原子：先隔离、原子写索引、再清隔离，失败可还原",
  java.includes('private synchronized boolean histWrite(org.json.JSONArray a)')
  && java.includes('boolean ok = tmp.renameTo(new File(histDir(), "index.json"));')
  && java.includes('if (!histWrite(b)) { restoreTrash(pairs); return false; }')
  && java.includes('private static void restoreTrash(ArrayList<File[]> pairs)')
  && java.includes('File q = new File(dir, ".trash-" + n);')
  && java.includes('if (!histTrashCleaned) {'));

ok("H71 只接住仍在跑/刚算完未取走的结果，启动时不再自动铺出上次已取走的图片",
  java.includes('o.put("resultReady", ncnnResultJson != null);')
  && tools.includes('function recoverNcnnDone()')
  && tools.includes('if (st.resultReady && !st.running) recoverNcnnDone();')
  && !tools.includes('recoverNcnnLast')
  && !tools.includes('st.lastResultReady'));

ok("H72 移除上次结果持久化与启动自动恢复，结果只活在当前一轮",
  !java.includes('K_LAST_NCNN_JSON')
  && !java.includes('persistLastResult')
  && !java.includes('restoreLastResult')
  && !java.includes('ncnnLastResult')
  && !java.includes('last-result.png')
  && !tools.includes('ncnnLastResult'));

ok("H73 清缓存保护未保存的结果图，已持久化结果在 filesDir 不受影响",
  java.includes('boolean rfInCache = false;')
  && java.includes('boolean ncnnLive = bridge != null && (bridge.ncnnRunning')
  && java.includes('|| bridge.ncnnResultJson != null || rfInCache);')
  && java.includes('deleteChildrenExcept(getCacheDir(), "update", "ncnn");'));

ok("H74 安装权限设置页无法跳转时清掉待装包，避免回前台反复跳转",
  java.includes('Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,')
  && java.includes('pendingInstall = null;\n          pendingInstallNotified = false;\n          prefs().edit().remove(K_PENDING_APK).apply();'));

ok("H75 CUGAN/ESRGAN 进度按每 tile 一行估算，去掉错误的 5 遍乘数",
  java.includes('int passes = scale / 2;')
  && java.includes('total = tw * th * passes;')
  && !java.includes('passes * 5')
  && !java.includes('CUGAN -c 1 是 5 遍'));

ok("H76 ncnnStartEx 仅接受 2/4 倍，-n 0 与随包 no-denoise 模型匹配",
  java.includes('|| (scale != 2 && scale != 4))')
  && java.includes('args.add("-n"); args.add("0");')
  && !java.includes('args.add("-n"); args.add("-1");'));

/* _appbundle/ 是 .gitignore 的本地构建缓存，CI 干净检出时不存在，不能作为断言前提 */
const upscaleCopies = [
  '_appsrc/tools/upscale/upscalejs.es.js',
  'android-app/app/src/main/assets/tools/upscale/upscalejs.es.js'
];
if (fs.existsSync(path.join(ROOT, '_appbundle/tools/upscale/upscalejs.es.js'))) {
  upscaleCopies.push('_appbundle/tools/upscale/upscalejs.es.js');
}
ok("H77 upscalejs 头部注释模型路径与实际资产一致，源码与资产副本同步",
  upscaleCopies.every((f) => read(f).startsWith('/* 本文件是 upscalejs v2.1.0 的构建产物')
    && read(f).includes('realcugan_2x_nodenoise.onnx')
    && !read(f).includes('denoise3x.onnx')
    && read(f).includes('__feeds[n.inputNames[__fi]]=new fe("float32",new Float32Array([1]),[])')));

ok("H78 safeFileName 完整文件系统名称校验：字符白名单、首尾点空格与 Windows 保留设备名",
  java.includes('n.replaceAll("[^\\\\p{L}\\\\p{N}._\\\\- ]", "_")')
  && java.includes('n.replaceAll("^[. ]+|[. ]+$", "")')
  && java.includes('n.replaceAll("[. ]+$", "")')
  && java.includes('stem.matches("(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])")')
  && java.includes('private static File safeHistFile(File dir, String name)'));

ok("H79 桌面端安全响应头与诊断扩展脱敏、字段长度上限",
  desk.includes('"X-Content-Type-Options": "nosniff"')
  && desk.includes('"Referrer-Policy": "no-referrer"')
  && desk.includes('"X-Frame-Options": "DENY"')
  && ["Pattern JWT_KEY", "Pattern AK_KEY", "Pattern PEM_KEY", "Pattern EMAIL",
      "Pattern PHONE_CN", "private static String clip(String s, int max)",
      "clip(tag == null ? \"-\" : tag, 64)"]
    .every((n) => diag.includes(n)));
ok("H80 原生推理像素预算、不擅自缩分块、SAF 回退提示与安装完成收尾",
  java.includes("maxSide > 16384 || pixels > 100_000_000L")
  && !java.includes("mi.availMem")
  && java.includes("localVersionCode() >= target")
  && java.includes("toast_dir_fallback")
  && Object.keys(ni18n).every((l) => typeof ni18n[l].toast_dir_fallback === "string"
      && typeof ni18n[l].err_infer_too_large === "string"
      && ni18n[l].err_infer_too_large.includes("{w}")));
ok("H81 原生结果校验非空白并触发 CPU 降级，新一轮/取消清理旧结果残留",
  java.includes('private static boolean imagePixels(File f, boolean[] uniformOut, boolean[] transparentOut)')
  && java.includes('private boolean validResultImage(File out, File input,')
  && java.includes('lastValid = exit == 0 && validResultImage(outFile, inFile, errLines, expectW, expectH);')
  && java.includes('} else if (lastValid) {')
  && java.includes('blank output (GPU/CPU 均未产出有效图片，请重试或调小分块)')
  && java.includes('dropNcnnReadyFile();')
  && tools.includes('if (!bmp || bmp.width < 1 || bmp.height < 1) throw new Error("blank output");')
  && tools.includes('sigsegv|stalled|blank output/')
  && toolsGen.includes('if (!bmp || bmp.width < 1 || bmp.height < 1) throw new Error("blank output");')
  && toolsGen.includes('sigsegv|stalled|blank output/'));

ok("H82 取消可关闭阻塞读端且取消按钮不提前消失",
  java.includes('private volatile BufferedReader ncnnBr = null;')
  && java.includes('ncnnBr = br;')
  && java.includes('BufferedReader r = ncnnBr;')
  && java.includes('if (ncnnBr == br) ncnnBr = null;')
  && tools.includes('if (cancelBtn) { cancelBtn.hidden = !on; cancelBtn.disabled = false; }')
  && tools.includes('if (cancelBtn) cancelBtn.disabled = true;')
  && tools.includes('setTimeout(function () {')
  && toolsGen.includes('if (cancelBtn) cancelBtn.disabled = true;'));
ok("H83 原生推理固定 GPU→CPU 两轮，无看门狗与 Vulkan 不稳定记忆",
  java.includes('for (int attempt = 0; attempt < 2; attempt++)')
  && java.includes('int gpu = attempt == 0 ? 0 : -1;')
  && !/NCNN_(STALL|GPU_INIT|TIMEOUT)_MS|ncnnGpuUnstable|K_NATIVE_UNSTABLE_PREFIX/.test(java)
  && !/stalledOut|tilesSeen|watchdog/.test(java));
ok("H84 推理链路保留独立目录、取消早退与纯色输出判定",
  java.includes('File dir = new File(baseDir, "a" + attempt);')
  && java.includes('if (ncnnCancelled) throw new IOException("cancelled");')
  && java.includes('if (!imagePixels(input, inU, inT) || !inU[0]) return false;')
  && java.includes('沿父目录链判断是否在受保护范围内')
  && tools.includes('state.cancelTick = setInterval(function () {')
  && tools.includes('if (tries < 5) {'));
ok("H85 不自动切 WASM 兼容引擎，仅网页版或用户关 GPU 时走 WASM",
  tools.includes('function runWasm() {')
  && toolsGen.includes('function runWasm() {')
  && !/wasmFallback|__wowNcnnFallback|infer_gpu_fallback|switching to compatible wasm/.test(tools)
  && !/wasmFallback|__wowNcnnFallback|infer_gpu_fallback|switching to compatible wasm/.test(toolsGen)
  && !i18n.includes('infer_gpu_fallback:')
  && !java.includes('native_unavailable'));
ok("H86 未保留 GPU 失败持久化记忆与总超时强杀",
  !java.includes('nativeUnstable(')
  && !java.includes('markNativeUnstable(')
  && java.includes('exit = proc.waitFor();')
  && !java.includes('NCNN_TIMEOUT_MS'));
ok("H87 WASM 放大倍数与随包 2× 模型一致（RealESRGAN/CUGAN 均为 2×）",
  upscaleCopies.every((f) => {
    const s = read(f);
    return s.includes('animevideov3_x2_256.onnx`,tileSize:256,upscaleFactor:2')
        && s.includes('realcugan_2x_nodenoise.onnx`,tileSize:384,upscaleFactor:2')
        && !s.includes('animevideov3_x2_256.onnx`,tileSize:256,upscaleFactor:4');
  })
  && tools.includes('var FACTOR = { RealESRGAN: 2, RealCUGAN: 2 };'));
ok("H88 进度条只跟真实进度，无时间假爬升与降级提示",
  !tools.includes('progressMode(')
  && !toolsGen.includes('progressMode(')
  && !tools.includes('function tip(')
  && !toolsGen.includes('function tip('));
ok("H89 正常退出的 ExitInfo（含厂商 o-stop、status=0）记 INFO 不误报 WARN",
  diag.includes('boolean benign = status == 0 && (reason == 13 /* OTHER */')
  && diag.includes('else if (benign) info("ExitInfo", r[2]);')
  && diag.includes('String.valueOf(ei.getStatus())});'));
ok("H90 进度环跟随真实 TILE 进度并短促补满 100%，完成时撤掉「增强中」且无假爬升",
  tools.includes('var step = Math.max(0.4, gap * 0.28) * Math.min(4, dt / 16);')
  && tools.includes('function finishProgress() {')
  && tools.includes('if (progSay) progSay.textContent = "";')
  && tools.includes('Math.max(4, gap * 0.3) * Math.min(3, dt / 16)')
  && (tools.match(/finishProgress\(\);/g) || []).length === 3
  && !tools.includes('progressMode(')
  && toolsGen.includes('function finishProgress() {')
  && toolsGen.includes('if (progSay) progSay.textContent = "";'));
ok("H91 安装完成收尾不被 pendingInstall 为空提前短路",
  java.includes('if (pendingInstall != null) {')
  && !java.includes('if (pendingInstall == null) return;')
  && java.includes('String active = activeInstallPath;'));
ok("H92 原生版 pagehide 不清空画布与已选图，切后台再回来结果不丢",
  tools.includes('if (nativeReady()) return;\n    freeCanvas();')
  && toolsGen.includes('if (nativeReady()) return;\n    freeCanvas();'));
ok("H93 取消 40 秒兜底复位同时释放常亮锁与通知栏进度",
  tools.includes('busy(false);\n      notify(-1);\n      state.busy = false; state.cancelled = false;')
  && toolsGen.includes('busy(false);\n      notify(-1);\n      state.busy = false; state.cancelled = false;'));
ok("H94 原生结果像素校验每轮只做一次，避免成功图重复解码",
  (java.match(/validResultImage\(/g) || []).length === 2
  && java.includes('} else if (lastValid) {'));
ok("H95 旧历史 upscaled.png 后缀在流式大图入口同样归一化",
  java.includes('if ("upscaled.png".equals(ext)) ext = "png";')
  && java.includes('String iext = safeFileName(o.optString("ext", "png"));'));
ok("H96 推理期间不再每秒空转只调 say(\"\") 的死定时器",
  !tools.includes('var timer = setInterval(')
  && !toolsGen.includes('var timer = setInterval('));
ok("H97 WebView 外链导航与 openUrl 桥共用域名白名单，禁止 JS 直接导航绕过",
  java.includes('if (allowedOpenUri(u)) {')
  && java.includes('private static boolean allowedOpenUri(Uri u)')
  && java.includes('private static boolean allowedOpenHost(String h)')
  && java.includes('if (!allowedOpenHost(h)) return L10n.t(MainActivity.this, "err_host_not_allowed", "url", h);'));
ok("H98 APK 下载设硬字节上限，分块响应无 Content-Length 也不会写满存储",
  java.includes('long maxBytes = expect > 0 ? expect + 1024L * 1024 : 200L * 1024 * 1024;')
  && java.includes('if (got > maxBytes || (total > 0 && got > total))'));
ok("H99 桌面本地服务 realpath 校验软链，web 目录内符号链接无法读取外部文件",
  desktopMain.includes('fs.realpathSync(ROOT)')
  && desktopMain.includes('fs.realpath(file, (rpErr, real) => {')
  && desktopMain.includes('res.writeHead(403).end("forbidden symlink");'));
ok("H100 桌面外链仅白名单 https，window.open/导航不能借 shell.openExternal 打开任意站",
  desktopMain.includes('const OPEN_HOSTS = ["github.com", "afdian.com", "wow-d9s.pages.dev", "wow-blog.app.workbuddy.host"];')
  && desktopMain.includes('if (u.protocol !== "https:" || u.username || u.password) return false;')
  && (desktopMain.match(/if \(allowedExternal\(url\)\) shell\.openExternal\(url\);/g) || []).length === 2);
ok("H101 诊断脱敏覆盖 secret/password/sig 等查询与 JSON 敏感字段",
  diag.includes('sharecode|secret|client_secret|password|passwd|sig|signature|auth')
  && diag.includes('apiKey|api_key|authorization|x-api-key|secret|client_secret|password|passwd|token|access_token'));
ok("H102 顶部磨砂层收在标题栏内以 mask 平滑收尾，常驻透出模糊字、无横杠且不遮住设置可点行",
  [bundle, genHtml].every((s) =>
    s.includes(".st-bar::before {")
    && s.includes("height: var(--bar-h);")
    && !s.includes("height: calc(var(--bar-h) + 72px);")
    && s.includes("-webkit-backdrop-filter: blur(var(--bar-blur, 30px)) saturate(190%);")
    && s.includes("backdrop-filter: blur(var(--bar-blur, 30px)) saturate(190%);")
    && s.includes("mask-image: linear-gradient(to bottom, #000 0%, #000 calc(var(--bar-h) - 16px), transparent 100%);")
    && !s.includes(".st-bar::after")
    && s.includes("--bar-bg: rgba(255, 255, 255, 0.20);")
    && s.includes("--bar-bg: rgba(15, 17, 22, 0.28);")
    && s.includes("--bar-bg: rgba(30, 34, 44, 0.22);")));
ok("H103 设置列表不回显当前深浅值「浅色」，主题与外观页内三选一仍保留",
  [bundle, genHtml].every((s) =>
    s.includes('id="st-theme-val" hidden>浅色<')
    && !s.includes('val.textContent = mode === "follow"')
    && s.includes('data-mode="follow"') && s.includes('data-mode="light"') && s.includes('data-mode="dark"')));
ok("H104 液态玻璃导航高透强模糊并给选中项独立高亮胶囊，深浅色均生效",
  [bundle, genHtml].every((s) =>
    s.includes('.st-nav[data-style="liquid"] {')
    && s.includes('border-radius: 26px;')
    && s.includes('.st-nav[data-style="liquid"] .st-nav-b.is-on {')
    && s.includes('background: rgba(255, 255, 255, 0.50);')
    && s.includes('html[data-theme="dark"] .st-nav[data-style="liquid"] .st-nav-b.is-on {')
    && s.includes('background: rgba(255, 255, 255, 0.12);')
    && s.includes('html:not([data-theme]) .st-nav[data-style="liquid"] {')));
ok("H105 液态玻璃与普通悬浮两款导航等比收紧，标准贴底保持不变",
  [bundle, genHtml].every((s) =>
    s.includes('.st-nav[data-style="float"] {')
    && s.includes('left: 20px; right: 20px;')
    && s.includes('padding: 3px 5px; border-radius: 16px;')
    && s.includes('.st-nav[data-style="float"] .st-nav-b { min-height: 50px; }')
    && s.includes('left: 22px; right: 22px;')
    && s.includes('padding: 5px 6px; border-radius: 26px;')
    && s.includes('min-height: 52px; border-radius: 22px;')
    && s.includes('.st-nav[data-style="float"] .st-nav-b svg,')
    && s.includes('width: 22px; height: 22px;')
    && s.includes('min-height: 58px; padding: 4px 0;')));
ok("H106 议题修复：wasm 取消不抛异步 Uncaught，更新域名拒绝降级且校验失败换源重试",
  [tools, toolsGen].every((s) =>
    s.includes('if (state.cancelled) return;')
    && !/onProgress:\s*function\s*\(pct\)\s*\{[\s\S]{0,220}throw ce/.test(s))
  && java.includes('body.contains("Uncaught Error: cancelled")')
  && java.includes('private static final class HostNotAllowedException extends IOException')
  && java.includes('if (isNetError(e) || e instanceof HostNotAllowedException)')
  && java.includes('下载源校验不通过，换下一个: '));
ok("H107 取消补发定时器按推理轮次隔离，重开新一轮不会被旧定时器误杀",
  [tools, toolsGen].every((s) =>
    s.includes('runSeq: 0,')
    && s.includes('cancelTick: 0')
    && s.includes('function clearCancelTick()')
    && s.includes('var seq = state.runSeq;')
    && s.includes('if (!state.busy || state.runSeq !== seq) { clearCancelTick(); return; }')
    && (s.match(/state\.runSeq\+\+;/g) || []).length === 2));
ok("H108 诊断同步以关闭修复基线判定重开，积压旧数据不顶开已修议题",
  sync.includes('async function fixedVcOf(issue)')
  && sync.includes('matchAll(/<!--\\s*diag-fixed-vc:(\\d+)\\s*-->/g)')
  && sync.includes('plausibleVc(row.vc) > (await fixedVcOf(it) || vcOf(it.body))'));
ok("H109 更新桥禁止版本降级、限制地址长度并无条件比对包内版本",
  java.includes('if (expectCode <= 0 || expectCode > localCode + 5)')
  && java.includes('url.length() > 8192')
  && java.includes('ghUrl.length() > 8192')
  && java.includes('if (!getPackageName().equals(ap.packageName) || apCode != expectCode)')
  && java.includes('if (apkCodeOf(f) != code) return false;'));
ok("H110 下载与清单白名单拒绝 userinfo，与外链白名单一致",
  java.includes('|| u.getUserInfo() != null) return false;')
  && /private static boolean allowedHost\(URL u\) \{\s*\/\*[\s\S]{0,400}u\.getUserInfo\(\) != null\) return false;/.test(java)
  && /private static boolean isOfficialManifestUrl\(String url\) \{[\s\S]{0,260}u\.getUserInfo\(\) != null\) return false;/.test(java)
  && java.includes('if (url.trim().isEmpty() || !allowedHost(resolveUrl(url))) return false;'));
ok("H111 诊断同步表格字段与自动评论防标记注入，上报字段统一脱敏",
  sync.includes('return safeFence(oneLine(s, max).replace(/\\|/g, "\\\\|")) || "-";')
  && sync.includes('/^(再次出现|问题再次出现)[:：]/.test(b.trim())')
  && diag.includes('o.put("tag", redact(clip(tag == null ? "-" : tag, 64)));')
  && diag.includes('o.put("model", redact(clip((Build.MANUFACTURER + " " + Build.MODEL).trim(), 120)));')
  && diag.includes('if (!cos.isEmpty()) o.put("cos", redact(clip(cos, 64)));'));
ok("H112 白名单两端统一精确主机不放行子域，异常 versionCode 不顶开已修议题",
  !java.includes('h.endsWith("." + host)')
  && !java.includes('h.endsWith("." + ok)')
  && desktopMain.includes('OPEN_HOSTS.some((host) => h === host)')
  && sync.includes('function plausibleVc(v)')
  && sync.includes('plausibleVc(row.vc) > (await fixedVcOf(it) || vcOf(it.body))'));
ok("H113 历史照相册做：右上竖三点菜单含选择/视图/设置，视图级联沉浸与日期并持久保存",
  [bundle, genHtml].every((s) =>
    s.includes('id="st-hist-more"')
    && !s.includes('id="st-hist-search"') && !s.includes('hist-search-bar')
    && s.includes('width: 40px; height: 40px; padding: 0; border-radius: 50%;')
    && s.includes('<circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/>')
    && s.includes('id="st-hist-menu-pick"') && s.includes('id="st-hist-menu-view"')
    && s.includes('id="st-hist-menu-set"') && s.includes('id="st-hist-submenu"')
    && s.includes('>沉浸视图<') && s.includes('>日期视图<')
    && s.includes('data-view="immerse"') && s.includes('data-view="date"')
    && s.includes('histMenu.classList.add("is-sub")')
    && s.includes('background: #2c2c2e;')
    && s.includes('wow.upscale.histView')
    && s.includes('.st-layer.is-hist-immerse')
    && s.includes('function histDayOf(it)')
    && s.includes('return tr("hist_day_fmt")')
    && s.includes('.replace("{y}", String(d.getFullYear()))')
    && s.includes('tr("hist_pick_cancel")'))
  && bundle.includes('layer.classList.toggle("is-hist-immerse",'));
ok("H114 长按历史缩略图直接进入多选并选中该项，抑制后续点击且屏蔽系统长按菜单",
  [bundle, genHtml].every((s) =>
    s.includes('function bindHistLongPress(cell, it)')
    && s.includes('setTimeout(function () { timer = null; if (!moved) enterPick(); }, 500);')
    && s.includes('cell.addEventListener("contextmenu"')
    && s.includes('if (Date.now() - lastLongPressAt < 400) return;')
    && s.includes('-webkit-touch-callout: none;')
    && s.includes('pointer-events: none;')));
ok("H115 历史大图底部在「保存」左侧增加图标「删除」，确认后删当前这张并刷新",
  [bundle, genHtml].every((s) =>
    s.includes('.tool-view-btn.is-icon {')
    && s.includes('width: 44px; height: 44px; min-height: 44px; padding: 0;')
    && s.includes('.tool-view-btn.is-del,\n.tool-view-btn.is-save,\n.tool-view-btn.is-x {')
    && s.includes('background: #1f1f1f; color: #fff;')
    && s.includes('border: 1px solid rgba(255, 255, 255, 0.16);')
    && !s.includes('#9a989b')
    && !s.includes('.tool-view-btn.is-del { background:')
    && s.includes('id="tol-view-del" aria-label="删除" title="删除"')
    && s.includes('id="tol-view-save" aria-label="保存" title="保存"')
    && s.indexOf('id="tol-view-del"') < s.indexOf('id="tol-view-save"')
    && s.includes('M9.6 9.4v6.1M12 9.4v6.1M14.4 9.4v6.1')
    && s.includes('M7.8 10.4 12 14.8l4.2-4.4')
    && !s.includes('id="tol-view-del">删除</button>')
    && !s.includes('id="tol-view-save">保存</button>')
    && s.includes('var viewDel = document.getElementById("tol-view-del");')
    && s.includes('confirmAsk(tr("hist_del_one_title"), "", tr("delete_short"), tr("confirm_no"), true)')
    && s.includes('#st-cf .st-dlg-p:empty { display: none; }')
    && s.includes('.st-modal.is-bottom-confirm {')
    && s.includes('display: grid; grid-template-columns: 1fr 1fr; gap: 12px;')
    && s.includes('#st-cf.st-modal.is-bottom-confirm .st-dlg-p:empty + .st-dlg-btn { margin-top: 0; grid-row: 2; }')
    && s.includes('#st-cf.st-modal.is-bottom-confirm .st-dlg-p:empty + .st-dlg-btn + .st-dlg-sub .st-dlg-link { grid-row: 2; }')
    && s.includes('.st-modal.is-bottom-confirm .st-dlg-link { grid-column: 1; grid-row: 3; }')
    && s.includes('.st-modal.is-bottom-confirm .st-dlg-btn { grid-column: 2; grid-row: 3; color: #e54535; }')
    && s.includes('.st-modal.is-bottom-confirm .st-dlg-sub { display: contents; }')
    && s.includes('cf.classList.remove("is-bottom-confirm");')
    && s.includes('cf.classList.toggle("is-bottom-confirm", !!bottom);')
    && s.includes('native("historyDelete", id);')
    && s.includes('if (typeof loadHist === "function") loadHist();'))
  && (i18n.match(/hist_del_one_title:/g) || []).length === 11);
ok("H116 历史大图关闭按钮移至左上角，汉字改为叉号图标",
  [bundle, genHtml].every((s) =>
    s.includes('.tool-view-top { display: flex; justify-content: flex-start;')
    && s.includes('.tool-view-btn.is-del,\n.tool-view-btn.is-save,\n.tool-view-btn.is-x {')
    && s.includes('id="tol-view-x" aria-label="关闭" title="关闭"')
    && s.includes('M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5')
    && !s.includes('id="tol-view-x">关闭</button>')));
ok("H117 设置内二级功能页左上角显示返回键，主设置页与历史页保持隐藏",
  [bundle, genHtml].every((s) =>
    s.includes('.st-back {\n  display: none;')
    && s.includes('#st-theme .st-back, #st-lang .st-back, #st-perf .st-back,')
    && s.includes('#st-diag .st-back, #st-support .st-back, #st-thanks .st-back { display: flex; }')
    && !s.includes('#st-main .st-back')
    && !s.includes('#st-hist .st-back')));
ok("H118 清缓存真正删掉 ncnn 临时大图，占用统计排除清不掉的待装包",
  java.includes('if (!ncnnLive || !bridge.ncnnRunning) wipeNcnnCache(rfInCache ? rf : null);')
  && java.includes('private void wipeNcnnCache(File rf)')
  && java.includes('private static void wipeNcnnCacheTree(File dir, File keep)')
  && java.includes('keep.getPath().startsWith(c.getPath() + File.separator)')
  && java.includes('if (!isProtectedApk(u)) n += dirSize(u);'));
ok("H119 清缓存只保留未交付 result.png 本身，同目录 mid*.png 一并删除，外部缓存口径一致",
  java.includes('if (keepParent != null && c.equals(keepParent))')
  && java.includes('for (File s : siblings) if (!keep.equals(s)) deleteTree(s);')
  && java.includes('if ("update".equals(e.getName()))')
  && (java.match(/if \(!isProtectedApk\(u\)\) n \+= dirSize\(u\);/g) || []).length === 2);
ok("H120 历史页三点菜单与日期分组文案走多语言字典，11 语言逐条对齐",
  [bundle, genHtml].every((s) =>
    s.includes('tr("hist_pick_cancel")')
    && s.includes('tr("hist_no_date")')
    && s.includes('tr("hist_day_fmt")')
    && s.includes('<span>沉浸视图</span>')
    && s.includes('<span>日期视图</span>'))
  && ["hist_menu_view", "hist_view_immerse", "hist_view_date",
      "hist_pick_cancel", "hist_no_date", "hist_day_fmt"]
      .every((k) => (i18n.match(new RegExp(k + ":", "g")) || []).length === 11));
ok("H121 历史页点「视图」恢复父菜单显示，沉浸/日期视图选项可见",
  [bundle, genHtml].every((s) => {
    const i = s.indexOf("if (histMenuView && histSubmenu)");
    const j = s.indexOf("if (histSubmenu) {", i);
    const block = i >= 0 && j > i ? s.slice(i, j) : "";
    return block.includes("closeHistMenu();")
      && block.includes("histMenu.hidden = false;")
      && block.includes("histSubmenu.hidden = false;")
      && block.indexOf("closeHistMenu();") < block.indexOf("histMenu.hidden = false;");
  }));

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`回归断言: ${pass} 通过, ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.error("  FAIL " + f);
  process.exit(1);
}

function requireUncached(p) {
  delete require.cache[require.resolve(p)];
  return require(p);
}
