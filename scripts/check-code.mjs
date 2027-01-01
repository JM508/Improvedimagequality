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
  && bundle.includes('confirmAsk(tr("hist_clear_title"), tr("hist_clear_msg"), tr("hist_yes"), tr("hist_no"))')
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
  java.includes("if (okOut != null) okOut[0] = true;\n          return msg;")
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
  + "\nexport { main, sigOf, safeFence, safeCell, safeAtom, reportTimeOf, vcOf, buildBody };\n";
const testMod = path.join(TMP, "diag-sync-test.mjs");
fs.writeFileSync(testMod, src, "utf8");
process.env.DIAG_KEY = "test-key";
process.env.GITHUB_TOKEN = "test-token";
process.env.GITHUB_REPOSITORY = "JM508/Improvedimagequality";
process.env.DIAG_API = "https://example.invalid/.cloud/database/rest";
const ds = await import(pathToFileURL(testMod).href);
eq("safeCell 管道与换行", ds.safeCell("a|b\nc"), "a\\|b c");
ok("safeFence 围栏与注释中和", !ds.safeFence("```\n<!-- diag-sig:abc -->\n</details>~~~").includes("<!--"));
eq("vcOf 提取", ds.vcOf("| 应用版本 | 2.4（vc46） |"), 46);
eq("reportTimeOf +08:00", new Date(ds.reportTimeOf({ ts: "2026-12-22 10:00:00.000" })).toISOString(),
  "2026-12-22T02:00:00.000Z");
ok("sigOf OOM 归一化",
  ds.sigOf({ level: "ERROR", tag: "Infer", msg: "Failed to allocate 65019064 bytes" })
  === ds.sigOf({ level: "ERROR", tag: "Infer", msg: "Failed to allocate 17034244 bytes" }));
ok("buildBody 含去重标记",
  ds.buildBody({ level: "ERROR", tag: "Update", msg: "x" }, "0123456789abcdef")
    .includes("<!-- diag-sig:0123456789abcdef -->"));

function mockFetch({ issues, commentStatus = 200, patchStatus = 200, createStatus = 201 }) {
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
    else if (u.includes("/issues/") && u.includes("/comments")) { status = commentStatus; data = {}; }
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
has("H6 ncnn 子进程超时强杀", "android-app/app/src/main/java/com/wow/upscale/MainActivity.java",
  ["NCNN_TIMEOUT_MS = 10 * 60 * 1000L", "proc.waitFor(NCNN_TIMEOUT_MS, TimeUnit.MILLISECONDS)",
   "errLines.addLast(\"timeout\")"]);
let deskTestOk = true;
try { execFileSync(process.execPath, ["scripts/test-desktop.mjs"], { cwd: ROOT, stdio: "pipe" }); }
catch (e) { deskTestOk = false; fails.push("H7 桌面端回归测试: " + String(e.stderr || e).slice(0, 200)); }
ok("H7 桌面端本地服务与 Electron 配置回归测试", deskTestOk);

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
