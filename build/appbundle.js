/* 生成「画质提升」的独立应用包。包里只有这一个工具，站点的头尾、壁纸、
   返回链接、别的页面统统不带。桌面版和安卓版用的是同一个包。

     _appbundle/
       tools.js                      交互逻辑，和网站同一份
       tools/upscale/index.html      工具页，本脚本生成
       tools/upscale/upscalejs.es.js 库
       tools/upscale/js/*            onnxruntime wasm
       tools/upscale/models/...      两个 ONNX 模型

   样式不另写一套。site.css 末尾那段 .tool-* 直接截过来，再补站点主题变量的
   浅深两套取值。网站改了工具样式，重跑一次就同步了。

   用法：node build/appbundle.js
*/
const fs = require("fs");
const path = require("path");
const { I18N, LANG_ALIAS } = require("./i18n-data.js");
const { NATIVE_I18N } = require("./native-i18n-data.js");
const { localizeTools } = require("./localize-tools.js");

/* 支持者/打赏感谢名单：显示在「支持开发」页右上角「感谢名单」里。
   直接往数组里加人即可，支持两种写法：
     "昵称"
     { name: "昵称", note: "一句留言" }
   留空时页面显示空状态提示。 */
const SUPPORTERS = [];

const HERE = __dirname;
const ROOT = path.resolve(HERE, "..");
/* 应用自包含源码根。构建只读这里，不碰站点仓库 repo/：
   单拿这个应用仓库就能独立生成应用包，不依赖 Hugo、不依赖站点源码 checkout。 */
const SRC = path.join(ROOT, "_appsrc");
const OUT = path.join(ROOT, "_appbundle");

/* 升级 APK 时这些偏好必须原样留下。它们平时在 WebView 的 localStorage 里，
   升级本身不会清；这里再给原生 SharedPreferences 留一份镜像。万一系统单独
   回收了 WebView 数据（或清缓存时被顺手带走），启动引导会把缺的键补回来。
   只包含偏好键，不碰历史图片、诊断日志这些本来就在 filesDir 的数据。 */
const SETTING_KEYS = [
  "wow.upscale.theme",
  "wow.upscale.lang",
  "wow.upscale.notify",
  "wow.upscale.keepawake",
  "wow.upscale.autoReportDiag",
  "wow.upscale.perf",
  "wow.upscale.autoUpdate",
  "wow.upscale.autoCleanApk",
  "wow.upscale.skipVer",
  "wow.upscale.onboarded",
  "wow.upscale.navStyle"
];
const SETTING_KEYS_SRC = JSON.stringify(SETTING_KEYS);

/* 语言选择显示名：设置页与首次启动引导页共用一份，新增语言只改这里 */
const LANG_LABELS = {
  follow: "跟随系统", "zh-CN": "简体中文", "zh-TW": "繁體中文",
  en: "English", ja: "日本語", es: "Español", hi: "हिन्दी",
  ru: "Русский", fr: "Français", pt: "Português", vi: "Tiếng Việt", id: "Bahasa Indonesia"
};

/* 引导页首屏图标：与应用 launcher 图标完全一致（原子形 logo），
   以 data URI 内联进生成包，避免 WebView 虚拟域名多一次资源请求。 */
const OB_ICON = "data:image/png;base64," +
  fs.readFileSync(path.join(SRC, "ob-icon.png")).toString("base64");

function must(cond, msg) {
  if (!cond) throw new Error(msg);
}

/* 1. 样式：站点工具页样式块，已固化在 _appsrc/page-tool.css */
function toolCss() {
  return fs.readFileSync(path.join(SRC, "page-tool.css"), "utf8");
}

/* 2. 结构：工具页 DOM 与使用说明，已固化在 _appsrc/page-tool.json。
      { html: 抠掉站点元素后的 .tool-root, about: 放进「关于→使用说明」的列表 } */
function toolMarkup() {
  return JSON.parse(fs.readFileSync(path.join(SRC, "page-tool.json"), "utf8"));
}

/* 3. 应用设置层
   这层只进应用包。浏览器里的工具页用不着「清缓存」「应用主题」这类东西。
   交互改为底部导航栏「功能 / 历史 / 设置」，设置页照手机系统设置的样子做：
   浅灰底、白卡片、分组小标题、右边箭头。颜色都复用站点主题变量，
   手动切深浅靠 html[data-theme]，主题色靠 --accent。 */

/* 底部导航栏：功能 / 历史 / 设置。图标照参考图用线框房子、时钟与八齿齿轮，
   选中时房子/齿轮填成实心黑，与示例视频一致；三种样式由 data-style 控制。 */
const NAV_HTML = `
<nav class="st-nav" id="st-nav" data-style="flat" aria-label="主导航">
  <button type="button" class="st-nav-b is-on" data-nav="home" id="nav-home" aria-current="page">
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <path class="nav-ico" fill-rule="evenodd"
            d="M12 3.1 3 10.2V20a1 1 0 0 0 1 1h5v-6.2a3 3 0 0 1 6 0V21h5a1 1 0 0 0 1-1v-9.8L12 3.1Z"/>
    </svg>
    <span>功能</span>
  </button>
  <button type="button" class="st-nav-b" data-nav="hist" id="nav-hist">
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <circle class="nav-ico" cx="12" cy="12" r="9"/>
      <path class="nav-ico" d="M12 7v5.2l3.4 2"/>
    </svg>
    <span>历史</span>
  </button>
  <button type="button" class="st-nav-b" data-nav="set" id="nav-set">
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <path class="nav-ico" fill-rule="evenodd"
            d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.48.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87a.49.49 0 0 0 .12.61l2.03 1.58a7.2 7.2 0 0 0 0 1.88l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32a.49.49 0 0 0 .59.22l2.39-.96c.49.37 1.03.7 1.62.94l.36 2.54a.48.48 0 0 0 .48.41h3.84a.48.48 0 0 0 .48-.41l.36-2.54c.59-.24 1.13-.57 1.62-.94l2.39.96a.49.49 0 0 0 .59-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.03-1.58ZM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2Z"/>
    </svg>
    <span>设置</span>
  </button>
</nav>
`;

const SETTINGS_CSS = `
/* ══ 应用设置（只出现在桌面 / 安卓包里，站点不加载） ══
   形状照手机系统设置：浅灰底 + 白卡片 + 灰色分组标题 + 右侧箭头，
   行高 56、分割线从左侧 16px 起。 */
.tool-root { position: relative; }

/* ══ 底部导航栏：功能 / 历史 / 设置 ══
   默认标准贴底（白色通栏 + 顶部细线，参考视频）；整条可点击，
   二级设置页通过 nav.hidden 收起，避免占据屏幕且误触。
   data-style = flat（标准贴底，默认）/ float（普通悬浮）/ liquid（液态玻璃）。 */
.st-nav {
  position: fixed; z-index: 85;
  left: 0; right: 0; bottom: 0;
  display: flex; align-items: center; justify-content: space-around;
  gap: 0; touch-action: manipulation;
  background: var(--entry, #fff);
  border-top: 1px solid var(--border, #e3e5e9);
  padding: 2px 4px calc(2px + var(--sab, env(safe-area-inset-bottom, 0px)));
  box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.05);
}
.st-nav[hidden] { display: none !important; }
.st-nav-b {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 3px; flex: 1 1 0; min-width: 0; min-height: 58px; padding: 4px 0;
  font: inherit; font-size: 11.5px; font-weight: 500;
  color: var(--secondary, #8e8e93);
  background: transparent; border: 0; border-radius: 12px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  transition: color 0.16s ease;
}
.st-nav-b[hidden] { display: none; }
.st-nav-b svg { display: block; transform-origin: 50% 50%; }
/* 点击弹跳：照参考视频「缩到 0 并变淡 → 短暂停顿 → 弹出到 1.22 倍并恢复黑 → 阻尼回弹」，
   只动图标、文字保持不动；功能 / 历史 / 设置共用，每次点击重播，连点同按钮也有效。 */
@keyframes stNavTapPop {
  0%, 16% { transform: scale(1); opacity: 1; }
  28% { transform: scale(0.72); opacity: 0.45; }
  42% { transform: scale(0.28); opacity: 0.15; }
  48%, 58% { transform: scale(0); opacity: 0; }
  72% { transform: scale(1.22); opacity: 0.82; }
  80% { transform: scale(1.18); opacity: 1; }
  88% { transform: scale(1.10); opacity: 1; }
  94% { transform: scale(1.04); opacity: 1; }
  100% { transform: scale(1); opacity: 1; }
}
.st-nav-b.is-popping svg {
  animation: stNavTapPop 700ms cubic-bezier(0.22, 0.61, 0.36, 1) both;
}
.st-nav-b .nav-ico {
  fill: none; stroke: currentColor; stroke-width: 1.8;
  stroke-linecap: round; stroke-linejoin: round;
  transition: fill 0.16s ease, stroke-width 0.16s ease;
}
/* 选中态：图标填成实心（时钟保持线框以免糊掉指针）；
   选中色用主题蓝 --primary（固定蓝，不受动态取色影响），深浅色主题下都为蓝色且清晰 */
.st-nav-b.is-on { color: var(--primary, #4f8cff); font-weight: 600; }
.st-nav-b.is-on .nav-ico { fill: currentColor; stroke: currentColor; }
.st-nav-b[data-nav="hist"] .nav-ico,
.st-nav-b[data-nav="hist"].is-on .nav-ico { fill: none; stroke-width: 2.1; }
.st-nav-b:active { opacity: 0.65; }
/* 标准贴底：通栏贴底，顶部细分割线 */
.st-nav[data-style="flat"] {
  padding: 2px 4px calc(2px + var(--sab, env(safe-area-inset-bottom, 0px)));
  background: var(--entry, #fff);
  border-top: 1px solid var(--border, #e3e5e9);
  border-radius: 0;
  box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.05);
}
/* 普通悬浮：实心不透明白色圆角卡片，清晰实线边框，完全无磨砂 */
.st-nav[data-style="float"] {
  left: 20px; right: 20px;
  bottom: calc(14px + var(--sab, env(safe-area-inset-bottom, 0px)));
  padding: 3px 5px; border-radius: 16px;
  background: var(--entry, #fff);
  border: 1.5px solid #cfd4dc;
  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.10);
}
html[data-theme="dark"] .st-nav[data-style="float"] {
  border-color: #3c424d;
}
/* 两款悬浮导航统一收紧：图标 22px、按钮更矮、间距更紧，视觉更轻巧 */
.st-nav[data-style="float"] .st-nav-b,
.st-nav[data-style="liquid"] .st-nav-b { font-size: 11px; gap: 2px; padding: 3px 0; }
.st-nav[data-style="float"] .st-nav-b svg,
.st-nav[data-style="liquid"] .st-nav-b svg { width: 22px; height: 22px; }
.st-nav[data-style="float"] .st-nav-b { min-height: 50px; }
/* 液态玻璃（仿系统级液态玻璃）：极低 alpha 强模糊透出底层内容，
   彩光只限定在胶囊自身内部，绝不染到页面与导航栏以外的空白区域；
   选中项再叠一枚独立高亮胶囊，与普通悬浮彻底区分。 */
.st-nav[data-style="liquid"] {
  left: 22px; right: 22px;
  bottom: calc(12px + var(--sab, env(safe-area-inset-bottom, 0px)));
  padding: 5px 6px; border-radius: 26px;
  background: rgba(255, 255, 255, 0.16);
  background-image: linear-gradient(110deg, rgba(79, 140, 255, 0.10), rgba(168, 120, 255, 0.08) 52%, rgba(64, 200, 190, 0.07));
  -webkit-backdrop-filter: blur(34px) saturate(190%);
  backdrop-filter: blur(34px) saturate(190%);
  border: 1px solid rgba(255, 255, 255, 0.52);
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.10),
              inset 0 1px 0 rgba(255, 255, 255, 0.90),
              inset 0 -1px 0 rgba(255, 255, 255, 0.28);
}
@media (prefers-color-scheme: dark) {
  html:not([data-theme]) .st-nav[data-style="liquid"] {
    background: rgba(30, 34, 44, 0.18);
    background-image: linear-gradient(110deg, rgba(79, 140, 255, 0.08), rgba(168, 120, 255, 0.07) 52%, rgba(64, 200, 190, 0.05));
    border-color: rgba(255, 255, 255, 0.16);
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.42),
                inset 0 1px 0 rgba(255, 255, 255, 0.20);
  }
}
html[data-theme="dark"] .st-nav[data-style="liquid"] {
  background: rgba(30, 34, 44, 0.18);
  background-image: linear-gradient(110deg, rgba(79, 140, 255, 0.08), rgba(168, 120, 255, 0.07) 52%, rgba(64, 200, 190, 0.05));
  border-color: rgba(255, 255, 255, 0.16);
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.42),
              inset 0 1px 0 rgba(255, 255, 255, 0.20);
}
/* 选中项独立高亮胶囊：比玻璃底更实，像浮在液态玻璃上的一枚磨砂圆片 */
.st-nav[data-style="liquid"] .st-nav-b {
  min-height: 52px; border-radius: 22px;
  transition: color 0.16s ease, background 0.2s ease;
}
.st-nav[data-style="liquid"] .st-nav-b.is-on {
  background: rgba(255, 255, 255, 0.50);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.88),
              0 2px 8px rgba(0, 0, 0, 0.06);
}
html[data-theme="dark"] .st-nav[data-style="liquid"] .st-nav-b.is-on {
  background: rgba(255, 255, 255, 0.12);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
}

/* 外观页「导航栏样式」：与设置卡片同款白底圆角行 + 白色圆角下拉菜单，选中项打勾 */
.st-nav-style-wrap { position: relative; margin: 0 0 12px; }
.st-nav-style-row {
  display: flex; align-items: center; gap: 10px;
  width: 100%; min-height: 58px; padding: 12px 14px 12px 16px;
  font: inherit; font-size: 16px; font-weight: 400;
  color: var(--text, #1a1c1f); text-align: left;
  background: var(--entry, #fff); border: 0; border-radius: 10px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-nav-style-row:active { background: rgba(127, 127, 127, 0.08); }
.st-nav-style-val {
  margin-left: auto; font-size: 15px; font-weight: 400; white-space: nowrap;
  color: var(--secondary, #8e8e93);
}
.st-nav-style-chev { flex: 0 0 auto; width: 18px; height: 18px; opacity: 0.5; }
.st-nav-pop {
  position: absolute; z-index: 5; right: 0; top: calc(100% + 6px);
  width: min(260px, 100%); padding: 6px;
  background: var(--entry, #fff); border: 1px solid var(--border, #e3e5e9);
  border-radius: 12px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.14);
}
.st-nav-pop[hidden] { display: none; }
.st-nav-pop-b {
  display: flex; align-items: center; justify-content: space-between;
  width: 100%; min-height: 50px; padding: 0 14px;
  font: inherit; font-size: 16px; color: var(--text, #1a1c1f);
  background: transparent; border: 0; border-radius: 8px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-nav-pop-b[aria-selected="true"] { font-weight: 600; }
.st-nav-pop-tick { width: 22px; height: 22px; visibility: hidden; }
.st-nav-pop-b[aria-selected="true"] .st-nav-pop-tick { visibility: visible; }

.st-layer {
  position: fixed; inset: 0; z-index: 80;
  overflow-y: auto; -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  padding-bottom: calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 88px);
  background: var(--page, #f3f4f6);
  color: var(--text, #1a1c1f);
}
.st-layer[hidden] { display: none; }
.st-page { width: 100%; max-width: 560px; margin: 0 auto; }
.st-page[hidden] { display: none; }

/* 标题栏：主设置页与历史页靠系统返回键 / 底部导航切页，标题靠左上角；
   设置内二级页（主题、语言、性能、诊断、支持、致谢）显示左上角返回键。
   磨砂层严格收在标题栏高度内，并用 mask 在底边 16px 平滑归零：
   既始终能透出模糊的字，又不向下探出遮住设置里可点开的功能行，也没有硬横杠。 */
.st-bar {
  position: sticky; top: 0; z-index: 3;
  display: flex; align-items: center;
  --bar-h: calc(52px + max(0px, calc(var(--sat, env(safe-area-inset-top, 0px)) - 8px)));
  height: var(--bar-h);
  padding: max(0px, calc(var(--sat, env(safe-area-inset-top, 0px)) - 8px)) 16px 0;
  background: transparent;
}
.st-bar::before {
  content: ""; position: absolute; left: 0; right: 0; top: 0;
  height: var(--bar-h);
  background: var(--bar-bg, rgba(255, 255, 255, 0.26));
  -webkit-backdrop-filter: blur(var(--bar-blur, 30px)) saturate(190%);
  backdrop-filter: blur(var(--bar-blur, 30px)) saturate(190%);
  -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(var(--bar-h) - 16px), transparent 100%);
  mask-image: linear-gradient(to bottom, #000 0%, #000 calc(var(--bar-h) - 16px), transparent 100%);
  pointer-events: none; z-index: -1;
}
.st-title {
  flex: 1 1 auto; min-width: 0; margin: 0; text-align: left;
  font-size: 20px; font-weight: 700; letter-spacing: 0.02em;
}
.st-back {
  display: none; flex: 0 0 auto; align-items: center; justify-content: center;
  width: 44px; height: 44px; padding: 0;
  color: var(--text, #1a1c1f);
  background: transparent; border: 0; border-radius: 12px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-back:active { background: rgba(127, 127, 127, 0.14); }
#st-theme .st-back, #st-lang .st-back, #st-perf .st-back,
#st-diag .st-back, #st-support .st-back, #st-thanks .st-back { display: flex; }

.st-body { padding: 2px 16px 0; }
.st-group {
  margin: 20px 4px 8px;
  font-size: 13px; font-weight: 400;
  color: var(--secondary, #8e8e93);
}
.st-card { overflow: hidden; background: var(--entry, #fff); border-radius: 10px; }
.st-row {
  position: relative;
  display: flex; align-items: center; gap: 10px;
  width: 100%; min-height: 58px; padding: 12px 14px 12px 16px;
  font: inherit; color: inherit; text-align: left;
  background: transparent; border: 0; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.st-row + .st-row::before {
  content: ""; position: absolute; top: 0; left: 16px; right: 0; height: 1px;
  background: var(--border, #e5e5e7);
}
.st-row:active { background: rgba(127, 127, 127, 0.1); }
.st-row-static, .st-row-static:active { background: transparent; cursor: default; }
/* .st-row 自己带 display:flex，把 [hidden] 的 display:none 盖掉了，补一条 */
.st-row[hidden] { display: none; }
.st-row-t {
  flex: 1 1 auto; min-width: 0;
  display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px;
  font-size: 16px; line-height: 1.4;
}
.st-row-s { font-size: 12.5px; line-height: 1.4; color: var(--secondary, #8e8e93); }
/* 标题一行、小字另起一行（保存目录 / 通知栏进度 / 导出日志用） */
.st-row-t.is-col { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; }
.st-row-t.is-col .st-row-s { display: block; }
.st-row-v { flex: 0 0 auto; font-size: 15px; color: var(--secondary, #8e8e93); }
.st-chev { flex: 0 0 auto; width: 18px; height: 18px; opacity: 0.5; }

/* 主题色：图标 + 标题一行，点标题收起/展开下面的动态色彩 */
.st-tone-h {
  display: flex; align-items: center; gap: 12px;
  width: 100%; min-height: 60px; padding: 12px 16px;
  font: inherit; color: inherit; text-align: left;
  background: transparent; border: 0; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.st-tone-h:active { background: rgba(127, 127, 127, 0.08); }
.st-tone-i { flex: 0 0 auto; width: 24px; height: 24px; color: var(--accent, #0a84ff); }
.st-tone-t { flex: 1 1 auto; font-size: 16px; font-weight: 600; }
.st-tone-c { transition: transform 0.2s ease; }
.st-tone-h[aria-expanded="false"] .st-tone-c { transform: rotate(180deg); }
.st-tone-b { border-top: 1px solid var(--border, #e5e5e7); }
.st-tone-b[hidden] { display: none; }
/* 展开后第一行不再画分隔线，上面那条已经画过了 */
.st-tone-b .st-row::before { display: none; }

/* 外观模式：说明一行 + 三段并排的选择块 */
.st-hint {
  margin: 0; padding: 14px 16px 12px;
  font-size: 13.5px; line-height: 1.45;
  color: var(--secondary, #8e8e93);
}
.st-seg { display: flex; gap: 8px; padding: 0 14px 14px; }
.st-seg-b {
  flex: 1 1 0; min-width: 0; min-height: 54px; padding: 0 8px;
  font: inherit; font-size: 14.5px; font-weight: 600;
  color: var(--text, #1a1c1f);
  background: transparent; border: 1px solid var(--border, #d8dbe0);
  border-radius: 10px; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 0.16s ease, color 0.16s ease;
}
.st-seg-b:active { filter: brightness(0.97); }
.st-seg-b[aria-checked="true"] {
  color: var(--accent, #0a84ff);
  background: var(--accent-soft, rgba(10, 132, 255, 0.14));
  border-color: transparent;
}

/* 诊断日志页 */
.st-diag-desc {
  margin: 4px 4px 12px; font-size: 12.5px; line-height: 1.55;
  color: var(--secondary, #8e8e93);
}
.st-diag-opt { margin-bottom: 12px; }
.st-diag-opt[hidden] { display: none; }
.st-diag-fold {
  display: flex; align-items: center; justify-content: space-between;
  width: 100%; min-height: 44px; padding: 0 12px; margin: 0 0 8px;
  font: inherit; font-size: 13.5px; font-weight: 600; text-align: left;
  color: var(--text, #1a1c1f); background: var(--entry, #fff);
  border: 0; border-radius: 10px; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.st-diag-fold .st-chev { color: var(--secondary, #8e8e93); transition: transform 0.16s ease; }
.st-diag-fold[aria-expanded="true"] .st-chev { transform: rotate(90deg); }
.st-diag-fold[hidden] { display: none; }
.st-diag-fold-n { margin-left: 6px; font-weight: 500; font-size: 12.5px; color: var(--secondary, #8e8e93); }
.st-diag-env {
  margin: 0 0 12px; padding: 12px; border-radius: 10px;
  background: var(--entry, #fff);
  font: 11.5px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: pre-wrap; word-break: break-all;
  color: var(--text, #1a1c1f);
}
.st-diag-acts { display: flex; gap: 8px; margin-bottom: 16px; }
.st-diag-btn {
  flex: 1 1 0; min-width: 0; min-height: 44px; padding: 0 6px;
  font: inherit; font-size: 13.5px; font-weight: 600;
  color: var(--text, #1a1c1f); background: var(--entry, #fff);
  border: 1px solid var(--border, #e5e5e7); border-radius: 10px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-diag-btn:active { filter: brightness(0.97); }
.st-diag-btn.is-primary {
  color: var(--accent, #0a84ff);
  background: var(--accent-soft, rgba(10, 132, 255, 0.14));
  border-color: transparent;
}
.st-diag-btn:disabled { opacity: 0.45; }
.st-diag-list { overflow: hidden; background: var(--entry, #fff); border-radius: 10px; }
.st-diag-item { padding: 0; }
.st-diag-item + .st-diag-item { border-top: 1px solid var(--border, #e5e5e7); }
.st-diag-hd {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; padding: 10px 12px; margin: 0;
  font: inherit; color: inherit; text-align: left; background: none; border: 0;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-diag-hd .st-diag-meta { flex: 1 1 auto; min-width: 0; flex-wrap: wrap; }
.st-diag-arrow {
  flex: 0 0 auto; color: var(--secondary, #8e8e93);
  transition: transform 0.16s ease;
}
.st-diag-item.is-open .st-diag-arrow { transform: rotate(90deg); }
.st-diag-meta {
  display: flex; gap: 8px; align-items: baseline;
  font: 11.5px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--secondary, #8e8e93);
}
.st-diag-lv { font-weight: 700; color: var(--secondary, #8e8e93); }
.st-diag-lv.is-warn { color: #b26a00; }
.st-diag-lv.is-error, .st-diag-lv.is-crash { color: #c62828; }
html[data-theme="dark"] .st-diag-lv.is-warn { color: #e0a040; }
html[data-theme="dark"] .st-diag-lv.is-error,
html[data-theme="dark"] .st-diag-lv.is-crash { color: #ff8a80; }
.st-diag-msg {
  margin: 0; padding: 0 12px 10px; font-size: 13px; line-height: 1.45;
  white-space: pre-wrap; word-break: break-word;
}
.st-diag-item:not(.is-open) .st-diag-msg {
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.st-diag-empty {
  margin: 0; padding: 24px 16px; text-align: center;
  font-size: 13px; color: var(--secondary, #8e8e93);
}

/* 性能与内存保护页 */
.st-sel {
  flex: 0 0 auto; min-width: 92px; min-height: 34px; padding: 0 8px;
  font: inherit; font-size: 14px;
  color: var(--text, #1a1c1f);
  background: var(--tertiary, #f2f3f5);
  border: 1px solid var(--border, #e0e0e0); border-radius: 8px;
  -webkit-appearance: none; appearance: none;
}

/* 语言选项行：右端的对勾只在选中项显示 */
.st-lang-row { cursor: pointer; }
.st-lang-tick { flex: 0 0 auto; color: var(--accent, #0a84ff); visibility: hidden; }
.st-lang-row.is-on .st-lang-tick { visibility: visible; }
/* 语言页：正文区撑满整页，让 AI 翻译说明贴在页面最下方并水平居中 */
#st-lang:not([hidden]) { display: flex; flex-direction: column; min-height: 100%; }
#st-lang .st-body { display: flex; flex-direction: column; flex: 1 1 auto; }
.st-lang-note {
  display: flex; align-items: center; justify-content: center; gap: 8px;
  margin: auto 4px 0; padding-top: 28px;
  font-size: 12px; line-height: 1.5; text-align: center;
  color: var(--secondary, #8e8e93);
}
.st-lang-note[hidden] { display: none; }
.st-lang-note svg { flex: 0 0 auto; }

/* 开关：51×31 的胶囊，27 的滑块，深色下也是这一套 */
.st-sw {
  position: relative; flex: 0 0 auto;
  width: 51px; height: 31px; padding: 0; margin: 0;
  background: rgba(120, 120, 128, 0.32);
  border: 0; border-radius: 999px; cursor: pointer;
  transition: background-color 0.22s ease;
  -webkit-tap-highlight-color: transparent;
}
.st-sw.is-on { background: var(--accent, #0a84ff); }
.st-sw[aria-disabled="true"] { opacity: 0.45; cursor: default; }
.st-sw-k {
  position: absolute; top: 2px; left: 2px;
  width: 27px; height: 27px; border-radius: 50%;
  background: #fff;
  box-shadow: 0 3px 8px rgba(0, 0, 0, 0.15), 0 1px 1px rgba(0, 0, 0, 0.16);
  transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.3, 1);
}
.st-sw.is-on .st-sw-k { transform: translateX(20px); }

.st-toast {
  /* 抬高到底部导航上方：三种样式（贴底 63px / 悬浮 80px / 玻璃 76px）
     都留间距，不再压住导航图标与文字 */
  position: fixed; left: 50%; bottom: calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 92px);
  z-index: 120; max-width: 78vw;
  margin: 0; padding: 10px 18px;
  font-size: 13px; line-height: 1.4; color: #fff;
  background: rgba(30, 30, 34, 0.92); border-radius: 999px;
  opacity: 0; pointer-events: none;
  transform: translate(-50%, 10px);
  transition: opacity 0.2s ease, transform 0.2s ease;
}
.st-toast.is-on { opacity: 1; transform: translate(-50%, 0); }

/* 说明页：从工具页搬过来的列表，塞进卡片 */
.st-about-card { padding: 16px 18px 18px; }
.st-about-card .tool-list { padding-left: 16px; font-size: 13.5px; line-height: 1.9; }
.st-about-card .tool-list li + li { margin-top: 8px; }

/* 发现新版本：底部弹出（bottom sheet）；确认弹窗仍居中 */
.st-modal {
  position: fixed; inset: 0; z-index: 200;
  display: flex; align-items: center; justify-content: center;
  padding: 24px; background: rgba(0, 0, 0, 0.42);
}
.st-modal[hidden] { display: none; }
.st-modal.st-sheet { align-items: flex-end; padding: 0; }
.st-dlg {
  width: 100%; max-width: 320px;
  padding: 22px 20px 16px;
  background: var(--entry, #fff);
  border-radius: 16px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.28);
  animation: st-pop 0.18s ease-out;
}
/* 底部弹出：贴底、顶部圆角、垫安全区，从屏幕下沿滑上来。
   固定占 65vh，日志少时也到 65%；内容放不下时只滚日志区，标题/按钮始终可见。 */
.st-modal.st-sheet .st-dlg {
  max-width: 560px;
  padding: 10px 20px calc(14px + var(--sab, env(safe-area-inset-bottom, 0px)));
  border-radius: 20px 20px 0 0;
  height: 65vh; max-height: 65vh; overflow-y: auto;
  display: flex; flex-direction: column;
  box-shadow: 0 -12px 40px rgba(0, 0, 0, 0.24);
  animation: st-up 0.26s cubic-bezier(0.22, 0.8, 0.24, 1);
}
.st-modal.st-sheet .st-dlg > * { flex: 0 0 auto; }
.st-modal.st-sheet .st-dlg > .st-dlg-log { flex: 1 1 auto; min-height: 0; }
.st-dlg-grab {
  display: block; width: 36px; height: 4px; margin: 0 auto 14px;
  border-radius: 2px; background: var(--secondary, #c7c7cc); opacity: 0.5;
}
@keyframes st-up {
  from { transform: translateY(100%); }
  to { transform: translateY(0); }
}
@keyframes st-pop {
  from { opacity: 0; transform: scale(0.96); }
  to { opacity: 1; transform: scale(1); }
}
.st-dlg-h { margin: 0 0 8px; font-size: 17px; font-weight: 700; text-align: center; }
.st-dlg-p {
  margin: 0; font-size: 14px; line-height: 1.55;
  color: var(--secondary, #8e8e93); text-align: center;
}
/* 更新日志：独立卡片，跟正文分开。高度随弹窗半屏伸缩，日志自身滚动；
   标题、大小行和按钮固定在底部。 */
.st-dlg-log {
  margin: 14px 0 0; padding: 12px 14px; text-align: left;
  background: var(--entry, #f5f5f7);
  border: 1px solid var(--border, #e5e5e7);
  border-radius: 14px;
  max-height: none; overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}
.st-dlg-log-t {
  margin: 0 0 6px; font-size: 12px; font-weight: 600;
  color: var(--secondary, #8e8e93);
}
.st-dlg-log-b { font-size: 13.5px; line-height: 1.7; color: var(--text, #1f1f1f); }
.st-dlg-log-b .lg-h { margin: 10px 0 2px; font-weight: 600; font-size: 13px; }
.st-dlg-log-b .lg-h:first-child { margin-top: 0; }
.st-dlg-log-b .lg-li { display: flex; gap: 8px; margin: 3px 0; }
.st-dlg-log-b .lg-li > i {
  flex: none; width: 4px; height: 4px; margin-top: 9px; border-radius: 50%;
  background: var(--secondary, #8e8e93);
}
.st-dlg-log-b .lg-li > span { flex: 1 1 auto; min-width: 0; }
.st-dlg-log-b .lg-p { margin: 4px 0; }
.st-dlg-size {
  margin: 8px 0 0; font-size: 12px; text-align: center;
  color: var(--secondary, #8e8e93);
}
.st-dlg-size:empty { display: none; }
/* 线路测速状态：跟大小同行的小字，测速中/最快线路都放这儿 */
.st-dlg-speed {
  margin: 4px 0 0; font-size: 12px; text-align: center;
  color: var(--secondary, #8e8e93);
  font-variant-numeric: tabular-nums;
}
.st-dlg-speed[hidden] { display: none; }
/* 确认弹窗没有备注那一行，正文自己把下边距撑开 */
#st-cf .st-dlg-p { margin-bottom: 18px; }
#st-cf .st-dlg-p:empty { display: none; }
#st-cf .st-dlg-p:empty + .st-dlg-btn { margin-top: 14px; }
/* 单张删除确认：底部悬浮大圆角卡片，取消 / 删除 并排胶囊（深浅色随主题） */
.st-modal.is-bottom-confirm {
  align-items: flex-end;
  padding: 16px 16px calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 36px);
}
.st-modal.is-bottom-confirm .st-dlg {
  display: grid; grid-template-columns: 1fr 1fr; gap: 12px;
  width: 100%; max-width: none;
  padding: 26px 20px 20px; border-radius: 30px;
  background: var(--entry, #fff);
  animation: st-up 0.22s cubic-bezier(0.22, 0.8, 0.24, 1);
}
.st-modal.is-bottom-confirm .st-dlg-h,
.st-modal.is-bottom-confirm .st-dlg-p { grid-column: 1 / -1; }
.st-modal.is-bottom-confirm .st-dlg-h {
  grid-row: 1; margin: 0; font-size: 23px; line-height: 1.3;
  color: var(--text, #1a1c1f);
}
.st-modal.is-bottom-confirm .st-dlg-p { grid-row: 2; }
#st-cf.st-modal.is-bottom-confirm .st-dlg-p { margin-bottom: 2px; }
#st-cf.st-modal.is-bottom-confirm .st-dlg-p:empty + .st-dlg-btn { margin-top: 0; grid-row: 2; }
#st-cf.st-modal.is-bottom-confirm .st-dlg-p:empty + .st-dlg-btn + .st-dlg-sub .st-dlg-link { grid-row: 2; }
.st-modal.is-bottom-confirm .st-dlg-sub { display: contents; }
.st-modal.is-bottom-confirm .st-dlg-link,
.st-modal.is-bottom-confirm .st-dlg-btn {
  width: auto; min-width: 0; min-height: 54px; padding: 0 12px;
  font-size: 18px; font-weight: 600;
  color: var(--text, #1a1c1f);
  background: var(--tertiary, #f2f3f5);
  border-radius: 999px;
}
.st-modal.is-bottom-confirm .st-dlg-link { grid-column: 1; grid-row: 3; }
.st-modal.is-bottom-confirm .st-dlg-btn { grid-column: 2; grid-row: 3; color: #e54535; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) .st-modal.is-bottom-confirm .st-dlg-btn { color: #ff5b4d; }
}
:root[data-theme="dark"] .st-modal.is-bottom-confirm .st-dlg-btn { color: #ff5b4d; }
.st-dlg-prog { margin: 4px 0 16px; }
.st-dlg-prog[hidden] { display: none; }
.st-dlg-track {
  height: 6px; border-radius: 3px; overflow: hidden;
  background: var(--tertiary, #f2f3f5);
}
.st-dlg-fill {
  display: block; height: 100%; width: 0;
  border-radius: 3px; background: var(--accent, #0a84ff);
  transition: width 0.3s ease;
}
/* Content-Length 未知时没有百分比可填，用往返扫动条表示「仍在下载」，
   配合「已下载 X MB」文字，避免一直停在 0% 看起来像卡死 */
.st-dlg-fill.is-unknown {
  width: 38%; transition: none;
  animation: st-dlg-sweep 1.25s ease-in-out infinite;
}
@keyframes st-dlg-sweep {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(280%); }
}
.st-dlg-prog-t {
  margin: 8px 0 0; font-size: 12.5px; line-height: 1.4;
  color: var(--secondary, #8e8e93); text-align: center;
  font-variant-numeric: tabular-nums;
}
.st-dlg-btn {
  display: block; width: 100%; min-height: 44px; padding: 0 10px;
  font: inherit; font-size: 15px; font-weight: 600;
  color: var(--text, #1a1c1f);
  background: var(--tertiary, #f2f3f5);
  border: 0; border-radius: 10px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-dlg-btn:active { filter: brightness(0.94); }
.st-dlg-btn[disabled] { opacity: 0.55; cursor: default; filter: none; }
.st-dlg-primary { color: #fff; background: var(--accent, #0a84ff); }
.st-dlg-sub { display: flex; gap: 10px; margin-top: 10px; }
.st-dlg-link {
  flex: 1 1 0; min-height: 38px; padding: 0 4px;
  font: inherit; font-size: 13px; font-weight: 500;
  color: var(--secondary, #8e8e93);
  background: transparent; border: 0; border-radius: 8px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-dlg-link:active { opacity: 0.65; }
.st-dlg-link[hidden] { display: none; }

/* 支持开发页：顶上一条实心主题色横幅，下面一张收款码卡片。
   横幅不用渐变：强调色会跟着动态色彩换，写死的第二档颜色会打架。 */
.st-sup-head {
  position: relative; overflow: hidden;
  display: flex; align-items: center; gap: 14px;
  margin: 4px 0 14px; padding: 18px;
  border-radius: 16px;
  background: var(--accent, #0a84ff);
  color: #fff;
}
.st-sup-head::after {
  content: ""; position: absolute; top: -46px; right: -34px;
  width: 128px; height: 128px; border-radius: 50%;
  background: rgba(255, 255, 255, 0.15);
  pointer-events: none;
}
.st-sup-ico {
  position: relative; z-index: 1;
  display: flex; align-items: center; justify-content: center;
  flex: 0 0 auto; width: 44px; height: 44px;
  border-radius: 50%; background: rgba(255, 255, 255, 0.22);
}
.st-sup-ht {
  position: relative; z-index: 1;
  display: flex; flex-direction: column; gap: 5px; min-width: 0;
}
.st-sup-t { font-size: 17px; font-weight: 600; }
.st-sup-s { font-size: 12.5px; line-height: 1.4; color: rgba(255, 255, 255, 0.86); }

/* 支持开发页卡片：参考 YunX 的堆叠轮播。当前卡片居中，另一张缩小、
   轻微倾斜并从一侧露出；左右滑一下循环换牌。 */
.st-sup-deck {
  position: relative;
  margin: 0 -16px;
  overflow: hidden;
  touch-action: pan-y;
  overscroll-behavior-x: contain;
  user-select: none; -webkit-user-select: none;
  -webkit-touch-callout: none;
}
.st-sup-swipe {
  position: absolute; top: 6px; left: 28px; right: 28px;
  display: flex; flex-direction: column; align-items: center;
  padding: 20px 18px 18px; text-align: center;
  border-radius: 18px;
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.12), 0 2px 6px rgba(0, 0, 0, 0.06);
  will-change: transform;
  transform-origin: center center;
  backface-visibility: hidden; -webkit-backface-visibility: hidden;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) .st-sup-swipe {
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45), 0 2px 6px rgba(0, 0, 0, 0.3);
  }
}
:root[data-theme="dark"] .st-sup-swipe {
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45), 0 2px 6px rgba(0, 0, 0, 0.3);
}
.st-sup-swipe[hidden] { display: none; }
.st-sup-ct { margin: 0 0 14px; font-size: 15px; font-weight: 600; }
/* 码图下面垫一块白：图若是透明底，深色模式里也得能扫 */
.st-sup-qr {
  display: flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
  width: 236px; height: 236px; margin: 0 auto;
  background: #fff; border-radius: 14px;
}
.st-sup-qr img { display: block; width: 216px; height: 216px; object-fit: contain; }
.st-sup-qr.is-afdian img { width: 172px; height: 172px; border-radius: 36px; }
.st-sup-hint {
  margin: 14px 0 16px;
  font-size: 12.5px; line-height: 1.55;
  color: var(--secondary, #8e8e93);
}
.st-sup-link {
  display: inline-block; margin: 10px 0 14px; padding: 4px 8px;
  font: inherit; font-size: 13px; line-height: 1.45;
  color: var(--accent, #0a84ff); background: transparent; border: 0;
  border-radius: 8px; text-decoration: underline; text-underline-offset: 2px;
  word-break: break-all; cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.st-sup-link:active { background: var(--accent-soft, rgba(10, 132, 255, 0.14)); }
.st-sup-swipe-hint {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
  margin: 4px 0 0;
  font-size: 12px; line-height: 1.4;
  color: var(--secondary, #8e8e93);
}
.st-sup-swipe-hint[hidden] { display: none; }
.st-sup-dots { display: inline-flex; align-items: center; gap: 5px; }
.st-sup-dot {
  width: 6px; height: 6px; border-radius: 50%;
  background: var(--border, #d1d5db);
  transition: width 0.2s ease, background-color 0.2s ease;
}
.st-sup-dot.is-on { width: 16px; border-radius: 999px; background: var(--accent, #0a84ff); }
.st-sup-empty {
  margin-top: 14px; padding: 24px 18px;
  font-size: 13px; line-height: 1.6; text-align: center;
  color: var(--secondary, #8e8e93);
  background: var(--tertiary, #f2f3f5);
  border-radius: 12px;
}
.st-sup-empty[hidden] { display: none; }

.st-sup-note {
  display: flex; align-items: flex-start; gap: 8px;
  margin-top: 14px; padding: 14px 16px;
  border-radius: 12px;
  background: var(--accent-soft, rgba(10, 132, 255, 0.14));
  font-size: 13px; line-height: 1.6;
  color: var(--secondary, #6b7280);
}
.st-sup-note p { margin: 0; }
.st-sup-note svg { flex: 0 0 auto; margin-top: 2px; color: var(--accent, #0a84ff); }
/* ══ 历史记录（相册式：圆形搜索 / 竖三点菜单 + 沉浸视图 / 日期视图）══ */
/* 右侧文字按钮（清空）需要 auto 列，否则 44px 装不下两个汉字会竖排；
   历史页右上角留给圆形按钮，文字选择按钮收进三点菜单 */
#st-hist .st-bar, #st-diag .st-bar, #st-support .st-bar, #st-thanks .st-bar {
  grid-template-columns: 44px 1fr auto; padding-right: 12px;
}
#st-hist .st-bar { padding-right: 62px; }
#st-hist .st-hist-pick { display: none; }
.st-hist-pick, .st-bar-link {
  justify-self: end; min-height: 36px; padding: 0 10px;
  font: inherit; font-size: 14px; color: var(--primary, #4f8cff);
  background: transparent; border: 0; border-radius: 10px; cursor: pointer;
  /* 标题栏右侧列按内容自适应，但按钮自己不能被挤成两行（「清空」曾竖排） */
  white-space: nowrap; line-height: 1;
  -webkit-tap-highlight-color: transparent;
}
.st-hist-pick:active, .st-bar-link:active { background: rgba(127, 127, 127, 0.12); }
.tool-hist-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; padding-top: 8px; }
.tool-hist-cell {
  position: relative; padding: 0; overflow: hidden; aspect-ratio: 1 / 1;
  background: var(--tertiary, #ececec); border: 0; border-radius: 12px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
  /* 长按由脚本接管进多选，不弹系统图片菜单、不选中缩略图文字 */
  -webkit-touch-callout: none; -webkit-user-select: none; user-select: none;
}
.tool-hist-cell img {
  display: block; width: 100%; height: 100%; object-fit: cover;
  -webkit-user-drag: none; pointer-events: none;
}
/* 缩略图重建失败时不要留空白格：给个可辨认的占位，点击仍可打开大图 */
.tool-hist-cell.is-nothumb::before {
  content: "?"; position: absolute; inset: 0;
  display: flex; align-items: center; justify-content: center;
  font-size: 28px; font-weight: 600; color: var(--secondary, #8e8e93);
}
.tool-hist-cell.is-nothumb img { display: none; }
.tool-hist-cap {
  position: absolute; left: 0; right: 0; bottom: 0; padding: 4px 7px;
  font-size: 10px; line-height: 1.3; text-align: left; color: #fff;
  font-variant-numeric: tabular-nums;
  background: linear-gradient(to top, rgba(0, 0, 0, 0.62), transparent);
}
/* 选择模式：选中描边 + 右上角勾 */
.tool-hist-cell.is-sel { outline: 3px solid var(--primary, #4f8cff); outline-offset: -3px; }
.tool-hist-tick {
  display: none; position: absolute; top: 6px; right: 6px;
  width: 22px; height: 22px; border-radius: 50%;
  background: var(--primary, #4f8cff); border: 2px solid #fff;
  align-items: center; justify-content: center;
}
.tool-hist-cell.is-sel .tool-hist-tick { display: flex; }
.tool-hist-tick::after {
  content: ""; width: 6px; height: 10px; margin-top: -2px;
  border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg);
}
.tool-hist-empty { margin: 0; padding: 40px 0; font-size: 13px; text-align: center; color: var(--secondary, #8e8e93); }
.tool-hist-empty[hidden] { display: none; }
/* 右下角删除：进选择模式才出现 */
.st-hist-actions {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 84;
  display: flex; justify-content: center;
  padding: 12px 16px calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 16px);
  background: linear-gradient(to top, var(--page, #f3f4f6) 55%, transparent);
}
.st-hist-actions[hidden] { display: none; }
.st-hist-del {
  min-width: 160px; min-height: 44px; padding: 0 24px;
  font: inherit; font-size: 15px; font-weight: 600; color: #fff;
  background: #d94841; border: 0; border-radius: 999px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-hist-del:disabled { opacity: 0.45; cursor: default; }

/* 相册式右上角圆形竖排三点按钮，两款视图共用 */
.hist-float-acts {
  position: fixed; z-index: 86;
  top: calc(var(--sat, env(safe-area-inset-top, 0px)) + 10px); right: 12px;
  display: flex; gap: 10px;
}
.hist-float-acts[hidden] { display: none; }
.hist-circle-btn {
  display: flex; align-items: center; justify-content: center;
  width: 40px; height: 40px; padding: 0; border-radius: 50%;
  background: rgba(44, 44, 46, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.16);
  color: #fff; cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.hist-circle-btn:active { background: rgba(64, 64, 68, 0.96); }
.hist-circle-btn svg { width: 20px; height: 20px; }
.hist-more-btn svg { width: 16px; height: 16px; fill: currentColor; }
/* 深色圆角菜单，像手机相册：选择 / 视图 / 设置；点「视图」叠出二级菜单 */
.hist-menu {
  position: fixed; z-index: 92;
  right: 12px; top: calc(var(--sat, env(safe-area-inset-top, 0px)) + 58px);
  width: 244px; padding: 8px 0;
  border-radius: 28px;
  background: rgba(44, 44, 46, 0.97);
  -webkit-backdrop-filter: blur(24px) saturate(180%);
  backdrop-filter: blur(24px) saturate(180%);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.38);
  color: #fff;
}
.hist-menu[hidden], .hist-submenu[hidden] { display: none; }
.hist-menu-b {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; min-height: 62px; padding: 0 24px;
  font: inherit; font-size: 23px; font-weight: 400; text-align: left;
  color: #fff; background: transparent; border: 0;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.hist-menu-b:active { background: rgba(255, 255, 255, 0.08); }
/* 二级菜单展开时，主菜单文字退暗让位，与系统相册的层叠观感一致 */
.hist-menu.is-sub > .hist-menu-b { opacity: 0.28; }
.hist-menu-chev, .hist-menu-tick { flex: 0 0 auto; width: 24px; height: 24px; }
.hist-menu-chev { color: rgba(255, 255, 255, 0.72); }
.hist-menu-tick { visibility: hidden; }
.hist-menu-b[aria-checked="true"] .hist-menu-tick { visibility: visible; }
.hist-submenu {
  position: absolute; left: -10px; right: -10px; top: 70px;
  padding: 6px 0; border-radius: 26px;
  /* 完全不透明，避免主菜单「视图 / 设置」透出与选项文字叠影 */
  background: #2c2c2e;
  box-shadow: 0 16px 44px rgba(0, 0, 0, 0.46);
  animation: st-pop 0.18s ease-out;
}
/* 日期分组标题与分组网格 */
.hist-day {
  margin: 14px 4px 6px; font-size: 15px; font-weight: 600;
  color: var(--secondary, #8e8e93);
}
.hist-groups .tool-hist-grid { gap: 8px; padding-top: 0; }
/* 沉浸视图：纯黑底、全屏贴边网格、大号白色日期标题，隐藏标题栏与底部导航 */
.st-layer.is-hist-immerse { background: #000; }
.st-layer.is-hist-immerse #st-hist .st-bar { display: none; }
.st-layer.is-hist-immerse #st-hist .st-body {
  padding: calc(var(--sat, env(safe-area-inset-top, 0px)) + 58px) 0 0;
}
.st-layer.is-hist-immerse .hist-day {
  margin: 18px 14px 8px; font-size: 28px; font-weight: 700;
  letter-spacing: 0.01em; color: #fff;
}
.st-layer.is-hist-immerse .hist-groups .tool-hist-grid { gap: 2px; }
.st-layer.is-hist-immerse .tool-hist-cell { border-radius: 2px; background: #1c1c1e; }
.st-layer.is-hist-immerse .tool-hist-cap { display: none; }
.st-layer.is-hist-immerse .tool-hist-empty { color: rgba(255, 255, 255, 0.55); }
.st-layer.is-hist-immerse .st-hist-actions {
  background: linear-gradient(to top, #000 55%, transparent);
}

/* 查看大图：整层盖住，顶部与底部让开系统栏 */
.tool-view { position: fixed; inset: 0; z-index: 90; display: flex; flex-direction: column; background: rgba(8, 10, 14, 0.975); }
.tool-view[hidden] { display: none; }
.tool-view-top { display: flex; justify-content: flex-start; padding: calc(var(--sat, env(safe-area-inset-top, 0px)) + 8px) 12px 8px; }
.tool-view-img { flex: 1 1 auto; width: 100%; min-height: 0; object-fit: contain; }
.tool-view-bar {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 14px calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 14px);
}
.tool-view-meta {
  flex: 1 1 auto; min-width: 0; font-size: 12px; line-height: 1.5; color: rgba(255, 255, 255, 0.72);
  font-variant-numeric: tabular-nums;
}
.tool-view-meta > span { display: block; }
.tool-view-btn {
  flex: 0 0 auto; white-space: nowrap;
  min-height: 38px; padding: 0 18px; font: inherit; font-size: 14px; font-weight: 600;
  color: #fff; background: rgba(255, 255, 255, 0.14);
  border: 1px solid rgba(255, 255, 255, 0.28); border-radius: 999px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
/* 保存 / 删除改为圆角方图标按钮：照系统相册样式，深色垃圾桶 + 灰紫下载箭头 */
.tool-view-btn.is-icon {
  display: flex; align-items: center; justify-content: center;
  width: 44px; height: 44px; min-height: 44px; padding: 0;
  border: 0; border-radius: 13px;
}
.tool-view-btn.is-icon svg { width: 28px; height: 28px; }
/* 关闭 / 删除 / 保存统一深灰底 + 细描边：贴合深色大图查看器，不刺眼 */
.tool-view-btn.is-del,
.tool-view-btn.is-save,
.tool-view-btn.is-x {
  background: #1f1f1f; color: #fff;
  border: 1px solid rgba(255, 255, 255, 0.16);
}
.tool-view-btn.is-del:active,
.tool-view-btn.is-save:active,
.tool-view-btn.is-x:active { background: #343434; }

.st-sup-thanks {
  margin: 18px 0 0; text-align: center;
  font-size: 13.5px; color: var(--secondary, #8e8e93);
}
/* 操作按钮固定在牌堆下面（参考 YunX 支持页的底部主按钮）：
   随当前卡片切换，一次只显示当前那张卡对应的按钮。 */
.st-sup-actions {
  display: flex; flex-direction: column; gap: 10px;
  margin: 16px 0 calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 18px);
}
.st-sup-actions[hidden] { display: none; }
.st-sup-actions .st-sup-save { margin-top: 0; border-radius: 999px; }
.st-sup-save {
  display: flex; align-items: center; justify-content: center;
  flex: 0 0 auto;
  width: 100%; height: 50px;
  font: inherit; font-size: 15px; font-weight: 600;
  color: #fff; background: var(--accent, #0a84ff);
  border: 0; border-radius: 12px;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.st-sup-save:active { filter: brightness(0.94); }
.st-sup-save[hidden] { display: none; }

/* ══ 感谢名单（支持开发页右上角入口进入的二级页）══ */
.st-thanks-desc {
  margin: 4px 4px 12px;
  font-size: 13px; line-height: 1.6;
  color: var(--secondary, #8e8e93);
}
.st-thanks-list {
  list-style: none; margin: 0; padding: 0; overflow: hidden;
  background: var(--entry, #fff); border-radius: 10px;
}
.st-thanks-list[hidden] { display: none; }
.st-thanks-item {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
  padding: 14px 16px;
}
.st-thanks-item + .st-thanks-item { border-top: 1px solid var(--border, #e5e5e7); }
.st-thanks-name {
  min-width: 0; font-size: 15px; color: var(--text, #1a1c1f);
  word-break: break-word;
}
.st-thanks-note {
  flex: 0 1 auto; text-align: right;
  font-size: 12.5px; line-height: 1.5; color: var(--secondary, #8e8e93);
  word-break: break-word;
}
.st-thanks-empty {
  margin: 0; padding: 36px 16px; border-radius: 10px;
  font-size: 13px; line-height: 1.6; text-align: center;
  color: var(--secondary, #8e8e93); background: var(--entry, #fff);
}
.st-thanks-empty[hidden] { display: none; }

@media (max-width: 520px) {
  .st-title { font-size: 18px; }
  .st-body { padding: 0 12px; }
}
`;

/* 首次启动引导页样式：三页式全屏覆盖，配色全走应用主题变量，自动适配深浅色。
   流体光斑用径向渐变自带柔边，不依赖硬件模糊，低版本也一致。 */
const ONBOARDING_CSS = `
.ob-layer {
  position: fixed; inset: 0; z-index: 210;
  display: flex; flex-direction: column;
  background: var(--page); color: var(--text);
  padding: calc(var(--sat, env(safe-area-inset-top, 0px)) + 18px) 20px
           calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 14px);
  overflow: hidden; transition: opacity .24s ease;
}
.ob-layer[hidden] { display: none; }
.ob-layer.is-out { opacity: 0; pointer-events: none; }
.ob-blob { position: absolute; inset: 0; overflow: hidden; pointer-events: none; }
.ob-blob i {
  position: absolute; display: block; border-radius: 50%;
  background: radial-gradient(circle, var(--accent-soft) 0%, transparent 70%);
  animation: ob-float 26s linear infinite;
}
.ob-blob i:nth-child(1) { width: 78vw; height: 78vw; top: -24vw; left: -22vw; }
.ob-blob i:nth-child(2) { width: 64vw; height: 64vw; bottom: -20vw; right: -18vw; animation-delay: -9s; }
.ob-blob i:nth-child(3) { width: 46vw; height: 46vw; top: 36%; left: 40%; animation-delay: -17s; }
@keyframes ob-float {
  0% { transform: translate(0, 0) scale(1); }
  33% { transform: translate(6vw, -5vw) scale(1.08); }
  66% { transform: translate(-5vw, 6vw) scale(.96); }
  100% { transform: translate(0, 0) scale(1); }
}
@media (prefers-reduced-motion: reduce) { .ob-blob i { animation: none; } }
.ob-pages { position: relative; flex: 1; min-height: 0; overflow: hidden; }
.ob-slide {
  position: absolute; inset: 0;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 14px; text-align: center; padding: 6px 2px 28px;
  overflow-y: auto; opacity: 0; transform: translateX(26px);
  transition: opacity .24s ease, transform .24s ease; pointer-events: none;
}
.ob-slide.is-active { opacity: 1; transform: none; pointer-events: auto; }
.ob-slide.is-left { transform: translateX(-26px); }
.ob-logo {
  width: 108px; height: 108px; border-radius: 28px;
  display: block; object-fit: contain;
  box-shadow: 0 14px 36px rgba(44, 46, 58, .28);
}
.ob-h1 {
  margin: 0; font-size: 27px; font-weight: 700; letter-spacing: .4px;
  color: var(--text); line-height: 1.3;
}
.ob-h2 {
  margin: 0 0 4px; font-size: 22px; font-weight: 700; color: var(--text);
}
.ob-sub {
  margin: 0; font-size: 14.5px; line-height: 1.6; color: var(--secondary);
}
.ob-ver {
  margin: 0; font-size: 12px; color: var(--secondary);
  padding: 3px 12px; border-radius: 999px;
  background: var(--entry); border: 1px solid var(--border);
}
.ob-ver[hidden] { display: none; }
.ob-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 4px; }
.ob-chip {
  font-size: 12.5px; color: var(--text);
  padding: 6px 12px; border-radius: 999px;
  background: var(--entry); border: 1px solid var(--border);
}
.ob-link {
  display: flex; flex-direction: column; align-items: center; gap: 3px;
  width: min(100%, 320px); margin-top: 10px; padding: 12px 14px;
  border-radius: 14px; border: 1px solid var(--border);
  background: var(--entry); color: var(--text); cursor: pointer;
  font: inherit; text-align: center;
}
.ob-link:active { filter: brightness(.96); }
.ob-link span:first-child { font-size: 14.5px; font-weight: 600; }
.ob-link-s { font-size: 11.5px; color: var(--secondary); }
.ob-web {
  display: flex; flex-direction: column; gap: 8px;
  width: min(100%, 320px); margin-top: 2px;
}
.ob-web-card {
  display: flex; flex-direction: column;
  border-radius: 14px; overflow: hidden;
  background: var(--entry); border: 1px solid var(--border);
}
.ob-web-link {
  display: flex; flex-direction: column; align-items: center; gap: 3px;
  width: 100%; padding: 12px 14px; border: 0;
  background: transparent; color: var(--text); cursor: pointer;
  font: inherit; text-align: center;
}
.ob-web-link:active { filter: brightness(.96); }
.ob-web-link span:first-child { font-size: 14.5px; font-weight: 600; }
.ob-warn {
  display: flex; align-items: flex-start; gap: 6px;
  margin: 2px 0 0; text-align: left;
  font-size: 11.5px; line-height: 1.5; color: var(--secondary);
}
.ob-warn svg { flex: 0 0 auto; margin-top: 1px; }
.ob-scroll {
  width: min(100%, 420px); max-height: 100%; overflow-y: auto;
  display: flex; flex-direction: column; gap: 12px;
  padding: 8px 2px 16px; text-align: left;
}
.ob-card {
  padding: 14px 16px; border-radius: 14px;
  background: var(--entry); border: 1px solid var(--border);
}
.ob-card h3 {
  margin: 0 0 6px; font-size: 14.5px; font-weight: 650; color: var(--text);
}
.ob-card p {
  margin: 0; font-size: 12.8px; line-height: 1.7; color: var(--secondary);
}
.ob-perm-card { padding: 15px 16px 14px; border-radius: 18px; }
.ob-perm-hd { display: flex; align-items: center; gap: 9px; }
.ob-perm-hd svg { flex: 0 0 auto; width: 20px; height: 20px; color: var(--accent); }
.ob-perm-t { margin: 0; font-size: 16px; font-weight: 650; color: var(--text); }
.ob-perm-state {
  margin-left: auto; display: inline-flex; align-items: center; gap: 4px;
  font-size: 12.5px; font-weight: 600; color: var(--accent); white-space: nowrap;
}
.ob-perm-state svg { width: 15px; height: 15px; }
.ob-perm-state[hidden] { display: none; }
.ob-perm-card > p {
  margin: 10px 0 0; font-size: 13px; line-height: 1.7; color: var(--secondary);
}
.ob-perm-b {
  margin-top: 12px; border: 1px solid var(--border); border-radius: 999px;
  padding: 7px 20px; background: var(--tertiary); color: var(--accent);
  font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
}
.ob-perm-b[hidden] { display: none; }
.ob-perm-skip {
  margin: 4px 0 0; font-size: 12.5px; line-height: 1.65; color: var(--secondary);
}
.ob-group { display: flex; flex-direction: column; gap: 8px; }
.ob-group-t { margin: 0; font-size: 13px; font-weight: 600; color: var(--text); }
.ob-lang-grid {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px;
}
.ob-lang-b {
  padding: 9px 8px; border-radius: 10px; border: 1px solid var(--border);
  background: var(--entry); color: var(--text); font: inherit;
  font-size: 12.5px; cursor: pointer; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap;
}
.ob-lang-b.is-on {
  border-color: var(--accent); background: var(--accent-soft);
  color: var(--accent); font-weight: 600;
}
.ob-theme-row { display: flex; gap: 8px; }
.ob-seg {
  flex: 1; padding: 10px 6px; border-radius: 10px;
  border: 1px solid var(--border); background: var(--entry);
  color: var(--text); font: inherit; font-size: 13px; cursor: pointer;
}
.ob-seg.is-on {
  border-color: var(--accent); background: var(--accent-soft);
  color: var(--accent); font-weight: 600;
}
.ob-bar {
  position: relative; flex: 0 0 auto; min-height: 46px;
  display: flex; align-items: center; justify-content: flex-end;
}
.ob-dots {
  position: absolute; left: 50%; transform: translateX(-50%);
  display: flex; align-items: center; gap: 5px;
}
.ob-dot {
  width: 8px; height: 8px; padding: 0; border: 0; border-radius: 999px;
  background: var(--border); transition: width .2s ease, background .2s ease;
}
.ob-dot.is-on { width: 22px; background: var(--accent); }
.ob-prev, .ob-next {
  border: 0; border-radius: 999px; font: inherit; font-size: 13.5px;
  font-weight: 600; cursor: pointer; padding: 9px 16px;
}
.ob-prev {
  margin-right: auto;
  background: transparent; color: var(--secondary);
}
.ob-prev[hidden] { display: none; }
.ob-next {
  background: var(--accent); color: #fff;
  display: inline-flex; align-items: center; gap: 6px;
}
.ob-next:active { filter: brightness(.93); }
`;

/* 首次启动引导页：三页式（欢迎 / 使用与隐私 / 语言与外观），
   结构参考 YunX 的首次启动引导，文案与交互按画质提升重写；
   默认 hidden，由 ONBOARDING_JS 按 wow.upscale.onboarded 决定显示。 */
const ONBOARDING_HTML = `
<div class="ob-layer" id="ob-layer" hidden>
  <div class="ob-blob" aria-hidden="true"><i></i><i></i><i></i></div>
  <div class="ob-pages" id="ob-pages">
    <section class="ob-slide is-active" data-ob="0">
      <img class="ob-logo" src="${OB_ICON}" alt="" aria-hidden="true">
      <h1 class="ob-h1">欢迎使用画质提升</h1>
      <p class="ob-sub">把模糊的照片，变得更清晰</p>
      <p class="ob-ver" id="ob-ver" hidden></p>
      <div class="ob-chips">
        <span class="ob-chip">2× 超分放大</span>
        <span class="ob-chip">设备端本地推理</span>
        <span class="ob-chip">11 种界面语言</span>
      </div>
      <button type="button" class="ob-link" id="ob-repo">
        <span>开源仓库</span>
        <span class="ob-link-s">查看源码与更新记录</span>
      </button>
      <div class="ob-web">
        <p class="ob-group-t">网页版</p>
        <div class="ob-web-card">
          <button type="button" class="ob-web-link" data-ob-url="https://wow-d9s.pages.dev/tools/upscale/">
            <span>线路一</span>
            <span class="ob-link-s">wow-d9s.pages.dev/tools/upscale/</span>
          </button>
          <button type="button" class="ob-web-link" data-ob-url="https://wow-blog.app.workbuddy.host/tools/upscale/">
            <span>线路二</span>
            <span class="ob-link-s">wow-blog.app.workbuddy.host/tools/upscale/</span>
          </button>
        </div>
        <p class="ob-warn">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9.5" fill="currentColor"/>
            <path d="M12 7.3v5.7" stroke="var(--entry)" stroke-width="2" stroke-linecap="round"/>
            <circle cx="12" cy="16.6" r="1.15" fill="var(--entry)"/>
          </svg>
          <span>网页版受浏览器限制，只能用 WASM 慢速推理和基础功能</span>
        </p>
      </div>
    </section>
    <section class="ob-slide" data-ob="1">
      <div class="ob-scroll">
        <h2 class="ob-h2">开始前请了解</h2>
        <article class="ob-card">
          <h3>使用前须知</h3>
          <p>从相册选择图片，挑选模型后开始提升，完成后保存到相册。大图可开启分块计算降低内存占用。</p>
        </article>
        <article class="ob-card">
          <h3>隐私与数据</h3>
          <p>图片只在你的设备本地处理，不会上传到任何服务器。错误诊断默认不自动上报，可在设置中开启；开启后仅发送脱敏摘要（含机型与系统版本）。</p>
        </article>
        <article class="ob-card">
          <h3>开源协议</h3>
          <p>本项目开源，仅供个人学习与使用；请遵守开源协议与相关版权规定。</p>
        </article>
      </div>
    </section>
    <section class="ob-slide" data-ob="2">
      <div class="ob-scroll">
        <h2 class="ob-h2">权限准备</h2>
        <p class="ob-sub">画质提升只用下面这几项系统授权，都可以跳过，之后也能在「设置」里随时更改</p>
        <article class="ob-card ob-perm-card">
          <div class="ob-perm-hd">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
              <path d="M13.7 20.5a2 2 0 0 1-3.4 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
            </svg>
            <h3 class="ob-perm-t">通知权限</h3>
            <span class="ob-perm-state" data-ob-state="notify" hidden>
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.6"/><path d="M8 12.3l2.7 2.7L16.2 9.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
              <span data-ob-state-label>已开启</span>
            </span>
          </div>
          <p>处理进度、完成提醒显示在通知栏，也能让前台服务更稳地活下去；关闭后提升照常进行，只是看不到进度。</p>
          <button type="button" class="ob-perm-b" data-ob-perm="notify">授权</button>
        </article>
        <article class="ob-card ob-perm-card">
          <div class="ob-perm-hd">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="7" y="2.5" width="10" height="19" rx="2" stroke="currentColor" stroke-width="1.7"/>
              <path d="M11 18h2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
              <path d="M12.5 6.5L9.5 12h3l-1 4.5 3-5.5h-3z" fill="currentColor"/>
            </svg>
            <h3 class="ob-perm-t">后台运行</h3>
            <span class="ob-perm-state" data-ob-state="awake" hidden>
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.6"/><path d="M8 12.3l2.7 2.7L16.2 9.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
              <span data-ob-state-label>已加入白名单</span>
            </span>
          </div>
          <p>把画质提升加入「忽略电池优化」白名单，锁屏或切到后台后处理大图不会被系统冻结（推荐开启）。</p>
          <button type="button" class="ob-perm-b" data-ob-perm="awake">授权</button>
        </article>
        <article class="ob-card ob-perm-card">
          <div class="ob-perm-hd">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M4 6h16M4 12h16M4 18h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
            </svg>
            <h3 class="ob-perm-t">存储权限</h3>
            <span class="ob-perm-state">
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.6"/><path d="M8 12.3l2.7 2.7L16.2 9.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
              <span>无需授权</span>
            </span>
          </div>
          <p>Android 10 及以上选图与保存走系统文件选择器与媒体库，不需要存储权限。</p>
        </article>
        <p class="ob-perm-skip">跳过的影响：没有通知权限 → 通知栏看不到处理进度；没有后台运行白名单 → 息屏后处理大图可能被暂停。Android 10 及以上保存文件不需要存储权限。</p>
      </div>
    </section>
    <section class="ob-slide" data-ob="3">
      <div class="ob-scroll">
        <h2 class="ob-h2">最后一步</h2>
        <p class="ob-sub">挑好语言和外观，马上开始</p>
        <div class="ob-group">
          <p class="ob-group-t" id="ob-lang-title">界面语言</p>
          <div class="ob-lang-grid" id="ob-lang-grid"></div>
        </div>
        <div class="ob-group">
          <p class="ob-group-t" id="ob-theme-title">外观</p>
          <div class="ob-theme-row" id="ob-theme-row">
            <button type="button" class="ob-seg" data-ob-mode="follow">跟随系统</button>
            <button type="button" class="ob-seg" data-ob-mode="light">浅色</button>
            <button type="button" class="ob-seg" data-ob-mode="dark">深色</button>
          </div>
        </div>
      </div>
    </section>
  </div>
  <div class="ob-bar">
    <button type="button" class="ob-prev" id="ob-prev" aria-label="上一步" hidden>上一步</button>
    <div class="ob-dots" id="ob-dots"></div>
    <button type="button" class="ob-next" id="ob-next">下一步</button>
  </div>
</div>
`;

/* 历史记录页：设置里的二级页，从通用设置点进来。
   数据仍由原生存一份，站点版没有这套东西（没有原生存储），整块由脚本判断能力后显示。 */
const HISTORY_HTML = `
  <section class="st-page" id="st-hist" hidden data-hist-view="immerse">
    <header class="st-bar">
      <button type="button" class="st-back" id="st-hist-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">历史记录</h2>
      <button type="button" class="st-hist-pick" id="st-hist-pick">选择</button>
    </header>
    <div class="hist-float-acts" id="st-hist-acts">
      <button type="button" class="hist-circle-btn hist-more-btn" id="st-hist-more" aria-label="更多选项" aria-expanded="false">
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/>
        </svg>
      </button>
    </div>
    <div class="hist-menu" id="st-hist-menu" hidden>
      <button type="button" class="hist-menu-b" id="st-hist-menu-pick">选择</button>
      <button type="button" class="hist-menu-b" id="st-hist-menu-view" aria-expanded="false">
        <span>视图</span>
        <svg class="hist-menu-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M7 10l5-5 5 5M7 14l5 5 5-5"/></svg>
      </button>
      <button type="button" class="hist-menu-b" id="st-hist-menu-set">设置</button>
      <div class="hist-submenu" id="st-hist-submenu" hidden>
        <button type="button" class="hist-menu-b" data-view="immerse" aria-checked="true">
          <span>沉浸视图</span>
          <svg class="hist-menu-tick" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"
               aria-hidden="true" focusable="false"><path d="M4 12.5 9.5 18 20 6.5"/></svg>
        </button>
        <button type="button" class="hist-menu-b" data-view="date" aria-checked="false">
          <span>日期视图</span>
          <svg class="hist-menu-tick" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"
               aria-hidden="true" focusable="false"><path d="M4 12.5 9.5 18 20 6.5"/></svg>
        </button>
      </div>
    </div>
    <div class="st-body">
      <div class="hist-groups" id="tol-hist-grid"></div>
      <p class="tool-hist-empty" id="tol-hist-empty">还没有记录，算过的图会留在这里</p>
    </div>
    <div class="st-hist-actions" id="st-hist-actions" hidden>
      <button type="button" class="st-hist-del" id="st-hist-del" disabled>删除</button>
    </div>
  </section>`;

const HISTORY_VIEW = `
<div class="tool-view" id="tol-view" hidden>
  <div class="tool-view-top">
    <button type="button" class="tool-view-btn is-icon is-x" id="tol-view-x" aria-label="关闭" title="关闭">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"
           stroke-linecap="round" aria-hidden="true" focusable="false">
        <path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5"/>
      </svg>
    </button>
  </div>
  <img class="tool-view-img" id="tol-view-img" alt="历史记录中的图片">
  <div class="tool-view-bar">
    <span class="tool-view-meta" id="tol-view-meta"></span>
    <button type="button" class="tool-view-btn is-icon is-del" id="tol-view-del" aria-label="删除" title="删除">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
        <path d="M9.2 5.2V4.1a1.2 1.2 0 0 1 1.2-1.2h3.2a1.2 1.2 0 0 1 1.2 1.2v1.1"/>
        <path d="M4.2 5.2h15.6"/>
        <path d="M6.1 5.2l.8 12.8a2.2 2.2 0 0 0 2.2 2.1h5.8a2.2 2.2 0 0 0 2.2-2.1l.8-12.8"/>
        <path d="M9.6 9.4v6.1M12 9.4v6.1M14.4 9.4v6.1"/>
      </svg>
    </button>
    <button type="button" class="tool-view-btn is-icon is-save" id="tol-view-save" aria-label="保存" title="保存">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
        <path d="M12 4.2v10.6"/>
        <path d="M7.8 10.4 12 14.8l4.2-4.4"/>
        <path d="M4.6 19.6h14.8"/>
      </svg>
    </button>
  </div>
</div>`;

const SETTINGS_HTML = (aboutList) => `
<div class="st-layer" id="st-layer" hidden>
  <section class="st-page" id="st-main">
    <header class="st-bar">
      <button type="button" class="st-back" id="st-close" aria-label="关闭设置">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">设置</h2>
    </header>
    <div class="st-body">
      <p class="st-group">外观</p>
      <div class="st-card">
        <button type="button" class="st-row" id="st-go-theme">
          <span class="st-row-t is-col">
            <span>主题与外观</span>
            <span class="st-row-s">主题色、深色模式与导航栏样式</span>
          </span>
          <span class="st-row-v" id="st-theme-val" hidden>浅色</span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="st-row" id="st-go-lang">
          <span class="st-row-t is-col">
            <span>语言/Language</span>
            <span class="st-row-s">应用界面的显示语言</span>
          </span>
          <span class="st-row-v" id="st-lang-val">跟随系统</span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
      </div>

      <p class="st-group">通用与任务</p>
      <div class="st-card">
        <div class="st-row" id="st-notif">
          <span class="st-row-t is-col">
            <span>通知栏提醒（进度与完成）</span>
            <span class="st-row-s" id="st-notif-s">未开启，画质提升通知将不可见</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-notif" role="switch"
                  aria-checked="false" aria-label="通知栏提醒（进度与完成）"><span class="st-sw-k"></span></button>
        </div>
        <button type="button" class="st-row" id="st-notif-set">
          <span class="st-row-t is-col">
            <span>系统通知设置</span>
            <span class="st-row-s">没有声音或横幅时，把本应用的通知级别调成「高」</span>
          </span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
      </div>

      <p class="st-group">性能与存储</p>
      <div class="st-card">
        <button type="button" class="st-row" id="st-go-perf">
          <span class="st-row-t is-col">
            <span>性能与内存保护</span>
            <span class="st-row-s">按设备调节算力与内存占用，减少卡顿与崩溃</span>
          </span>
          <span class="st-row-v" id="st-perf-val">默认</span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <div class="st-row" id="st-keep">
          <span class="st-row-t is-col">
            <span>锁屏后保持画质提升</span>
            <span class="st-row-s" id="st-keep-s">把画质提升加入「忽略电池优化」白名单，锁屏或切到后台后处理大图不会被系统冻结（推荐开启）。</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-keep" role="switch"
                  aria-checked="false" aria-label="锁屏后保持画质提升"><span class="st-sw-k"></span></button>
        </div>
        <button type="button" class="st-row" id="st-dir">
          <span class="st-row-t is-col">
            <span>保存目录</span>
            <span class="st-row-s" id="st-dir-s">Download/Wow画质提升</span>
          </span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="st-row" id="st-dir-reset" hidden>
          <span class="st-row-t">恢复默认保存目录</span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="st-row" id="st-clear">
          <span class="st-row-t">清除缓存</span>
          <span class="st-row-v" id="st-cache-val">—</span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
      </div>

      <p class="st-group">关于与支持</p>
      <div class="st-card">
        <button type="button" class="st-row" id="st-update">
          <span class="st-row-t">检查更新</span>
          <span class="st-row-v" id="st-update-val">—</span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <div class="st-row" id="st-auto">
          <span class="st-row-t">启动时自动检查更新</span>
          <button type="button" class="st-sw" id="st-sw-autoupd" role="switch"
                  aria-checked="true" aria-label="启动时自动检查更新"><span class="st-sw-k"></span></button>
        </div>
        <div class="st-row" id="st-clear-apk">
          <span class="st-row-t is-col">
            <span>清除旧版安装包</span>
            <span class="st-row-s">安装到新版本后，旧版安装包自动清除</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-autoclean" role="switch"
                  aria-checked="true" aria-label="清除旧版安装包"><span class="st-sw-k"></span></button>
        </div>
        <button type="button" class="st-row" id="st-github">
          <span class="st-row-t is-col">
            <span>GitHub 仓库</span>
            <span class="st-row-s">源码与更新记录</span>
          </span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14 5h5v5"/><path d="M19 5l-8 8"/><path d="M18 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>
        </button>
        <button type="button" class="st-row" id="st-replay-ob">
          <span class="st-row-t is-col">
            <span>重新查看引导页</span>
            <span class="st-row-s">再次浏览欢迎、说明与初始设置</span>
          </span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="st-row" id="st-go-diag">
          <span class="st-row-t is-col">
            <span>诊断日志</span>
            <span class="st-row-s">查看、复制、分享或导出本地脱敏运行记录</span>
          </span>
          <span class="st-row-v" id="st-diag-count"></span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="st-row" id="st-feedback">
          <span class="st-row-t is-col">
            <span>问题反馈</span>
            <span class="st-row-s">前往 GitHub 提交 Issue，自动附带机型与脱敏异常摘要</span>
          </span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
        <button type="button" class="st-row" id="st-go-support">
          <span class="st-row-t is-col">
            <span>支持开发</span>
            <span class="st-row-s">微信扫码，支持继续维护</span>
          </span>
          <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
        </button>
      </div>
    </div>
  </section>

  ${HISTORY_HTML}

  <section class="st-page" id="st-diag" hidden>
    <header class="st-bar">
      <button type="button" class="st-back" id="st-diag-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">诊断日志</h2>
      <button type="button" class="st-hist-pick" id="st-diag-clear">清空</button>
    </header>
    <div class="st-body">
      <p class="st-diag-desc">日志只保存在本机，上限 256 KB 自动滚动覆盖；写盘前已自动脱敏令牌与密钥。「有异常自动上报」默认开启，错误与崩溃会以脱敏摘要发送给开发者，可在设置中关闭。</p>
      <div class="st-card st-diag-opt" id="st-diag-opt">
        <div class="st-row">
          <span class="st-row-t is-col">
            <span>有异常自动上报</span>
            <span class="st-row-s">出现错误或崩溃时自动发送脱敏摘要，帮助定位问题</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-autoreport" role="switch"
                  aria-checked="true" aria-label="有异常自动上报"><span class="st-sw-k"></span></button>
        </div>
      </div>
      <button type="button" class="st-diag-fold" id="st-diag-env-toggle" aria-expanded="false"
              aria-controls="st-diag-env">
        <span>环境信息</span>
        <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
             stroke="currentColor" stroke-width="2" stroke-linecap="round"
             stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
      </button>
      <pre class="st-diag-env" id="st-diag-env" hidden></pre>
      <div class="st-diag-acts">
        <button type="button" class="st-diag-btn" id="st-diag-copy">复制全部</button>
        <button type="button" class="st-diag-btn" id="st-diag-share">分享文件</button>
        <button type="button" class="st-diag-btn is-primary" id="st-diag-save">保存到下载</button>
      </div>
      <button type="button" class="st-diag-fold" id="st-diag-log-toggle" aria-expanded="false"
              aria-controls="st-diag-list">
        <span>日志记录<span class="st-diag-fold-n" id="st-diag-log-n"></span></span>
        <svg class="st-chev" viewBox="0 0 24 24" width="18" height="18" fill="none"
             stroke="currentColor" stroke-width="2" stroke-linecap="round"
             stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7"/></svg>
      </button>
      <div class="st-diag-list" id="st-diag-list" hidden></div>
      <p class="st-diag-empty" id="st-diag-empty">暂无运行或异常记录</p>
    </div>
  </section>

  <section class="st-page" id="st-theme" hidden>
    <header class="st-bar">
      <button type="button" class="st-back" id="st-theme-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">主题与外观</h2>
    </header>
    <div class="st-body">
      <p class="st-group">外观</p>
      <div class="st-nav-style-wrap" id="st-nav-style-wrap">
        <button type="button" class="st-nav-style-row" id="st-nav-style-row"
                aria-haspopup="listbox" aria-expanded="false" aria-controls="st-nav-pop">
          <span>导航栏样式</span>
          <span class="st-nav-style-val" id="st-nav-style-val">标准贴底</span>
          <svg class="st-nav-style-chev" viewBox="0 0 24 24" width="22" height="22" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M7 10l5-5 5 5M7 14l5 5 5-5"/></svg>
        </button>
        <div class="st-nav-pop" id="st-nav-pop" role="listbox" aria-label="导航栏样式" hidden>
          <button type="button" class="st-nav-pop-b" data-nav-style="liquid" role="option" aria-selected="false">
            <span>液态玻璃</span>
            <svg class="st-nav-pop-tick" viewBox="0 0 24 24" width="22" height="22" fill="none"
                 stroke="currentColor" stroke-width="2.4" stroke-linecap="round"
                 stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 12.5l5 5L20 6.5"/></svg>
          </button>
          <button type="button" class="st-nav-pop-b" data-nav-style="float" role="option" aria-selected="false">
            <span>普通悬浮</span>
            <svg class="st-nav-pop-tick" viewBox="0 0 24 24" width="22" height="22" fill="none"
                 stroke="currentColor" stroke-width="2.4" stroke-linecap="round"
                 stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 12.5l5 5L20 6.5"/></svg>
          </button>
          <button type="button" class="st-nav-pop-b" data-nav-style="flat" role="option" aria-selected="true">
            <span>标准贴底</span>
            <svg class="st-nav-pop-tick" viewBox="0 0 24 24" width="22" height="22" fill="none"
                 stroke="currentColor" stroke-width="2.4" stroke-linecap="round"
                 stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 12.5l5 5L20 6.5"/></svg>
          </button>
        </div>
      </div>

      <div class="st-card">
        <button type="button" class="st-tone-h" id="st-tone-h" aria-expanded="true"
                aria-controls="st-tone-b">
          <svg class="st-tone-i" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
               aria-hidden="true" focusable="false">
            <path d="M12 3a9 9 0 1 0 0 18h1.7a2.3 2.3 0 0 0 0-4.6h-1.4a2.3 2.3 0 0 1 0-4.6h3.4A5.3 5.3 0 0 0 21 6.5C21 4.6 17 3 12 3Z"/>
            <circle cx="7.6" cy="11" r="1.1"/><circle cx="10.2" cy="7.2" r="1.1"/>
            <circle cx="14.4" cy="6.6" r="1.1"/><circle cx="17.4" cy="9.2" r="1.1"/>
          </svg>
          <span class="st-tone-t">主题色</span>
          <svg class="st-chev st-tone-c" viewBox="0 0 24 24" width="18" height="18" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M6 15l6-6 6 6"/></svg>
        </button>
        <div class="st-tone-b" id="st-tone-b">
          <div class="st-row st-row-static">
            <span class="st-row-t is-col">
              <span>动态色彩</span>
              <span class="st-row-s" id="st-tone-s">从系统壁纸自动取色</span>
            </span>
            <button type="button" class="st-sw" id="st-sw-tone" role="switch"
                    aria-checked="false" aria-label="动态色彩"><span class="st-sw-k"></span></button>
          </div>
        </div>
      </div>

      <p class="st-group">外观模式</p>
      <div class="st-card">
        <p class="st-hint">选择应用的明暗外观</p>
        <div class="st-seg" role="radiogroup" aria-label="外观模式">
          <button type="button" class="st-seg-b" data-mode="follow" role="radio"
                  aria-checked="false">跟随系统</button>
          <button type="button" class="st-seg-b" data-mode="light" role="radio"
                  aria-checked="true">浅色</button>
          <button type="button" class="st-seg-b" data-mode="dark" role="radio"
                  aria-checked="false">深色</button>
        </div>
      </div>
    </div>
  </section>

  <section class="st-page" id="st-lang" hidden>
    <header class="st-bar">
      <button type="button" class="st-back" id="st-lang-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">语言/Language</h2>
    </header>
    <div class="st-body">
      <div class="st-card">
        <button type="button" class="st-row st-lang-row" data-lang="follow">
          <span class="st-row-t">跟随系统</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="zh-CN">
          <span class="st-row-t">简体中文</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="zh-TW">
          <span class="st-row-t">繁體中文</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="en">
          <span class="st-row-t">English</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="ja">
          <span class="st-row-t">日本語</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="es">
          <span class="st-row-t">Español</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="hi">
          <span class="st-row-t">हिन्दी</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="ru">
          <span class="st-row-t">Русский</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="fr">
          <span class="st-row-t">Français</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="pt">
          <span class="st-row-t">Português</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="vi">
          <span class="st-row-t">Tiếng Việt</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
        <button type="button" class="st-row st-lang-row" data-lang="id">
          <span class="st-row-t">Bahasa Indonesia</span>
          <svg class="st-lang-tick" viewBox="0 0 24 24" width="20" height="20" fill="none"
               stroke="currentColor" stroke-width="2.2" stroke-linecap="round"
               stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 13l4 4L19 7"/></svg>
        </button>
      </div>
      <p class="st-lang-note" id="st-lang-note" hidden>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none"
             stroke="currentColor" stroke-width="2" stroke-linecap="round"
             stroke-linejoin="round" aria-hidden="true" focusable="false">
          <circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/>
        </svg>
        <span id="st-lang-note-t"></span>
      </p>
    </div>
  </section>

  <section class="st-page" id="st-support" hidden>
    <header class="st-bar">
      <button type="button" class="st-back" id="st-support-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">支持开发</h2>
      <button type="button" class="st-bar-link" id="st-go-thanks">感谢名单</button>
    </header>
    <div class="st-body">
      <div class="st-sup-head">
        <span class="st-sup-ico">
          <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor"
               stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
               aria-hidden="true" focusable="false">
            <path d="M12 19.6C9.2 17.4 5 14.2 5 10.8A3.6 3.6 0 0 1 12 8.4a3.6 3.6 0 0 1 7 2.4c0 3.4-4.2 6.6-7 8.8Z"/>
            <path d="M9 12.4c1.2.7 2.8.6 3.8-.2"/>
          </svg>
        </span>
        <span class="st-sup-ht">
          <span class="st-sup-t">支持开发</span>
          <span class="st-sup-s">你的支持，是继续维护下去的动力</span>
        </span>
      </div>

      <div class="st-sup-deck" id="st-sup-deck">
        <article class="st-card st-sup-swipe" id="st-sup-card">
          <p class="st-sup-ct">微信扫码捐款</p>
          <div class="st-sup-qr">
            <img id="st-sup-img" src="../../support/wechat.png" alt="微信收款码" width="216" height="216">
          </div>
          <p class="st-sup-hint">保存到相册后，打开微信「扫一扫」，右上角相册里选这张图即可</p>
        </article>
        <article class="st-card st-sup-swipe" id="st-sup-afd-card">
          <p class="st-sup-ct">爱发电捐款</p>
          <div class="st-sup-qr is-afdian">
            <img id="st-sup-afd-img" src="../../support/afdian.png" alt="爱发电图标" width="172" height="172">
          </div>
          <button type="button" class="st-sup-link" id="st-sup-afd-link">https://afdian.com/a/wow508</button>
        </article>
      </div>

      <div class="st-sup-swipe-hint" id="st-sup-swipe-hint">
        <span class="st-sup-dots" aria-hidden="true"><span class="st-sup-dot is-on"></span><span class="st-sup-dot"></span></span>
        <span>左右滑动切换</span>
      </div>

      <div class="st-sup-empty" id="st-sup-empty" hidden>
        收款码还没有放进应用，这一项暂时是空的。
      </div>

      <div class="st-sup-note">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
             stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false">
          <circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>
        </svg>
        <p>觉得有用、愿意的话，可以扫码支持一下。</p>
      </div>

      <p class="st-sup-thanks">感谢每一份支持</p>

      <div class="st-sup-actions" id="st-sup-actions">
        <button type="button" class="st-sup-save" id="st-sup-save">保存收款码到相册</button>
        <button type="button" class="st-sup-save" id="st-sup-afd-go" hidden>前往爱发电支持</button>
      </div>
    </div>
  </section>

  <section class="st-page" id="st-thanks" hidden>
    <header class="st-bar">
      <button type="button" class="st-back" id="st-thanks-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">感谢名单</h2>
    </header>
    <div class="st-body">
      <p class="st-thanks-desc">感谢每一位支持开发的人。</p>
      <ul class="st-thanks-list" id="st-thanks-list" hidden></ul>
      <p class="st-thanks-empty" id="st-thanks-empty">暂时还没有支持者名单，欢迎成为第一位支持者。</p>
    </div>
  </section>

  <section class="st-page" id="st-perf" hidden>
    <header class="st-bar">
      <button type="button" class="st-back" id="st-perf-back" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true" focusable="false"><path d="M15 5l-7 7 7 7"/></svg>
      </button>
      <h2 class="st-title">性能与内存保护</h2>
    </header>
    <div class="st-body">
      <p class="st-group">推理后端</p>
      <div class="st-card">
        <div class="st-row" id="st-gpu">
          <span class="st-row-t is-col">
            <span>GPU 加速</span>
            <span class="st-row-s" id="st-gpu-s">开启后优先用 Vulkan 推理，关闭则回退 WASM</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-gpu" role="switch"
                  aria-checked="true" aria-label="GPU 加速"><span class="st-sw-k"></span></button>
        </div>
      </div>

      <p class="st-group">内存与分块</p>
      <div class="st-card">
        <div class="st-row" id="st-tiling">
          <span class="st-row-t is-col">
            <span>自动分块</span>
            <span class="st-row-s" id="st-tiling-s">把大图切成小块计算，降低内存峰值</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-tiling" role="switch"
                  aria-checked="true" aria-label="自动分块"><span class="st-sw-k"></span></button>
        </div>
        <div class="st-row" id="st-tile">
          <span class="st-row-t is-col">
            <span>分块大小（tile）</span>
            <span class="st-row-s">较小的块更省内存，但更慢</span>
          </span>
          <select class="st-sel" id="st-tile-sel" aria-label="分块大小">
            <option value="32">32</option>
            <option value="48">48</option>
            <option value="64" selected>64</option>
            <option value="96">96</option>
            <option value="128">128</option>
          </select>
        </div>
        <div class="st-row" id="st-conc">
          <span class="st-row-t is-col">
            <span>最大并发数</span>
            <span class="st-row-s" id="st-conc-s">同时处理的块数，移动端建议 1</span>
          </span>
          <select class="st-sel" id="st-conc-sel" aria-label="最大并发数">
            <option value="1" selected>1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
          </select>
        </div>
        <div class="st-row" id="st-mem">
          <span class="st-row-t is-col">
            <span>超大图内存保护</span>
            <span class="st-row-s" id="st-mem-s">超过阈值的图片先询问，避免内存不足崩溃</span>
          </span>
          <button type="button" class="st-sw" id="st-sw-mem" role="switch"
                  aria-checked="true" aria-label="超大图内存保护"><span class="st-sw-k"></span></button>
        </div>
        <div class="st-row" id="st-mem-limit">
          <span class="st-row-t is-col">
            <span>内存保护阈值</span>
            <span class="st-row-s">长边或总像素超过时提示</span>
          </span>
          <select class="st-sel" id="st-mem-sel" aria-label="内存保护阈值">
            <option value="2000">2000 像素</option>
            <option value="3000" selected>3000 像素</option>
            <option value="4000">4000 像素</option>
            <option value="6000">6000 像素</option>
          </select>
        </div>
      </div>
      <p class="st-group" id="st-perf-hint">设置会在下一次提升画质时生效</p>
    </div>
  </section>
</div>
<p class="st-toast" id="st-toast" role="status" aria-live="polite"></p>

<div class="st-modal st-sheet" id="st-dlg" hidden>
  <div class="st-dlg" role="dialog" aria-modal="true" aria-labelledby="st-dlg-title">
    <span class="st-dlg-grab" aria-hidden="true"></span>
    <h3 class="st-dlg-h" id="st-dlg-title">发现新版本</h3>
    <p class="st-dlg-p" id="st-dlg-p"></p>
    <div class="st-dlg-log">
      <p class="st-dlg-log-t">更新日志</p>
      <div class="st-dlg-log-b" id="st-dlg-n"></div>
    </div>
    <p class="st-dlg-size" id="st-dlg-size"></p>
    <p class="st-dlg-speed" id="st-dlg-speed" hidden></p>
    <div class="st-dlg-prog" id="st-dlg-prog" hidden>
      <div class="st-dlg-track"><span class="st-dlg-fill" id="st-dlg-fill"></span></div>
      <p class="st-dlg-prog-t" id="st-dlg-prog-t"></p>
    </div>
    <button type="button" class="st-dlg-btn st-dlg-primary" id="st-dlg-now">立刻安装</button>
    <div class="st-dlg-sub">
      <button type="button" class="st-dlg-link" id="st-dlg-later">稍后安装</button>
      <button type="button" class="st-dlg-link" id="st-dlg-skip">跳过此版本</button>
    </div>
  </div>
</div>

<div class="st-modal" id="st-cf" hidden>
  <div class="st-dlg" role="dialog" aria-modal="true" aria-labelledby="st-cf-title">
    <h3 class="st-dlg-h" id="st-cf-title"></h3>
    <p class="st-dlg-p" id="st-cf-p"></p>
    <button type="button" class="st-dlg-btn st-dlg-primary" id="st-cf-ok"></button>
    <div class="st-dlg-sub">
      <button type="button" class="st-dlg-link" id="st-cf-no"></button>
    </div>
  </div>
</div>
`;

/* 首屏引导：必须排在多语言运行时之前。先问原生有没有偏好镜像，
   有就把 localStorage 里缺的键补回去；已有值一律不动，绝不让备份覆盖
   用户刚改过的设置。桌面版没有 WowNative，整段直接跳过。 */
const BOOTSTRAP_JS = `
(function () {
  "use strict";
  var KEYS = ${SETTING_KEYS_SRC};
  var raw = "";
  try {
    if (window.WowNative && typeof window.WowNative.getJsSettings === "function") {
      raw = window.WowNative.getJsSettings() || "";
    }
  } catch (e) { raw = ""; }
  if (!raw) return;
  var saved = null;
  try { saved = JSON.parse(raw); } catch (e) { return; }
  if (!saved || typeof saved !== "object") return;
  for (var i = 0; i < KEYS.length; i++) {
    var k = KEYS[i];
    if (!Object.prototype.hasOwnProperty.call(saved, k)) continue;
    try {
      if (localStorage.getItem(k) === null) localStorage.setItem(k, String(saved[k]));
    } catch (e) {}
  }
})();
`;

const SETTINGS_JS = `
(function () {
  "use strict";
  /* 支持者名单（构建时由 SUPPORTERS 内联；留空则显示空状态） */
  var THANKS = ${inlineJson(SUPPORTERS)};
  var KEY = "wow.upscale.theme";
  var root = document.documentElement;
  var mq = window.matchMedia("(prefers-color-scheme: dark)");
  var SETTING_KEYS = ${SETTING_KEYS_SRC};

  /* 把当前偏好写一份到原生 SharedPreferences。只在原生通道存在时有动作，
     桌面版照旧只用 localStorage。写失败也不影响页面继续用设置。 */
  function backupSettings() {
    if (!window.WowNative || typeof window.WowNative.setJsSettings !== "function") return;
    var o = {};
    for (var i = 0; i < SETTING_KEYS.length; i++) {
      var k = SETTING_KEYS[i];
      var v = null;
      try { v = localStorage.getItem(k); } catch (e) {}
      if (v !== null) o[k] = v;
    }
    try { window.WowNative.setJsSettings(JSON.stringify(o)); } catch (e) {}
  }
  window.__wowBackupSettings = backupSettings;
  var state = { follow: false, dark: false };
  function tr(key, vars) {
    var w = window.__wowI18n;
    return w ? w.t(key, vars) : key;
  }

  try {
    var raw = localStorage.getItem(KEY);
    if (raw) {
      var o = JSON.parse(raw);
      if (o) { state.follow = o.follow === true; state.dark = !!o.dark; }
    }
  } catch (e) {}

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
    backupSettings();
  }
  /* 系统深浅：安卓版问原生（Configuration.uiMode），网页和桌面走媒体查询。
     WebView 的 prefers-color-scheme 会被 App 主题带偏（系统是浅色也可能报 dark），
     上一版「一开跟随系统就变深色」就是这么来的，所以原生优先。 */
  function sysDark() {
    var n = native("isSystemDark");
    return typeof n === "boolean" ? n : mq.matches;
  }
  function nowDark() { return state.follow ? sysDark() : state.dark; }
  /* 原生能力：安卓版有 WowNative，桌面和网页没有，当作没有处理。
     注意别给无参方法塞实参：Android 的 JS 桥接按方法签名反射调用，
     参数个数对不上会抛异常（被这里吞掉，但调用就白费了）。 */
  function native(fn, arg) {
    if (!window.WowNative || typeof window.WowNative[fn] !== "function") return null;
    try {
      return arguments.length > 1 ? window.WowNative[fn](arg) : window.WowNative[fn]();
    } catch (e) { return null; }
  }
  function syncBars() { native("setNight", nowDark()); }

  function setSw(el, on) {
    if (!el) return;
    el.classList.toggle("is-on", !!on);
    el.setAttribute("aria-checked", on ? "true" : "false");
  }
  function render() {
    /* 三选一：跟随系统 / 浅色 / 深色，选中项用主题色描出来 */
    var mode = state.follow ? "follow" : (state.dark ? "dark" : "light");
    var segs = document.querySelectorAll("#st-theme .st-seg-b");
    for (var i = 0; i < segs.length; i++) {
      segs[i].setAttribute("aria-checked",
        segs[i].getAttribute("data-mode") === mode ? "true" : "false");
    }
    /* 设置列表右侧不回显当前深浅值（主题与外观页内三选一仍标明选中态） */
  }
  /* 深浅切换后重新取色：浅深两套色板一起拿回来，按当前深浅选一套铺上。
     跟在 syncBars 后面，原生才知道新深浅。 */
  function syncAccent() {
    var raw = native("getThemeColor");
    if (!raw) return;
    try {
      var t = JSON.parse(raw);
      if (t && t.dynamic && t.light && t.dark) {
        pal = { light: t.light, dark: t.dark };
        applyPalette();
      } else {
        pal = null;
        clearPalette();
      }
    } catch (e) {}
  }
  function apply() {
    /* 深浅始终写成明确的 data-theme，不让媒体查询插手配色：
       跟随系统时用原生给的答案，手动时用选定的值。 */
    root.setAttribute("data-theme", nowDark() ? "dark" : "light");
    syncBars();
    syncAccent();
    render();
  }
  /* 供首次启动引导页直接设置外观，走与设置页同一套保存与状态栏同步 */
  window.__wowSetThemeMode = function (mode) {
    if (mode === "follow") state.follow = true;
    else { state.follow = false; state.dark = mode === "dark"; }
    save();
    apply();
  };

  /* 系统切深色：跟随模式整页换肤，手动模式只重算状态栏 */
  function onSysChange() {
    if (state.follow) { apply(); return; }
    syncBars();
    render();
  }
  if (mq.addEventListener) mq.addEventListener("change", onSysChange);
  else if (mq.addListener) mq.addListener(onSysChange);

  /* Activity 遇到 uiMode 变化会调这里。跟随模式整页换肤，
     手动模式只需把状态栏再对齐一次 */
  window.__wowSyncNight = onSysChange;

  /* 层级：设置列表和主题页各占一层历史，返回键一层层退。
     进入方式改为底部导航栏三个按钮，不再有右上角齿轮。 */
  var layer = document.getElementById("st-layer");
  var pageMain = document.getElementById("st-main");
  var pageTheme = document.getElementById("st-theme");
  var pageLang = document.getElementById("st-lang");
  var pagePerf = document.getElementById("st-perf");
  var pageSupport = document.getElementById("st-support");
  var pageThanks = document.getElementById("st-thanks");
  var pageHist = document.getElementById("st-hist");
  var pageDiag = document.getElementById("st-diag");
  var steps = [];
  var layerDepth = 0;     /* 当前设置/历史层在浏览器历史里压了几格 */
  var closingLayer = false;

  /* 在设置/历史层里重载（例如切换语言会 location.reload）后，浏览器历史还
     留着带 wowLayer 的旧层状态，但本页已回到功能主页；清掉标记，免得之后
     按返回键把旧层又弹出来，看起来像「没点历史自己进历史了」。 */
  try {
    if (history.state && history.state.wowLayer) {
      history.replaceState(null, "", location.href);
    }
  } catch (e) {}

  var nav = document.getElementById("st-nav");
  var navBtns = nav ? nav.querySelectorAll(".st-nav-b") : [];
  var NAV_STYLE_KEY = "wow.upscale.navStyle";
  var NAV_STYLE_DEFAULT = "flat";
  var NAV_STYLE_LABEL = { liquid: "液态玻璃", float: "普通悬浮", flat: "标准贴底" };
  var NAV_STYLE_TR = { liquid: "nav_style_liquid", float: "nav_style_float", flat: "nav_style_flat" };
  var navStyleRow = document.getElementById("st-nav-style-row");
  var navStyleVal = document.getElementById("st-nav-style-val");
  var navPop = document.getElementById("st-nav-pop");
  var navPopBtns = navPop ? navPop.querySelectorAll(".st-nav-pop-b") : [];

  function markNav(active) {
    for (var i = 0; i < navBtns.length; i++) {
      var on = navBtns[i].getAttribute("data-nav") === active;
      navBtns[i].classList.toggle("is-on", on);
      if (on) navBtns[i].setAttribute("aria-current", "page");
      else navBtns[i].removeAttribute("aria-current");
    }
  }
  function navStyle() {
    try {
      var v = localStorage.getItem(NAV_STYLE_KEY);
      return NAV_STYLE_LABEL[v] ? v : NAV_STYLE_DEFAULT;
    } catch (e) { return NAV_STYLE_DEFAULT; }
  }
  function applyNavStyle(v, save) {
    var s = NAV_STYLE_LABEL[v] ? v : NAV_STYLE_DEFAULT;
    if (nav) nav.setAttribute("data-style", s);
    document.documentElement.setAttribute("data-nav-style", s);
    if (navStyleVal) navStyleVal.textContent = tr(NAV_STYLE_TR[s]);
    for (var i = 0; i < navPopBtns.length; i++) {
      navPopBtns[i].setAttribute("aria-selected",
        navPopBtns[i].getAttribute("data-nav-style") === s ? "true" : "false");
    }
    if (save !== false) {
      try { localStorage.setItem(NAV_STYLE_KEY, s); } catch (e) {}
      if (typeof backupSettings === "function") backupSettings();
    }
  }
  function closeNavPop() {
    if (navPop) navPop.hidden = true;
    if (navStyleRow) navStyleRow.setAttribute("aria-expanded", "false");
  }
  if (navStyleRow) {
    navStyleRow.addEventListener("click", function (e) {
      e.stopPropagation();
      var open = navPop && navPop.hidden;
      if (navPop) navPop.hidden = !open;
      navStyleRow.setAttribute("aria-expanded", open ? "true" : "false");
    });
  }
  for (var ni = 0; ni < navPopBtns.length; ni++) {
    navPopBtns[ni].addEventListener("click", function () {
      applyNavStyle(this.getAttribute("data-nav-style"));
      closeNavPop();
    });
  }
  document.addEventListener("click", function (e) {
    if (navPop && !navPop.hidden && !(e.target && e.target.closest
        && e.target.closest("#st-nav-style-wrap"))) closeNavPop();
  });
  applyNavStyle(navStyle(), false);

  /* 导航栏可见性：主工具页、设置主页、历史页显示；二级页隐藏；
     历史页进入多选模式时底部是删除操作条（z-index 84），必须收起导航
     （z-index 85），否则删除按钮被压在导航下面点不到。 */
  function syncNavHidden() {
    if (!nav) return;
    var cur = steps[steps.length - 1];
    var sub = !layer.hidden && cur !== "main" && cur !== "hist";
    /* 相册沉浸视图占满全屏，与多选模式一样收起底部导航 */
    var immerse = pageHist && pageHist.getAttribute("data-hist-view") === "immerse";
    nav.hidden = sub || (!layer.hidden && cur === "hist" && (!!picking || !!immerse));
  }
  function resetShowPages(name) {
    pageMain.hidden = name !== "main";
    pageTheme.hidden = name !== "theme";
    pageLang.hidden = name !== "lang";
    pagePerf.hidden = name !== "perf";
    pageSupport.hidden = name !== "support";
    pageThanks.hidden = name !== "thanks";
    pageHist.hidden = name !== "hist";
    pageDiag.hidden = name !== "diag";
  }
  function showPage(name) {
    /* 切页统一收起样式下拉：按返回键退出主题页时不走 click，
       否则下次再进主题页下拉还停在展开状态 */
    closeNavPop();
    resetShowPages(name);
    if (typeof syncHistViewClass === "function") syncHistViewClass(name);
    layer.scrollTop = 0;
    markNav(name === "hist" ? "hist" : "set");
    if (name === "support") supOnShow();
    if (name === "thanks") renderThanks();
    if (name === "lang") renderLang();
    if (name === "hist" && typeof window.__wowHistReload === "function") window.__wowHistReload();
    else if (typeof resetHistPick === "function") resetHistPick();
    if (name === "diag") renderDiag();
    syncNavHidden();
    render();
  }
  /* 每压一格页面历史都带上 steps 快照与 wowLayer 标记；返回时以快照为准
     校正 steps，弹窗 / 大图 / 导航栏交错时也不会出现 steps 与浏览器栈错位。 */
  function pushStepsState(name) {
    try {
      history.pushState({ wowSettings: name, wowSteps: steps.slice(), wowLayer: 1 }, "");
      layerDepth++;
    } catch (e) {}
  }
  function openLayer(target) {
    if (closingLayer) return;
    var first = target || "main";
    closeNavPop();
    if (layer.hidden) {
      layer.hidden = false;
      document.body.style.overflow = "hidden";
      steps = [first];
      showPage(first);
      pushStepsState(first);
      refreshCache();
      if (typeof refreshDir === "function") refreshDir();
      if (typeof refreshDiagCount === "function") refreshDiagCount();
    } else if (steps[steps.length - 1] !== first) {
      /* 「设置」与「历史」都按同一套压栈规则走：
         以前从历史页点设置只调 showPage("main") 不改 steps/history，
         再从设置进二级页、按返回会直接弹回历史页；
         或在「设置→主题→历史」时点设置走 history.back() 退到主题页，
         都不是用户点的设置主页。统一 push(first) 让页面、steps、浏览器栈三者一致。 */
      push(first);
    }
  }
  function closeLayer(fromHistory) {
    if (layer.hidden) { closingLayer = false; return; }
    closeNavPop();
    if (fromHistory) {
      closingLayer = false;
      layerDepth = 0;
      layer.hidden = true;
      document.body.style.overflow = "";
      steps = [];
      /* 收层时把二级页一并复位，避免关层后 DOM 里功能主页与历史页
         同时处于未隐藏状态（再次进层或回调触发时状态错乱） */
      resetShowPages("main");
      if (layer) layer.classList.remove("is-hist-immerse");
      if (typeof resetHistPick === "function") resetHistPick();
      markNav("home");
      syncNavHidden();
      return;
    }
    /* 从「功能→历史→设置」等多层进入时，只 back 一格会退回历史页而不是
       功能主页；按记录的层深度一次退到进入前那格。超时兜底防止 WebView
       吞掉 go() 时把 closingLayer 永久卡住。 */
    if (closingLayer) return;
    if (layerDepth <= 0) { closeLayer(true); return; }
    closingLayer = true;
    setTimeout(function () {
      if (closingLayer) { closingLayer = false; closeLayer(true); }
    }, 800);
    try { history.go(-layerDepth); } catch (e) { closingLayer = false; closeLayer(true); }
  }

  window.addEventListener("popstate", function (e) {
    if (skipPop > 0) { skipPop--; return; }
    /* 确认弹窗开着时，返回键先关它，当作「否」。
       这一下已经弹掉了页面的一格历史，补回来，层级才不会错位。 */
    if (cf && !cf.hidden) {
      closeCf(false);
      try {
        history.pushState({ wowSettings: steps[steps.length - 1] || "main",
                            wowSteps: steps.slice(), wowLayer: 1 }, "");
      } catch (err) {}
      return;
    }
    /* 弹窗开着时，返回键先关弹窗 */
    if (dlg && !dlg.hidden) { dlgPushed = false; hideDlg(false); return; }
    /* 历史大图占一层历史，返回键先收起大图，底下的设置页留在原位 */
    if (viewBox && !viewBox.hidden) { closeView(false); return; }
    if (layer.hidden || !steps.length) return;
    if (e && e.state && e.state.wowLayer && Array.isArray(e.state.wowSteps)) {
      layerDepth = Math.max(0, layerDepth - 1);
      steps = e.state.wowSteps.slice();
    } else {
      /* 退到不带 wowLayer 的条目，就是打开设置/历史层之前的那格，
         直接收层，不要只 pop 一格把上一条 tab 又显示出来。 */
      steps = [];
      layerDepth = 0;
    }
    var top = steps[steps.length - 1];
    if (top) showPage(top);
    else closeLayer(true);
  });

  document.getElementById("st-close").addEventListener("click", function () { closeLayer(false); });

  /* 底部导航栏：功能回工具页，历史直达历史页，设置进设置列表。
     历史直达不走 history.back()/条件 push：弹窗或大图历史层与 steps 偶尔错位时，
     push() 会因 steps 顶端已是 hist 直接返回，表现为「点了没反应」。 */
  function openHistDirect() {
    if (closingLayer) return;
    closeNavPop();
    if (layer.hidden) { openLayer("hist"); return; }
    if (steps[steps.length - 1] === "hist") { showPage("hist"); return; }
    steps.push("hist");
    showPage("hist");
    pushStepsState("hist");
  }
  function popNav(btn) {
    if (!btn) return;
    btn.classList.remove("is-popping");
    void btn.offsetWidth; /* 强制重排，保证连续点击同一按钮也能重播弹跳 */
    btn.classList.add("is-popping");
  }
  if (nav) {
    for (var bi = 0; bi < navBtns.length; bi++) {
      navBtns[bi].addEventListener("animationend", function () {
        this.classList.remove("is-popping");
      });
      navBtns[bi].addEventListener("click", function () {
        popNav(this);
        var dest = this.getAttribute("data-nav");
        if (dest === "home") closeLayer(false);
        else if (dest === "hist") openHistDirect();
        else openLayer("main");
      });
    }
  }

  /* 二级页压一层历史，返回键、返回箭头都走 history.back() */
  function push(name) {
    if (closingLayer) return;
    if (steps[steps.length - 1] === name) return;
    steps.push(name);
    showPage(name);
    pushStepsState(name);
  }
  document.getElementById("st-theme-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
  });
  document.getElementById("st-go-theme").addEventListener("click", function () {
    push("theme");
  });
  document.getElementById("st-lang-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
  });
  document.getElementById("st-go-lang").addEventListener("click", function () {
    push("lang");
  });
  document.getElementById("st-perf-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
  });
  document.getElementById("st-go-perf").addEventListener("click", function () {
    push("perf");
  });
  document.getElementById("st-support-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
  });
  document.getElementById("st-go-support").addEventListener("click", function () {
    push("support");
  });
  document.getElementById("st-go-thanks").addEventListener("click", function () {
    push("thanks");
  });
  document.getElementById("st-thanks-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
  });
  document.getElementById("st-hist-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
    else closeLayer(false);
  });
  document.getElementById("st-diag-back").addEventListener("click", function () {
    if (steps.length > 1) history.back();
  });
  document.getElementById("st-go-diag").addEventListener("click", function () {
    push("diag");
  });
  /* 重新查看首次启动引导：清掉完成标记并镜像给原生，再关设置层重放 */
  document.getElementById("st-replay-ob").addEventListener("click", function () {
    try {
      localStorage.setItem("wow.upscale.onboarded", "0");
      localStorage.removeItem("wow.upscale.obPage");
    } catch (e) {}
    try { if (window.WowNative) window.WowNative.setOnboarded(false); } catch (e) {}
    backupSettings();
    closeLayer();
    if (window.__wowOnboarding) window.__wowOnboarding.show();
  });

  /* 感谢名单：数据在构建时由 SUPPORTERS 内联，这里只负责渲染与空状态。
     用 textContent 写名字与留言，不拼 HTML。 */
  function renderThanks() {
    var list = document.getElementById("st-thanks-list");
    var empty = document.getElementById("st-thanks-empty");
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    var shown = 0;
    for (var i = 0; i < THANKS.length; i++) {
      var it = THANKS[i];
      var name = "", note = "";
      if (typeof it === "string") name = it.trim();
      else if (it && typeof it === "object") {
        name = String(it.name == null ? "" : it.name).trim();
        note = String(it.note == null ? "" : it.note).trim();
      }
      if (!name) continue;
      var li = document.createElement("li");
      li.className = "st-thanks-item";
      var n = document.createElement("span");
      n.className = "st-thanks-name";
      n.textContent = name;
      li.appendChild(n);
      if (note) {
        var s = document.createElement("span");
        s.className = "st-thanks-note";
        s.textContent = note;
        li.appendChild(s);
      }
      list.appendChild(li);
      shown++;
    }
    list.hidden = shown === 0;
    if (empty) empty.hidden = shown > 0;
  }

  /* 支持开发：收款码 / 爱发电图标随包放在 assets/support 下，安卓侧直接读
     收款码资源写进相册，不用页面转 base64；桌面版没有这条通道，退化成浏览器下载。
     卡片参考 YunX 支持页做成堆叠轮播：当前卡片居中，另一张缩小、轻微倾斜从
     一侧露出，左右滑动循环换牌。 */
  var AFDIAN_URL = "https://afdian.com/a/wow508";
  var supDeck = document.getElementById("st-sup-deck");
  var supCards = [document.getElementById("st-sup-card"), document.getElementById("st-sup-afd-card")];
  var supImg = document.getElementById("st-sup-img");
  var supAfdImg = document.getElementById("st-sup-afd-img");
  var supSave = document.getElementById("st-sup-save");
  var supAfdLink = document.getElementById("st-sup-afd-link");
  var supAfdGo = document.getElementById("st-sup-afd-go");
  var supEmpty = document.getElementById("st-sup-empty");
  var supHint = document.getElementById("st-sup-swipe-hint");
  var supDots = document.querySelectorAll("#st-sup-swipe-hint .st-sup-dot");

  var SUP_PEEK = 42;         /* 底牌露出的横向位移（px） */
  var SUP_TILT = 4;          /* 底牌倾斜角（deg） */
  var SUP_BACK_SCALE = 0.90; /* 底牌静止缩放 */
  var SUP_EASE = "cubic-bezier(0.22, 0.61, 0.36, 1)";
  var supIdx = 0;            /* 当前在前面的卡片 */
  var supSide = 1;           /* 底牌停在哪侧：+1 右 / -1 左 */
  var supTravel = 0;         /* 行进量（px，带符号）——唯一驱动量 */
  var supAnimId = 0;         /* 动画代际：取消/打断后让旧回调失效 */
  var supAnims = [];         /* 正在跑的 WAAPI 动画 */
  var supAnimating = false;  /* 松手后动画进行中 */
  var supPending = null;     /* 进行中的落点：{commit, dir}，用于打断时立即落定 */
  var supDrag = null;        /* 正在拖动的手势 */
  var supW = 0;              /* 牌堆宽度（px） */
  var supDead = [false, false];
  var supDragEndAt = 0;
  var supActions = document.getElementById("st-sup-actions");

  /* 卡片只用 transform 改写（合成层内完成），不要动布局属性：
     left/top/width 每帧变会触发布局重排，WebView 上就会一卡一卡。 */
  function supTf(x, rot, sc) {
    return "translate3d(" + (Math.round(x * 100) / 100) + "px,0,0) rotate("
      + (Math.round(rot * 1000) / 1000) + "deg) scale(" + (Math.round(sc * 10000) / 10000) + ")";
  }
  function supBackTf(side, k) {
    return supTf(side * SUP_PEEK * (1 - k), side * SUP_TILT * (1 - k),
      SUP_BACK_SCALE + (1 - SUP_BACK_SCALE) * k);
  }
  /* 操作按钮跟着当前卡片走：微信卡显示保存，爱发电卡显示前往支持 */
  function supSyncActions() {
    if (supSave) supSave.hidden = supIdx !== 0 || supDead[0];
    if (supAfdGo) supAfdGo.hidden = supIdx !== 1 || supDead[1];
    if (supActions) supActions.hidden = supDead[0] && supDead[1];
  }
  function supRest() {
    supTravel = 0;
    if (!supDeck || !supCards[0] || !supCards[1]) return;
    supW = supDeck.clientWidth || supW || 1;
    var front = supCards[supIdx], back = supCards[1 - supIdx];
    front.style.transform = supTf(0, 0, 1);
    front.style.zIndex = "2";
    front.style.pointerEvents = "";
    front.setAttribute("aria-hidden", "false");
    back.style.transform = supBackTf(supSide, 0);
    back.style.zIndex = "1";
    back.style.pointerEvents = "none";
    back.setAttribute("aria-hidden", "true");
    for (var i = 0; i < supDots.length; i++) supDots[i].classList.toggle("is-on", i === supIdx);
    supSyncActions();
  }

  function supCancelAnims() {
    for (var i = 0; i < supAnims.length; i++) {
      try { supAnims[i].cancel(); } catch (e) {}
    }
    supAnims = [];
  }
  function supStopAnim() {
    supAnimId++;
    supCancelAnims();
    supAnimating = false;
    supPending = null;
  }
  function supAnimate(el, frames, opts) {
    if (!el || typeof el.animate !== "function") return null;
    var a = el.animate(frames, opts);
    supAnims.push(a);
    return a;
  }
  /* 动画还在跑时用户又按住了卡片：直接落到当前动画的终点再开始跟手 */
  function supSettleNow() {
    if (!supAnimating) return;
    var p = supPending;
    supStopAnim();
    if (p && p.commit) {
      supIdx = 1 - supIdx;
      supSide = -p.dir;
    }
    supRest();
  }

  /* 拖动中：手到哪卡到哪，t 被夹在牌宽以内（不超过滑出屏幕那一点）。
     松手后的绕回由 WAAPI 在合成线程完成，不再每帧跑 JS。 */
  function supApply(travel) {
    if (!supCards[0] || !supCards[1]) return;
    if (travel === 0) { supRest(); return; }
    var front = supCards[supIdx], back = supCards[1 - supIdx];
    var W = supW || supDeck.clientWidth || 1;
    var t = Math.min(Math.abs(travel), W);
    var dir = travel < 0 ? -1 : 1;
    var k = Math.min(1, t / Math.max(1, 2 * W - SUP_PEEK));
    front.style.transform = supTf(dir * t, dir * SUP_TILT * (t / W), 1);
    back.style.transform = supBackTf(supSide, k);
  }

  /* 没到阈值：松手回弹到静止态 */
  function supCancel() {
    var front = supCards[supIdx], back = supCards[1 - supIdx];
    if (!front || !back) return;
    var W = supW || supDeck.clientWidth || 1;
    var t0 = Math.min(Math.abs(supTravel), W);
    var dir = supTravel < 0 ? -1 : 1;
    var k0 = Math.min(1, t0 / Math.max(1, 2 * W - SUP_PEEK));
    var fromFront = supTf(dir * t0, dir * SUP_TILT * (t0 / W), 1);
    var fromBack = supBackTf(supSide, k0);
    var ms = Math.max(160, Math.min(260, 160 + t0 / W * 100));
    supTravel = 0;
    supStopAnim();
    if (typeof front.animate !== "function") { supRest(); return; }
    supAnimating = true;
    supPending = { commit: false, dir: 0 };
    var token = supAnimId;
    var a1 = supAnimate(front, [{ transform: fromFront }, { transform: supTf(0, 0, 1) }],
      { duration: ms, easing: SUP_EASE, fill: "both" });
    var a2 = supAnimate(back, [{ transform: fromBack }, { transform: supBackTf(supSide, 0) }],
      { duration: ms, easing: SUP_EASE, fill: "both" });
    Promise.all([a1.finished, a2.finished]).then(function () {
      if (token !== supAnimId) return;
      supCancelAnims();
      supAnimating = false;
      supPending = null;
      supRest();
    }).catch(function () {});
  }

  /* 到达阈值：顶牌滑出屏幕 → 从另一侧绕回落位，底牌同时前移到中间。
     两段 transform 动画交给合成线程，主线程只负责最后翻牌。 */
  function supCommit(dir) {
    var front = supCards[supIdx], back = supCards[1 - supIdx];
    if (!front || !back) return;
    var W = supW || supDeck.clientWidth || 1;
    var total = 2 * W - SUP_PEEK;
    var t0 = Math.min(Math.abs(supTravel), W);
    var k0 = Math.min(1, t0 / Math.max(1, total));
    var fromFront = supTf(dir * t0, dir * SUP_TILT * (t0 / W), 1);
    var fromBack = supBackTf(supSide, k0);
    var exitFront = supTf(dir * W, dir * SUP_TILT, 1);
    var wrapFront = supTf(-dir * W, dir * SUP_TILT, 1);
    var endFront = supTf(-dir * SUP_PEEK, -dir * SUP_TILT, SUP_BACK_SCALE);
    var endBack = supTf(0, 0, 1);
    supTravel = 0;
    supStopAnim();
    if (typeof front.animate !== "function") {
      supIdx = 1 - supIdx;
      supSide = -dir;
      supRest();
      return;
    }
    supAnimating = true;
    supPending = { commit: true, dir: dir };
    var token = supAnimId;
    var rest = Math.max(1, total - t0);
    var outFrac = Math.max(0.08, Math.min(0.92, (W - t0) / rest));
    var totalMs = Math.max(240, Math.min(520, 260 + rest / W * 120));
    var outMs = Math.max(60, totalMs * outFrac);
    var inMs = Math.max(120, totalMs - outMs);
    supAnimate(back, [{ transform: fromBack }, { transform: endBack }],
      { duration: totalMs, easing: SUP_EASE, fill: "both" });
    var outAnim = supAnimate(front, [{ transform: fromFront }, { transform: exitFront }],
      { duration: outMs, easing: SUP_EASE, fill: "both" });
    outAnim.finished.then(function () {
      if (token !== supAnimId) return;
      try { outAnim.cancel(); } catch (e) {}
      /* 牌已完全出画：这一刻换层序并从对侧屏幕外接着绕回，不会看到瞬移 */
      front.style.zIndex = "1";
      back.style.zIndex = "2";
      front.style.transform = wrapFront;
      var inAnim = supAnimate(front, [{ transform: wrapFront }, { transform: endFront }],
        { duration: inMs, easing: SUP_EASE, fill: "both" });
      return inAnim.finished;
    }).then(function () {
      if (token !== supAnimId) return;
      supCancelAnims();
      supIdx = 1 - supIdx;
      supSide = -dir;
      supAnimating = false;
      supPending = null;
      supRest();
    }).catch(function () {});
  }

  /* 两张卡的图片都按固定尺寸排版；缺图时只藏起缺的那张，两张都缺才显示空状态 */
  function supSyncAvail() {
    var alive = 0;
    for (var i = 0; i < 2; i++) {
      if (!supCards[i]) continue;
      supCards[i].hidden = supDead[i];
      if (!supDead[i]) alive++;
    }
    if (supEmpty) supEmpty.hidden = alive > 0;
    if (supHint) supHint.hidden = alive < 2;
    if (!alive) {
      if (supActions) supActions.hidden = true;
      return;
    }
    if (supDead[supIdx]) supIdx = supDead[0] ? 1 : 0;
    supLayout();
  }

  /* 量出最高的一张卡片，让两张卡等高、牌堆高度固定，换牌时页面不跳 */
  function supLayout() {
    if (!supDeck || !supCards[0] || !supCards[1]) return;
    if (supDeck.clientWidth <= 0) return;
    supW = supDeck.clientWidth;
    for (var i = 0; i < 2; i++) supCards[i].style.minHeight = "";
    var h = 0;
    for (var j = 0; j < 2; j++) {
      if (!supDead[j]) h = Math.max(h, supCards[j].offsetHeight);
    }
    if (!h) return;
    for (var k = 0; k < 2; k++) if (!supDead[k]) supCards[k].style.minHeight = h + "px";
    supDeck.style.height = (h + 16) + "px";
    if (!supDrag && !supAnimating) supRest();
  }

  function supOnShow() {
    if (!supDeck) return;
    if (supImg && supImg.complete && !supImg.naturalWidth) supDead[0] = true;
    if (supAfdImg && supAfdImg.complete && !supAfdImg.naturalWidth) supDead[1] = true;
    supSyncAvail();
    try {
      if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
        document.fonts.ready.then(function () {
          if (pageSupport && !pageSupport.hidden) supLayout();
        });
      }
    } catch (e) {}
  }

  if (supImg) supImg.addEventListener("error", function () {
    supDead[0] = true;
    supSyncAvail();
  });
  if (supAfdImg) supAfdImg.addEventListener("error", function () {
    supDead[1] = true;
    supSyncAvail();
  });

  if (supSave) {
    supSave.addEventListener("click", function () {
      var r = native("saveSupportQr");
      if (r === null) {
        var a = document.createElement("a");
        a.href = "../../support/wechat.png";
        a.download = "wow-wechat-qr.png";
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast(tr("toast_qr_saved"));
        return;
      }
      toast(r || tr("toast_save_fail"));
    });
  }

  function supOpenAfdian() {
    var r = native("openUrl", AFDIAN_URL);
    if (r === null) {
      try { window.open(AFDIAN_URL, "_blank"); } catch (e) {}
      return;
    }
    if (String(r) !== "ok") toast(String(r || tr("toast_open_fail")));
  }
  if (supAfdLink) supAfdLink.addEventListener("click", supOpenAfdian);
  if (supAfdGo) supAfdGo.addEventListener("click", supOpenAfdian);

  if (supDeck) {
    supDeck.addEventListener("pointerdown", function (e) {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      /* 缺一张卡时只剩活卡可操作：不许滑动，否则翻牌会把隐藏的死卡翻到前面，
         活卡退成底牌且按钮跟着消失 */
      if (supDead[0] || supDead[1]) return;
      /* 正在回弹/绕回时按住：先落到动画终点，手指不许落空 */
      if (supAnimating) supSettleNow();
      supW = supDeck.clientWidth || supW || 1;
      supDrag = {
        id: e.pointerId, x0: e.clientX, y0: e.clientY,
        dx: 0, vx: 0, samples: [], moved: false
      };
    });
    window.addEventListener("pointermove", function (e) {
      var d = supDrag;
      if (!d || e.pointerId !== d.id) return;
      var dx = e.clientX - d.x0;
      var dy = e.clientY - d.y0;
      if (!d.moved) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        /* 纵向滑动是在滚页面，不抢手势 */
        if (Math.abs(dy) > Math.abs(dx)) { supDrag = null; return; }
        d.moved = true;
        d.samples = [{ x: e.clientX, t: Date.now() }];
      }
      /* 用最近 90ms 的采样算手速，比逐次指数平滑更准，松手甩动方向不飘 */
      var now = Date.now();
      d.samples.push({ x: e.clientX, t: now });
      while (d.samples.length > 8 || (d.samples.length > 1 && now - d.samples[0].t > 90)) d.samples.shift();
      if (d.samples.length > 1) {
        var s0 = d.samples[0], dt = now - s0.t;
        if (dt > 4) d.vx = (e.clientX - s0.x) / dt;
      }
      d.dx = dx;
      var W = supW || 1;
      supTravel = Math.max(-W, Math.min(W, dx));
      supApply(supTravel);
    });
    function supEndDrag(e) {
      var d = supDrag;
      if (!d || e.pointerId !== d.id) return;
      supDrag = null;
      if (!d.moved) return;
      supDragEndAt = Date.now();
      var W = supW || 1;
      var thr = Math.min(88, W * 0.18);
      var dx = d.dx, vx = d.vx;
      var dir = 0;
      if (Math.abs(dx) >= thr) dir = dx < 0 ? -1 : 1;
      else if (Math.abs(vx) >= 0.5) dir = vx < 0 ? -1 : 1;
      if (dir) supCommit(dir); else supCancel();
    }
    window.addEventListener("pointerup", supEndDrag);
    window.addEventListener("pointercancel", function (e) {
      var d = supDrag;
      if (!d || e.pointerId !== d.id) return;
      supDrag = null;
      if (d.moved) { supDragEndAt = Date.now(); supCancel(); }
    });
    /* 从按钮上起手拖动后松手会补一个 click，拖完这一下别误触按钮 */
    supDeck.addEventListener("click", function (e) {
      if (Date.now() - supDragEndAt < 300) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
    window.addEventListener("resize", function () {
      if (!supDeck || !pageSupport || pageSupport.hidden) return;
      if (supDrag || supAnimating) return;
      supLayout();
    });
  }

  /* 外观模式三段按钮：跟随系统 / 浅色 / 深色 */
  var segBox = document.getElementById("st-theme");
  if (segBox) {
    segBox.addEventListener("click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest(".st-seg-b") : null;
      if (!b) return;
      var mode = b.getAttribute("data-mode");
      if (mode === "follow") {
        state.follow = true;
      } else {
        state.dark = mode === "dark";
        state.follow = false;
      }
      save();
      apply();
    });
  }

  /* 语言：偏好存本机，跟随系统时问原生拿系统语言。
     i18n 运行时在页面头部，window.__wowI18n 一定已就绪。 */
  var LANG_LABELS = ${inlineJson(LANG_LABELS)};
  function i18n() { return window.__wowI18n; }
  function renderLang() {
    if (!i18n()) return;
    var p = i18n().pref();
    var rows = document.querySelectorAll("#st-lang .st-lang-row");
    for (var i = 0; i < rows.length; i++) {
      var on = rows[i].getAttribute("data-lang") === p;
      rows[i].classList.toggle("is-on", on);
      rows[i].setAttribute("aria-checked", on ? "true" : "false");
    }
    var val = document.getElementById("st-lang-val");
    if (val) val.textContent = LANG_LABELS[p] || p;
    /* 简体中文是原文，不需要提示；其余语言底部说明文案由 AI 翻译 */
    var note = document.getElementById("st-lang-note");
    var noteT = document.getElementById("st-lang-note-t");
    if (note) note.hidden = i18n().current() === "zh-CN";
    if (noteT) noteT.textContent = i18n().t("ai_translated_note");
  }
  var langBox = document.getElementById("st-lang");
  if (langBox) {
    langBox.addEventListener("click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest(".st-lang-row") : null;
      if (!b) return;
      var p = b.getAttribute("data-lang");
      if (!p || !i18n()) return;
      /* 先落偏好（apply 内部会 setPref 并重载），再按新偏好重绘勾选，
         这样在重载前的这一帧里选中态也是对的。 */
      i18n().apply(p);
      renderLang();
    });
  }
  renderLang();

  /* 缓存 */
  var cacheVal = document.getElementById("st-cache-val");
  var clearing = false;

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return "0 KB";
    var kb = n / 1024;
    if (kb < 1024) return kb.toFixed(0) + " KB";
    return (kb / 1024).toFixed(1) + " MB";
  }
  function refreshCache() {
    if (!cacheVal) return;
    var n = native("cacheSize");
    if (n !== null && n !== undefined) {
      cacheVal.textContent = fmtBytes(n);
      return;
    }
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (r) {
        cacheVal.textContent = fmtBytes(r && r.usage);
      }).catch(function () { cacheVal.textContent = "—"; });
    } else {
      cacheVal.textContent = "—";
    }
  }

  var toastEl = document.getElementById("st-toast");
  var toastTimer = 0;
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("is-on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove("is-on"); }, 1800);
  }

  document.getElementById("st-clear").addEventListener("click", function () {
    if (clearing) return;
    clearing = true;
    if (cacheVal) cacheVal.textContent = tr("toast_cleaning");
    var done = function (freed) {
      clearing = false;
      refreshCache();
      toast(freed > 0 ? tr("toast_cleaned", { n: fmtBytes(freed) }) : tr("toast_no_cache"));
    };
    var freed = native("clearCache");
    if (freed !== null && freed !== undefined) {
      /* 立即刷新占用数字，避免延时期间 WebView 重建缓存让读数回升 */
      done(Number(freed) || 0);
      return;
    }
    /* 网页和桌面：只清 CacheStorage，设置和历史都留着 */
    if (window.caches && caches.keys) {
      caches.keys().then(function (ks) {
        return Promise.all(ks.map(function (k) { return caches.delete(k); }));
      }).catch(function () {}).then(function () { done(0); });
    } else {
      done(0);
    }
  });

  /* 通知栏提醒
     一个开关同时管两条通知：处理中的进度条、出图完成的提醒，文案写明两者。
     开关状态存在本机；真正能不能发通知由原生判断（Android 13 起要权限）。
     关掉时按钮下面直接写明「画质提升通知将不可见」，不留悬念。 */
  var NKEY = "wow.upscale.notify";
  var notifOn = false;
  try { notifOn = localStorage.getItem(NKEY) === "1"; } catch (e) {}
  var nativeNotif = native("getNotify");
  if (typeof nativeNotif === "boolean") notifOn = nativeNotif;
  var notifRow = document.getElementById("st-notif");
  var notifSw = document.getElementById("st-sw-notif");
  var notifS = document.getElementById("st-notif-s");

  /* 系统授权框回来、或权限被系统收回时，原生会通知这里重读一次 */
  window.__wowNotifChanged = function () {
    var n = native("getNotify");
    if (typeof n === "boolean") {
      notifOn = n;
      try { localStorage.setItem(NKEY, notifOn ? "1" : "0"); } catch (e) {}
      backupSettings();
      renderNotif();
    }
    if (window.__wowObPerms) window.__wowObPerms();
  };

  function renderNotif() {
    setSw(notifSw, notifOn);
    if (notifS) {
      notifS.textContent = notifOn
        ? tr("notif_on")
        : tr("notif_off");
    }
  }
  function askNotif(on) {
    /* 原生回 on / off / denied / unsupported，没有原生接口说明是桌面版 */
    var r = native("setNotify", on);
    if (r === null) return "unsupported";
    return String(r);
  }
  if (notifRow) {
    notifRow.addEventListener("click", function () {
      var want = !notifOn;
      var r = askNotif(want);
      if (r === "unsupported") { toast(tr("toast_notif_desktop")); return; }
      if (r === "denied") {
        /* 系统授权弹窗刚弹出，此时还不能判定用户拒绝：保持开关关闭，
           由原生 onRequestPermissionsResult 按真实结果回调 __wowNotifChanged
           刷新开关，并用 toast_notif_denied 提示；与引导页权限页走同一条路径，
           避免「还没点允许就先弹没有权限」的自相矛盾提示。 */
        notifOn = false;
        try { localStorage.setItem(NKEY, "0"); } catch (e) {}
        backupSettings();
        renderNotif();
        return;
      }
      notifOn = want;
      try { localStorage.setItem(NKEY, want ? "1" : "0"); } catch (e) {}
      backupSettings();
      renderNotif();
      if (want) toast(tr("toast_notif_on"));
    });
  }
  renderNotif();

  /* 系统把本应用的通知级别设成「默认」时，渠道里写的高优先级会被压下来，
     横幅和声音都没了。系统设置改不了，只能把入口摆出来让用户自己调。 */
  var notifSetRow = document.getElementById("st-notif-set");
  if (notifSetRow) {
    notifSetRow.addEventListener("click", function () {
      if (native("openNotifySettings") === null) toast(tr("toast_notif_desktop"));
    });
  }

  /* 锁屏后保持画质提升
     开关交给原生：开启时持 CPU 锁与 WiFi 锁，屏幕熄灭后页面里的推理和网络
     都不被系统掐，同时申请一次「忽略电池优化」白名单。桌面版没有这两把锁，
     点了只说明一句。 */
  var KKEY = "wow.upscale.keepawake";
  var keepOn = false;
  try { keepOn = localStorage.getItem(KKEY) === "1"; } catch (e) {}
  var nativeKeep = native("getKeepAwake");
  if (typeof nativeKeep === "boolean") keepOn = nativeKeep;
  var keepRow = document.getElementById("st-keep");
  var keepSw = document.getElementById("st-sw-keep");
  var keepS = document.getElementById("st-keep-s");
  /* 点了「授权」但系统页结果还没回来：此时开关原本是关的，
     回调如果仍是关，说明用户点了「不允许」，要照样给出拒绝提示。 */
  var keepAsk = false;
  window.__wowKeepAsk = function () { keepAsk = true; };

  function renderKeep() {
    setSw(keepSw, keepOn);
    if (keepS) keepS.textContent = tr("keep_s");
  }
  /* 系统页里点了「不允许」直接返回：原生撤掉开关和锁后回调这里，
     页面跟着拨回关闭，并说明一句为什么没开成。 */
  window.__wowKeepChanged = function (on) {
    var was = keepOn;
    keepOn = !!on;
    var denied = !keepOn && (was || keepAsk);
    keepAsk = false;
    try { localStorage.setItem(KKEY, keepOn ? "1" : "0"); } catch (e) {}
    backupSettings();
    renderKeep();
    if (keepOn && !was) toast(tr("toast_keep_on"));
    if (denied) toast(tr("toast_keep_denied"));
    if (window.__wowObPerms) window.__wowObPerms();
  };
  if (keepRow) {
    keepRow.addEventListener("click", function () {
      var want = !keepOn;
      var r = native("setKeepAwake", want);
      if (r === null) { toast(tr("toast_keep_desktop")); return; }
      if (r === "pending") { keepAsk = true; return; }
      keepAsk = false;
      keepOn = want;
      try { localStorage.setItem(KKEY, want ? "1" : "0"); } catch (e) {}
      backupSettings();
      renderKeep();
      if (want) toast(tr("toast_keep_on"));
    });
  }
  renderKeep();

  /* 保存目录
     点一下走系统目录选择器；改过之后卡片里多出「恢复默认保存目录」。
     小字显示的就是文件管理里那一层，默认在「Download/Wow画质提升」。 */
  var dirRow = document.getElementById("st-dir");
  var dirS = document.getElementById("st-dir-s");
  var dirReset = document.getElementById("st-dir-reset");

  window.__wowDirChanged = function () { refreshDir(); };

  function refreshDir() {
    var raw = native("getSaveDir");
    var d = null;
    try { d = raw ? JSON.parse(raw) : null; } catch (e) { d = null; }
    var custom = !!(d && d.custom);
    var lost = !!(d && d.needRegrant);
    /* 保存目录名是文件系统真实路径（Download/Wow画质提升），不走多语言翻译；
       自定义目录是用户自己选的名字，保留原生 label。 */
    if (dirS) dirS.textContent = custom ? (d.label || "") : "Download/Wow画质提升";
    if (dirReset) dirReset.hidden = !(custom || lost);
    if (lost) toast(tr("toast_saf_lost"));
  }
  if (dirRow) {
    dirRow.addEventListener("click", function () {
      var r = native("pickSaveDir");
      if (r === null) { toast(tr("toast_dir_desktop")); return; }
      if (String(r) !== "opened") toast(String(r || tr("toast_dir_fail")));
    });
  }
  if (dirReset) {
    dirReset.addEventListener("click", function () {
      native("resetSaveDir");
      refreshDir();
      toast(tr("toast_dir_restored"));
    });
  }
  refreshDir();

  /* 诊断日志
     报告、条目、异常计数都从原生取：日志文件在应用私有目录，页面读不到；
     环境摘要（机型、ColorOS 版本、WebView、内存）也只有原生拿得到。
     页面只负责把文本铺出来，以及把「复制 / 分享 / 保存」转给原生。 */
  var diagCountEl = document.getElementById("st-diag-count");
  function perfExtra() {
    /* 诊断摘要来自 tools.js 的 __wowPerfDiag；老版 tools.js 用的是 __wowPerf 函数，
       兼容它，但别把设置对象 __wowPerf 当函数调。 */
    try {
      var f = window.__wowPerfDiag
        || (typeof window.__wowPerf === "function" ? window.__wowPerf : null);
      return f ? JSON.stringify(f()) : "";
    } catch (e) { return ""; }
  }
  function canDiag() {
    return !!(window.WowNative && typeof window.WowNative.diagReport === "function");
  }
  function refreshDiagCount() {
    if (!diagCountEl) return;
    if (!canDiag()) { diagCountEl.textContent = ""; return; }
    var n = 0;
    try { n = Number(window.WowNative.diagCount()) || 0; } catch (e) {}
    diagCountEl.textContent = n > 0 ? (n + " " + tr("diag_badge")) : tr("diag_view");
  }
  var diagLogOpen = false;
  function renderDiag() {
    var env = document.getElementById("st-diag-env");
    var list = document.getElementById("st-diag-list");
    var empty = document.getElementById("st-diag-empty");
    var opt = document.getElementById("st-diag-opt");
    var envToggle = document.getElementById("st-diag-env-toggle");
    var logToggle = document.getElementById("st-diag-log-toggle");
    var logN = document.getElementById("st-diag-log-n");
    if (!canDiag()) {
      if (opt) opt.hidden = true;
      if (envToggle) envToggle.hidden = true;
      if (logToggle) logToggle.hidden = true;
      if (env) { env.hidden = false; env.textContent = tr("diag_no_local_log"); }
      if (list) { list.hidden = true; list.innerHTML = ""; }
      if (empty) empty.hidden = false;
      return;
    }
    if (opt) opt.hidden = false;
    if (envToggle) envToggle.hidden = false;
    var report = "";
    try { report = window.WowNative.diagReport(perfExtra()) || ""; } catch (e) {}
    if (env) env.textContent = report;
    var items = [];
    try { items = JSON.parse(window.WowNative.diagEntries(150) || "[]"); } catch (e) {}
    if (list) {
      list.innerHTML = "";
      for (var i = 0; i < items.length; i++) {
        var it = items[i] || {};
        var row = document.createElement("div");
        row.className = "st-diag-item";
        var hd = document.createElement("button");
        hd.type = "button";
        hd.className = "st-diag-hd";
        hd.setAttribute("aria-expanded", "false");
        var meta = document.createElement("div");
        meta.className = "st-diag-meta";
        var lv = document.createElement("span");
        lv.className = "st-diag-lv is-" + String(it.lv || "").toLowerCase();
        lv.textContent = it.lv || "INFO";
        var tm = document.createElement("span");
        tm.textContent = (it.d || "") + " " + (it.t || "");
        var tg = document.createElement("span");
        tg.textContent = it.tag || "";
        meta.appendChild(lv);
        meta.appendChild(tm);
        meta.appendChild(tg);
        var arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        arrow.setAttribute("class", "st-chev st-diag-arrow");
        arrow.setAttribute("viewBox", "0 0 24 24");
        arrow.setAttribute("width", "16");
        arrow.setAttribute("height", "16");
        arrow.setAttribute("fill", "none");
        arrow.setAttribute("stroke", "currentColor");
        arrow.setAttribute("stroke-width", "2");
        arrow.setAttribute("stroke-linecap", "round");
        arrow.setAttribute("stroke-linejoin", "round");
        arrow.setAttribute("aria-hidden", "true");
        arrow.setAttribute("focusable", "false");
        var ap = document.createElementNS("http://www.w3.org/2000/svg", "path");
        ap.setAttribute("d", "M9 5l7 7-7 7");
        arrow.appendChild(ap);
        hd.appendChild(meta);
        hd.appendChild(arrow);
        hd.addEventListener("click", function () {
          var r = this.parentNode;
          var open = r.classList.toggle("is-open");
          this.setAttribute("aria-expanded", open ? "true" : "false");
        });
        var msg = document.createElement("div");
        msg.className = "st-diag-msg";
        msg.textContent = it.msg || "";
        row.appendChild(hd);
        row.appendChild(msg);
        list.appendChild(row);
      }
      list.hidden = items.length === 0 || !diagLogOpen;
    }
    var hasItems = items.length > 0;
    if (logToggle) logToggle.hidden = !hasItems;
    if (logN) logN.textContent = hasItems ? tr("diag_log_count", { n: items.length }) : "";
    if (empty) empty.hidden = hasItems;
    refreshDiagCount();
  }
  /* 环境信息折叠：默认收起，点标题展开 */
  var envToggle = document.getElementById("st-diag-env-toggle");
  if (envToggle) envToggle.addEventListener("click", function () {
    var env = document.getElementById("st-diag-env");
    var open = envToggle.getAttribute("aria-expanded") === "true";
    envToggle.setAttribute("aria-expanded", open ? "false" : "true");
    if (env) env.hidden = open;
  });

  /* 日志记录折叠：默认收起，点标题展开 */
  var logToggle = document.getElementById("st-diag-log-toggle");
  if (logToggle) logToggle.addEventListener("click", function () {
    var list = document.getElementById("st-diag-list");
    diagLogOpen = logToggle.getAttribute("aria-expanded") !== "true";
    logToggle.setAttribute("aria-expanded", diagLogOpen ? "true" : "false");
    if (list) list.hidden = !diagLogOpen || list.children.length === 0;
  });

  /* 有异常自动上报：默认开，在设置页可关闭。状态存原生 SharedPreferences，
     没有原生通道（桌面版）时退到 localStorage。 */
  var REPORT_KEY = "wow.upscale.autoReportDiag";
  var swReport = document.getElementById("st-sw-autoreport");
  function reportOn() {
    if (window.WowNative && typeof window.WowNative.getAutoReportDiag === "function") {
      try { return !!window.WowNative.getAutoReportDiag(); } catch (e) {}
    }
    try {
      var v = window.localStorage.getItem(REPORT_KEY);
      return v === null ? true : v === "1";
    } catch (e) { return false; }
  }
  function setReport(on) {
    try { window.localStorage.setItem(REPORT_KEY, on ? "1" : "0"); } catch (e) {}
    backupSettings();
    if (window.WowNative && typeof window.WowNative.setAutoReportDiag === "function") {
      try { window.WowNative.setAutoReportDiag(on); } catch (e) {}
    }
    setSw(swReport, on);
  }
  if (swReport) {
    setSw(swReport, reportOn());
    swReport.addEventListener("click", function () { setReport(!reportOn()); });
  }
  var diagCopy = document.getElementById("st-diag-copy");
  if (diagCopy) diagCopy.addEventListener("click", function () {
    if (!canDiag()) { toast(tr("toast_copy_unsupported")); return; }
    window.WowNative.diagCopy(perfExtra());
  });
  var diagShare = document.getElementById("st-diag-share");
  if (diagShare) diagShare.addEventListener("click", function () {
    if (!canDiag()) { toast(tr("toast_share_unsupported")); return; }
    window.WowNative.diagShare(perfExtra());
  });
  var diagSave = document.getElementById("st-diag-save");
  if (diagSave) diagSave.addEventListener("click", function () {
    if (!canDiag()) { toast(tr("toast_export_unsupported")); return; }
    window.WowNative.diagExport(perfExtra());
  });
  var diagClear = document.getElementById("st-diag-clear");
  if (diagClear) diagClear.addEventListener("click", function () {
    if (!canDiag()) return;
    confirmAsk(tr("diag_clear_title"), tr("diag_clear_msg"), tr("clear_now"), tr("clear_cancel"))
      .then(function (ok) {
        if (!ok) return;
        try { window.WowNative.diagClear(); } catch (e) {}
        renderDiag();
        refreshDiagCount();
        toast(tr("toast_diag_cleared"));
      });
  });

  /* GitHub 仓库
     安卓走原生的 ACTION_VIEW 交给系统浏览器，桌面没有这条通道就用 window.open。 */
  var GH_URL = "https://github.com/JM508/Improvedimagequality";
  var ghRow = document.getElementById("st-github");
  if (ghRow) {
    ghRow.addEventListener("click", function () {
      var r = native("openUrl", GH_URL);
      if (r === null) { window.open(GH_URL, "_blank"); return; }
      if (String(r) !== "ok") toast(String(r || tr("toast_open_fail")));
    });
  }

  /* 问题反馈
     原生把环境摘要和最近 12 条异常拼成 Issue 正文，直接开 GitHub 的
     issues/new。没有原生通道（桌面版）就开空白新建页。 */
  var fbRow = document.getElementById("st-feedback");
  if (fbRow) fbRow.addEventListener("click", function () {
    var url = "";
    if (window.WowNative && typeof window.WowNative.feedbackUrl === "function") {
      try { url = window.WowNative.feedbackUrl(perfExtra()) || ""; } catch (e) {}
    }
    if (!url) url = GH_URL + "/issues/new";
    var r = native("openUrl", url);
    if (r === null) { window.open(url, "_blank"); return; }
    if (String(r) !== "ok") toast(String(r || tr("toast_open_fail")));
  });

  /* 性能与内存保护
     配置存 localStorage，同时挂到 window.__wowPerf 供 tools.js 读取：
     - backend=wasm 时 tools.js 放弃原生通道，强制走 WASM 回退
     - tile / concurrency 传给原生 -t 与 wasm worker
     - memGuard + memLimit 让 tools.js 在选图时拦超大图
     这样把以前「固定参数、容易 OOM」变成用户可调的避障手段。 */
  var PERF_KEY = "wow.upscale.perf";
  var perf = { gpu: true, backend: "vulkan", tiling: true, tile: 64, concurrency: 1,
               memGuard: true, memLimit: 3000 };
  try {
    var pr = localStorage.getItem(PERF_KEY);
    if (pr) {
      var po = JSON.parse(pr);
      if (po) {
        if (typeof po.gpu === "boolean") perf.gpu = po.gpu;
        if (typeof po.tiling === "boolean") perf.tiling = po.tiling;
        if ([32,48,64,96,128].indexOf(po.tile) >= 0) perf.tile = po.tile;
        if (po.concurrency >= 1 && po.concurrency <= 4) perf.concurrency = po.concurrency;
        if (typeof po.memGuard === "boolean") perf.memGuard = po.memGuard;
        if ([2000,3000,4000,6000].indexOf(po.memLimit) >= 0) perf.memLimit = po.memLimit;
      }
    }
  } catch (e) {}
  /* 后端不再单独选：GPU 开着就走 Vulkan，关掉就回退 WASM。
     旧版本存的 backend 字段直接忽略，免得开关显示开着、实际却在跑 WASM。 */
  perf.backend = perf.gpu ? "vulkan" : "wasm";
  window.__wowPerf = perf;

  function savePerf() {
    if (!perf.gpu) perf.backend = "wasm";
    window.__wowPerf = perf;
    try { localStorage.setItem(PERF_KEY, JSON.stringify(perf)); } catch (e) {}
    backupSettings();
    renderPerf();
  }
  function renderPerf() {
    setSw(document.getElementById("st-sw-gpu"), perf.gpu);
    setSw(document.getElementById("st-sw-tiling"), perf.tiling);
    setSw(document.getElementById("st-sw-mem"), perf.memGuard);
    var ts = document.getElementById("st-tile-sel");
    if (ts) ts.value = String(perf.tile);
    var cs = document.getElementById("st-conc-sel");
    if (cs) cs.value = String(perf.concurrency);
    var ms = document.getElementById("st-mem-sel");
    if (ms) ms.value = String(perf.memLimit);
    var val = document.getElementById("st-perf-val");
    if (val) val.textContent = perf.backend === "wasm" ? tr("backend_wasm")
      : ("Vulkan · tile " + perf.tile);
  }
  var swGpu = document.getElementById("st-sw-gpu");
  if (swGpu) swGpu.addEventListener("click", function () {
    perf.gpu = !perf.gpu;
    if (perf.gpu) perf.backend = "vulkan"; else perf.backend = "wasm";
    savePerf();
  });
  var swTiling = document.getElementById("st-sw-tiling");
  if (swTiling) swTiling.addEventListener("click", function () {
    perf.tiling = !perf.tiling; savePerf();
  });
  var swMem = document.getElementById("st-sw-mem");
  if (swMem) swMem.addEventListener("click", function () {
    perf.memGuard = !perf.memGuard; savePerf();
  });
  var tileSel = document.getElementById("st-tile-sel");
  if (tileSel) tileSel.addEventListener("change", function () {
    perf.tile = parseInt(tileSel.value, 10) || 64; savePerf();
  });
  var concSel = document.getElementById("st-conc-sel");
  if (concSel) concSel.addEventListener("change", function () {
    perf.concurrency = parseInt(concSel.value, 10) || 1; savePerf();
  });
  var memSel = document.getElementById("st-mem-sel");
  if (memSel) memSel.addEventListener("change", function () {
    perf.memLimit = parseInt(memSel.value, 10) || 3000; savePerf();
  });
  renderPerf();

  /* 设置行整行可点：点标题或说明也能切换右侧开关、展开下拉，
     不必精准戳那个小圆钮（点「清除旧版安装包」文字没反应就是这个问题）。 */
  var ROW_CTRL = [
    ["st-auto", "st-sw-autoupd"], ["st-clear-apk", "st-sw-autoclean"],
    ["st-gpu", "st-sw-gpu"], ["st-tiling", "st-sw-tiling"],
    ["st-mem", "st-sw-mem"], ["st-tile", "st-tile-sel"],
    ["st-conc", "st-conc-sel"], ["st-mem-limit", "st-mem-sel"]
  ];
  for (var ri = 0; ri < ROW_CTRL.length; ri++) {
    (function (rowId, ctrlId) {
      var rowEl = document.getElementById(rowId);
      if (!rowEl) return;
      rowEl.addEventListener("click", function (e) {
        if (e.target.closest && e.target.closest("button, select, input, a")) return;
        var ctrl = document.getElementById(ctrlId);
        if (!ctrl) return;
        if (ctrl.tagName === "SELECT") {
          try { ctrl.focus(); ctrl.click(); } catch (e2) {}
        } else {
          ctrl.click();
        }
      });
    })(ROW_CTRL[ri][0], ROW_CTRL[ri][1]);
  }

  /* 检查更新
     安卓版拉站点的 /dl/upscale.json 比 versionCode。查到新版就弹更新弹窗，
     弹窗是纯视图：下载/校验/安装由原生线程跑，这里只把 phase 翻译成界面，
     关掉弹窗不取消下载，再打开看到的就是当下真实状态（学 Pixiv-Shaft 的
     UpdateBottomSheet）。桌面版没有原生通道，只能提示去下完整包。 */
  var upRow = document.getElementById("st-update");
  var upVal = document.getElementById("st-update-val");
  var appVer = "";
  try {
    var infoRaw = window.WowNative && WowNative.appInfo ? WowNative.appInfo() : null;
    if (infoRaw) appVer = (JSON.parse(infoRaw) || {}).versionName || "";
  } catch (e) {}
  if (upVal) upVal.textContent = appVer ? "v" + appVer : "—";

  /* 启动时自动检查更新
     默认开。状态存原生 SharedPreferences，清 WebView 数据也不会被重置；
     桌面版没有原生通道时退到 localStorage。 */
  var AUTO_KEY = "wow.upscale.autoUpdate";
  var swAuto = document.getElementById("st-sw-autoupd");
  function autoOn() {
    if (window.WowNative && typeof window.WowNative.getAutoUpdate === "function") {
      try { return !!window.WowNative.getAutoUpdate(); } catch (e) {}
    }
    try {
      var v = window.localStorage.getItem(AUTO_KEY);
      return v === null ? true : v === "1";
    } catch (e) { return true; }
  }
  function setAuto(on) {
    try { window.localStorage.setItem(AUTO_KEY, on ? "1" : "0"); } catch (e) {}
    backupSettings();
    if (window.WowNative && typeof window.WowNative.setAutoUpdate === "function") {
      try { window.WowNative.setAutoUpdate(on); } catch (e) {}
    }
    setSw(swAuto, on);
  }
  if (swAuto) {
    setSw(swAuto, autoOn());
    swAuto.addEventListener("click", function () { setAuto(!autoOn()); });
  }

  /* 清除旧版安装包：开关，控制装完新版后是否自动清掉旧包。
     打开时顺手清一次，关掉只改设置、旧包留着。默认开。
     只删版本号不高于当前已装版本的包；正等着装的新包原生会留着。 */
  var CLEAN_KEY = "wow.upscale.autoCleanApk";
  var swClean = document.getElementById("st-sw-autoclean");
  function sizeText(n) {
    if (!n || n <= 0) return "";
    if (n >= 1048576) return (Math.round(n / 104857.6) / 10) + " MB";
    return Math.round(n / 1024) + " KB";
  }
  /* 线路标识翻成本地名，键跟原生回传的 mirror/main/github 对应 */
  function lineName(key) {
    if (key === "mirror") return tr("line_mirror");
    if (key === "main") return tr("line_main");
    if (key === "github") return tr("line_github");
    if (key === "ghproxy") return tr("line_ghproxy");
    return key || "";
  }
  function cleanOn() {
    if (window.WowNative && typeof window.WowNative.getAutoCleanApk === "function") {
      try { return !!window.WowNative.getAutoCleanApk(); } catch (e) {}
    }
    try {
      var v = window.localStorage.getItem(CLEAN_KEY);
      return v === null ? true : v === "1";
    } catch (e) { return true; }
  }
  function sweepApk() {
    if (!window.WowNative || typeof window.WowNative.clearOldApks !== "function") return;
    var r = null;
    try { r = JSON.parse(window.WowNative.clearOldApks() || "{}"); } catch (e) { r = null; }
    var n = r ? Number(r.count) || 0 : 0;
    var b = r ? Number(r.bytes) || 0 : 0;
    toast(n > 0
      ? tr("toast_apk_cleared", { n: n })
        + (b > 0 ? tr("toast_apk_freed", { m: sizeText(b) }) : "")
      : tr("toast_no_apk"));
  }
  function setClean(on) {
    try { window.localStorage.setItem(CLEAN_KEY, on ? "1" : "0"); } catch (e) {}
    backupSettings();
    if (window.WowNative && typeof window.WowNative.setAutoCleanApk === "function") {
      try { window.WowNative.setAutoCleanApk(on); } catch (e) {}
    }
    setSw(swClean, on);
    if (on) sweepApk();
  }
  if (swClean) {
    setSw(swClean, cleanOn());
    swClean.addEventListener("click", function () { setClean(!cleanOn()); });
  }

  var canUpdate = !!(window.WowNative && typeof window.WowNative.checkUpdate === "function");
  var autoChecking = false;
  /* 下载活在原生线程，弹窗随时可开可关；这份状态是唯一真源，
     phase: idle / found / downloading / verifying / done / failed */
  var up = { phase: "idle", rel: null, pct: 0, got: 0, known: true, version: "", where: "", msg: "", seq: 0,
             speedState: "", speedBest: "", speedCode: -1 };
  var SKIP_KEY = "wow.upscale.skipVer";

  var dlg = document.getElementById("st-dlg");
  var dlgPushed = false;
  var skipPop = 0;

  /* 通用确认弹窗：两个选项，返回 Promise<boolean>。
     用设置页这套卡片，跟系统对话框的观感差太多。
     这里不压历史栈：压了就得在关闭时 back 一次，连点两下按钮再按返回
     很容易和页面自己的返回抢同一格。改成返回键触发时关掉弹窗、再把
     刚被弹掉的那格补回来，页面层级不会错位。 */
  var cf = document.getElementById("st-cf");
  var cfDone = null;
  function closeCf(ok) {
    if (!cf || cf.hidden) return;
    cf.hidden = true;
    cf.classList.remove("is-bottom-confirm");
    var cb = cfDone;
    cfDone = null;
    if (cb) cb(!!ok);
  }
  function confirmAsk(title, msg, okText, noText, bottom) {
    return new Promise(function (resolve) {
      if (!cf) { resolve(false); return; }
      if (cfDone) {
        var prev = cfDone;
        cfDone = null;
        prev(false);
      }
      /* 调用处已用 tr 取好当前语言的文案，这里直接显示，不能再 tr 一次：
         再查会把非中文文案当键去字典里找，找不到就变成空串（确认弹窗全空白）。 */
      document.getElementById("st-cf-title").textContent = title || "";
      document.getElementById("st-cf-p").textContent = msg || "";
      document.getElementById("st-cf-ok").textContent = okText || "确定";
      document.getElementById("st-cf-no").textContent = noText || "取消";
      cf.classList.toggle("is-bottom-confirm", !!bottom);
      cfDone = resolve;
      cf.hidden = false;
    });
  }
  if (cf) {
    document.getElementById("st-cf-ok").addEventListener("click", function () { closeCf(true); });
    document.getElementById("st-cf-no").addEventListener("click", function () { closeCf(false); });
  }

  function skippedVersion() {
    try { return window.localStorage.getItem(SKIP_KEY) || ""; } catch (e) { return ""; }
  }
  function skipVersion(v) {
    try { window.localStorage.setItem(SKIP_KEY, v || ""); } catch (e) {}
    backupSettings();
  }

  /* 更新日志按 GitHub Release 正文的 Markdown 渲染。
     只认这几种写法：### 小标题、- 列表、空行分段、**粗体**；
     代码块整段跳过（发版时会把 SHA 放在里面），其余标记当普通文字。 */
  function appendInline(el, text) {
    var parts = String(text).split(/\\*\\*/);
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      if (i % 2 === 1) {
        var b = document.createElement("strong");
        b.textContent = parts[i];
        el.appendChild(b);
      } else {
        el.appendChild(document.createTextNode(parts[i]));
      }
    }
  }
  function renderLog(box, text) {
    box.textContent = "";
    var lines = String(text || "").split(/\\r?\\n/);
    var inCode = false;
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (t.indexOf("\x60\x60\x60") === 0) { inCode = !inCode; continue; }
      if (inCode || !t) continue;
      if (/^#{1,4}\\s+/.test(t)) {
        var h = document.createElement("div");
        h.className = "lg-h";
        appendInline(h, t.replace(/^#{1,4}\\s+/, ""));
        box.appendChild(h);
        continue;
      }
      if (/^[-*+]\\s+/.test(t)) {
        var li = document.createElement("div");
        li.className = "lg-li";
        var sp = document.createElement("span");
        appendInline(sp, t.replace(/^[-*+]\\s+/, ""));
        li.appendChild(document.createElement("i"));
        li.appendChild(sp);
        box.appendChild(li);
        continue;
      }
      var p = document.createElement("p");
      p.className = "lg-p";
      appendInline(p, t);
      box.appendChild(p);
    }
  }

  /* 把 up 状态翻译成弹窗界面。进度每秒推多次，只在 phase 变时重置按钮文案。 */
  function renderDlg() {
    if (!dlg || dlg.hidden) return;
    var title = document.getElementById("st-dlg-title");
    var para = document.getElementById("st-dlg-p");
    var notes = document.getElementById("st-dlg-n");
    var prog = document.getElementById("st-dlg-prog");
    var fill = document.getElementById("st-dlg-fill");
    var progT = document.getElementById("st-dlg-prog-t");
    var now = document.getElementById("st-dlg-now");
    var later = document.getElementById("st-dlg-later");
    var skip = document.getElementById("st-dlg-skip");
    var v = up.version || (up.rel && up.rel.versionName) || "";
    if (title) title.textContent = tr("dlg_found", { v: v });
    if (para) para.textContent = tr("dlg_current", { v: (up.rel && up.rel.currentName) || appVer });
    /* 日志只在换版本时重建一次：进度每秒刷多次，重建 DOM 会闪、还会把滚动位置弹回去 */
    if (notes && up.rel && up.rel !== up.logRel) {
      up.logRel = up.rel;
      renderLog(notes, up.rel.changelog || up.rel.notes || "");
      var sizeEl = document.getElementById("st-dlg-size");
      if (sizeEl) {
        var sz = Number(up.rel.size) || 0;
        sizeEl.textContent = sz > 0 ? tr("update_size", { size: sizeText(sz) }) : "";
      }
    }
    /* 线路测速结果：只跟当前版本对得上时才显示，旧一轮的结果不串进来 */
    var speedEl = document.getElementById("st-dlg-speed");
    if (speedEl) {
      var mine = up.rel && up.speedCode === up.rel.versionCode;
      var showSpeed = !!mine && up.phase === "found";
      speedEl.hidden = !showSpeed;
      if (showSpeed) {
        if (up.speedState === "testing") speedEl.textContent = tr("speed_testing");
        else if (up.speedState === "done" && up.speedBest) {
          speedEl.textContent = tr("speed_best", { line: lineName(up.speedBest) });
        } else if (up.speedState === "done") speedEl.textContent = tr("speed_fail");
        else speedEl.hidden = true;
      }
    }

    var showProg = up.phase === "downloading" || up.phase === "verifying";
    var unknown = up.known === false || up.pct < 0;
    var mbText = ((up.got || 0) / 1048576).toFixed(1);
    if (prog) prog.hidden = !showProg;
    if (showProg && fill) {
      fill.classList.toggle("is-unknown", unknown);
      if (!unknown) fill.style.width = Math.max(0, Math.min(100, up.pct)) + "%";
    }
    if (showProg && progT) {
      progT.textContent = up.phase === "verifying"
        ? tr("update_verifying", { v: v })
        : (unknown ? tr("update_dl_unknown", { v: v, mb: mbText })
                   : tr("update_downloading", { v: v, p: up.pct }));
    }
    /* 下载开始后「跳过此版本」就不再是有意义的下一步 */
    if (skip) skip.hidden = up.phase !== "found";

    var label = "install_now";
    var enabled = true;
    if (up.phase === "downloading") { label = "update_downloading"; enabled = false; }
    else if (up.phase === "verifying") { label = "update_verifying"; enabled = false; }
    else if (up.phase === "done") { label = "update_installing"; enabled = false; }
    else if (up.phase === "failed") { label = "update_redownload"; enabled = true; }
    if (now) {
      now.textContent = label === "update_downloading" && unknown
        ? tr("update_dl_unknown", { v: v, mb: mbText })
        : ((label === "update_downloading" || label === "update_verifying")
          ? tr(label, { v: v, p: up.pct }) : tr(label, { v: v }));
      now.disabled = !enabled;
    }
    if (later) later.hidden = up.phase === "done";
  }

  function showDlg() {
    if (!dlg || !dlg.hidden) { renderDlg(); return; }
    /* 弹窗占一层历史，安卓返回键先关弹窗，不会直接退出页面 */
    if (!dlgPushed) {
      try { history.pushState({ wowDialog: 1 }, ""); dlgPushed = true; } catch (e) {}
    }
    up.logRel = null;
    dlg.hidden = false;
    renderDlg();
  }
  function hideDlg(consume) {
    if (!dlg) return;
    dlg.hidden = true;
    if (consume && dlgPushed) {
      dlgPushed = false;
      skipPop++;
      try { history.back(); } catch (e) { skipPop--; }
    }
  }

  function resetUp() {
    up.phase = "idle"; up.rel = null; up.pct = 0; up.got = 0; up.known = true;
    up.version = ""; up.where = ""; up.msg = "";
    up.speedState = ""; up.speedBest = ""; up.speedCode = -1;
  }

  window.__wowUpdate = function (ev) {
    if (!ev || !ev.type) return;
    var d = ev.data || {};
    if (ev.type === "check") {
      /* 来源优先用原生回传的 d.auto；老版本原生没有这个字段时才回退页面标志。
         启动自动检查且无新版时保持静默，只更新行内文字，不弹 toast。 */
      var auto = (typeof d.auto === "boolean") ? d.auto : autoChecking;
      autoChecking = false;
      if (!d.hasUpdate) {
        resetUp();
        if (upVal) upVal.textContent = tr("update_latest_v", { v: d.currentName || appVer });
        /* 「已是最新版本」由原生桌面胶囊弹出，应用内不再叠加 toast。
           让原生清掉严格旧版的安装包残留；同版本重试包
           （例如系统安装器拒签后准备重装）保留，避免触发 ENOENT。 */
        native("cleanUpdate");
        return;
      }
      if (upVal) upVal.textContent = tr("update_found_short", { v: d.versionName });
      up.phase = "found"; up.rel = d; up.pct = 0; up.got = 0; up.known = true;
      up.version = d.versionName || "";
      up.where = ""; up.msg = "";
      /* 手动点检查更新也弹窗；自动检查尊重「跳过此版本」 */
      if (auto && skippedVersion() === d.versionName) return;
      showDlg();
      return;
    }
    if (ev.type === "speed") {
      /* 测速是 check 之后的异步回传，只更新弹窗里那行小字。
         版本号对不上说明是上一轮检查的迟到结果，直接丢掉。 */
      if (!up.rel || up.rel.versionCode !== d.versionCode) return;
      up.speedState = d.state || "";
      up.speedBest = d.best || "";
      up.speedCode = d.versionCode;
      if (up.phase === "found") renderDlg();
      return;
    }
    if (ev.type === "progress") {
      var known = d.total > 0;
      var pct = known ? Math.min(99, Math.round(d.got * 100 / d.total)) : -1;
      if (up.phase !== "downloading" && up.phase !== "verifying") {
        up.phase = "downloading"; up.pct = 0;
      }
      up.pct = pct;
      up.got = d.got || 0;
      up.known = known;
      if (upVal) upVal.textContent = known ? pct + "%"
        : tr("update_dl_mb", { mb: (up.got / 1048576).toFixed(1) });
      renderDlg();
      return;
    }
    if (ev.type === "downloaded") {
      up.phase = "done"; up.pct = 100;
      up.version = d.versionName || up.version;
      if (upVal) upVal.textContent = tr("update_installing", { v: up.version });
      renderDlg();
      /* 安装器弹出来后可能被取消，8 秒后把状态和按钮都复位。
         记下这一轮的序号：期间又点了安装、已经在下一轮下载的话，
         旧定时器就不能把新下载的状态清掉，否则按钮会变成点不动。 */
      var seq = up.seq;
      setTimeout(function () {
        if (up.seq !== seq || up.phase !== "done") return;
        resetUp();
        if (upVal) upVal.textContent = appVer ? "v" + appVer : "—";
      }, 8000);
      return;
    }
    if (ev.type === "error") {
      var quiet = (typeof d.auto === "boolean") ? d.auto : autoChecking;
      autoChecking = false;
      up.phase = "failed"; up.where = d.where || ""; up.msg = d.message || "";
      if (upVal) upVal.textContent = appVer ? "v" + appVer : "—";
      renderDlg();
      /* 自动检查失败不弹提示（多半只是没网），手动点才提示；
         检查阶段的报错一律指向网络，native 的原始信息不必外露 */
      if (!quiet) {
        if (d.where === "check") toast(tr("update_check_fail"));
        else if (d.where === "install") toast(tr("update_install_fail", { msg: d.message || tr("update_retry") }));
        else toast(tr("update_dl_fail", { msg: d.message || tr("update_check_fail") }));
      }
    }
  };

  function startDownload(d) {
    if (!d || up.phase === "downloading" || up.phase === "verifying") return;
    up.seq++;  /* 让上一次 downloaded 的复位定时器失效 */
    up.phase = "downloading"; up.pct = 0; up.got = 0; up.known = d.size > 0;
    up.rel = d; up.version = d.versionName || "";
    up.where = ""; up.msg = "";
    skipVersion("");  /* 主动下载新版就清掉旧的跳过记录 */
    if (upVal) upVal.textContent = up.known ? "0%" : tr("update_dl_mb", { mb: "0.0" });
    renderDlg();
    /* 装新版前再镜像一次偏好：更新本身不动 localStorage，这一步是兜底，
       防的是安装过程中 WebView 数据被系统单独清掉。 */
    backupSettings();
    try {
      /* 第 4 个参数是目标版本号：原生侧会核对包里的 versionCode，不对就不装。
         第 5 个是 GitHub Release 下载兜底，前两条线路都下不动时用。 */
      window.WowNative.downloadUpdate(d.url || "", d.sha256 || "", d.size || 0, d.versionCode || 0, d.ghUrl || "");
    } catch (e) {
      up.phase = "failed"; up.where = "download"; up.msg = "nocall";
      if (upVal) upVal.textContent = appVer ? "v" + appVer : "—";
      renderDlg();
      toast(tr("update_dl_nocall"));
    }
  }

  var laterBtn = document.getElementById("st-dlg-later");
  var nowBtn = document.getElementById("st-dlg-now");
  var skipBtn = document.getElementById("st-dlg-skip");
  if (dlg) {
    dlg.addEventListener("click", function (e) {
      if (e.target === dlg) laterBtn && laterBtn.click();
    });
  }
  if (laterBtn) {
    laterBtn.addEventListener("click", function () {
      hideDlg(true);
      if (up.rel && upVal) upVal.textContent = tr("update_found_short", { v: up.version });
    });
  }
  if (skipBtn) {
    skipBtn.addEventListener("click", function () {
      var v = up.version || (up.rel && up.rel.versionName) || "";
      skipVersion(v);
      hideDlg(true);
      toast(tr("update_skipped"));
      if (upVal) upVal.textContent = appVer ? "v" + appVer : "—";
    });
  }
  if (nowBtn) {
    nowBtn.addEventListener("click", function () {
      var d = up.rel;
      /* 失败态点主按钮 = 重新下载；其余态开始下载 */
      if (d) startDownload(d);
    });
  }

  if (upRow) {
    upRow.addEventListener("click", function () {
      if (up.phase === "downloading" || up.phase === "verifying") { toast(tr("update_busy")); return; }
      if (!canUpdate) { toast(tr("update_desktop")); return; }
      /* 已查到新版或已下载/失败：再点这一行重新打开弹窗，看到的是真实状态 */
      if (up.rel && (up.phase === "found" || up.phase === "done" || up.phase === "failed")) {
        showDlg();
        return;
      }
      if (navigator.onLine === false) { toast(tr("update_check_fail")); return; }
      autoChecking = false;
      if (upVal) upVal.textContent = tr("update_checking");
      try {
        /* 显式传 false：来源跟着请求走，回传时带回，不靠页面标志猜 */
        window.WowNative.checkUpdate(false);
      } catch (e) {
        if (upVal) upVal.textContent = appVer ? "v" + appVer : "—";
        toast(tr("update_check_fail"));
      }
    });
  }

  /* 主题色
     动态色彩由系统从壁纸取色（Android 12 起平台直接给），关掉回到默认蓝。
     取到的颜色写进 --accent，开关、主按钮、选中态跟着一起变。
     「主题色」这一栏点标题能收起，跟系统设置里的做法一致。 */
  var toneOn = false;
  var toneH = document.getElementById("st-tone-h");
  var toneB = document.getElementById("st-tone-b");
  var toneSw = document.getElementById("st-sw-tone");
  var toneS = document.getElementById("st-tone-s");

  /* 动态色彩：原生给的是系统整套色板（浅深各一套），这里按 Material 3 的角色
     铺到页面变量上。照 YunX 的 dynamicLightColorScheme 做法，换壁纸后
     primary / 容器 / 中性色一起变，不只是换一个强调色。 */
  var pal = null;

  function hexToRgb(h) {
    var n = parseInt(String(h || "#000000").slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  /* 两色按比例混：系统色板只有 10 一档的粗粒度，卡片与页面的层次靠它补出来 */
  function mixHex(a, b, t) {
    var A = hexToRgb(a), B = hexToRgb(b);
    var o = "#";
    for (var i = 0; i < 3; i++) {
      var v = Math.round(A[i] * (1 - t) + B[i] * t);
      o += (v < 16 ? "0" : "") + v.toString(16);
    }
    return o;
  }
  function withAlpha(h, a) {
    var c = hexToRgb(h);
    return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")";
  }

  function applyPalette() {
    if (!pal) return;
    var dark = nowDark();
    var p = dark ? pal.dark : pal.light;
    if (!p) return;
    var st = root.style;
    st.setProperty("--primary", p.primary);
    st.setProperty("--accent", p.primary);
    st.setProperty("--on-primary", p.onPrimary);
    st.setProperty("--accent-soft", withAlpha(p.primary, 0.14));
    /* 页面底色与卡片：浅色页面压暗一点点、卡片留白；深色反过来 */
    st.setProperty("--page", dark ? p.background : mixHex(p.background, p.onBackground, 0.035));
    st.setProperty("--entry", dark ? mixHex(p.background, "#ffffff", 0.07) : p.background);
    st.setProperty("--text", p.onBackground);
    st.setProperty("--border", p.outlineVariant);
    st.setProperty("--secondary", p.onSurfaceVariant);
    st.setProperty("--tertiary", p.surfaceVariant);
  }

  /* 关掉动态色彩：把内联变量清干净，回到样式表里的默认蓝 */
  function clearPalette() {
    var names = ["--primary", "--accent", "--on-primary", "--accent-soft",
      "--page", "--entry", "--text", "--border", "--secondary", "--tertiary"];
    for (var i = 0; i < names.length; i++) root.style.removeProperty(names[i]);
  }
  function renderTone() { setSw(toneSw, toneOn); }

  var tone = native("getThemeColor");
  if (tone) {
    try {
      var t = JSON.parse(tone);
      toneOn = !!t.dynamic;
      if (!t.supported) {
        toneOn = false;
        if (toneSw) toneSw.setAttribute("aria-disabled", "true");
        if (toneS) toneS.textContent = tr("dynamic_unsupported");
      }
    } catch (e) {}
  }
  renderTone();

  if (toneH && toneB) {
    toneH.addEventListener("click", function () {
      var open = toneH.getAttribute("aria-expanded") !== "false";
      toneH.setAttribute("aria-expanded", open ? "false" : "true");
      toneB.hidden = open;
    });
  }
  if (toneSw) {
    toneSw.addEventListener("click", function () {
      var want = !toneOn;
      var r = native("setDynamicColor", want);
      if (r === null) { toast(tr("tone_desktop")); return; }
      if (r === "unsupported") { toast(tr("tone_low")); return; }
      toneOn = want;
      syncAccent();
      renderTone();
    });
  }

  /* ── 历史记录 ─────────────────────────────────────────
     算完一张图，tools.js 会回调 __wowHistoryAdd（站点没有原生存储，不定义就跳过）。
     列表由底部导航栏「历史」直达，照手机相册做：右上角只有竖三点菜单，
     菜单里「选择」进多选、「视图」切沉浸视图 / 日期视图、「设置」回设置页。 */
  var histPage = document.getElementById("st-hist");
  var histGrid = document.getElementById("tol-hist-grid");
  var histEmpty = document.getElementById("tol-hist-empty");
  var histPick = document.getElementById("st-hist-pick");
  var histActions = document.getElementById("st-hist-actions");
  var histDel = document.getElementById("st-hist-del");
  var histMore = document.getElementById("st-hist-more");
  var histMenu = document.getElementById("st-hist-menu");
  var histSubmenu = document.getElementById("st-hist-submenu");
  var histMenuPick = document.getElementById("st-hist-menu-pick");
  var histMenuView = document.getElementById("st-hist-menu-view");
  var histMenuSet = document.getElementById("st-hist-menu-set");
  var viewBox = document.getElementById("tol-view");
  var viewImg = document.getElementById("tol-view-img");
  var viewMeta = document.getElementById("tol-view-meta");
  var viewId = "";
  var viewPushed = false;
  var picking = false;
  var picked = Object.create(null);
  var histList = [];
  var histView = "immerse";
  var lastLongPressAt = 0;
  try {
    var savedView = localStorage.getItem("wow.upscale.histView");
    if (savedView === "immerse" || savedView === "date") histView = savedView;
  } catch (e) {}

  function canHist() {
    return !!(window.WowNative && typeof window.WowNative.historyList === "function");
  }

  function histCap(it) {
    var a = it.ow || 0, b = it.w || 0;
    return (a && b) ? (a + "→" + b) : (it.scale ? (it.scale + "×") : "");
  }

  /* 查看层的说明：第一行尺寸，第二行模型与时间。
     返回数组而不是带换行的字符串——这段代码嵌在模板字符串里，
     字符串里的换行转义会被提前解析掉，拼进页面就成了裸换行（语法错误）。 */
  function histMeta(it) {
    if (!it) return [];
    var out = [];
    if (it.ow && it.w) out.push(it.ow + "×" + it.oh + " → " + it.w + "×" + it.h);
    var tail = [];
    if (it.model) tail.push(it.model);
    if (it.ts) {
      var d = new Date(it.ts);
      var p2 = function (n) { return (n < 10 ? "0" : "") + n; };
      tail.push(tr("hist_date", {
        m: d.getMonth() + 1, d: d.getDate(),
        h: p2(d.getHours()), min: p2(d.getMinutes())
      }));
    }
    if (tail.length) out.push(tail.join("  "));
    return out;
  }

  function syncPickUi() {
    if (histPick) histPick.textContent = picking ? tr("cancel") : tr("pick_short");
    if (histMenuPick) histMenuPick.textContent = picking ? tr("hist_pick_cancel") : tr("pick_short");
    if (histActions) histActions.hidden = !picking;
    if (histDel) {
      var n = 0;
      for (var k in picked) if (picked[k]) n++;
      histDel.disabled = n === 0;
      histDel.textContent = n ? (tr("delete_short") + " (" + n + ")") : tr("delete_short");
    }
    syncNavHidden();
  }

  /* 离开历史页（返回、关设置、跳别的二级页）就把多选状态收掉。
     否则下次进来按钮还停在「取消」、勾选残留，看着像没退出去。 */
  function resetHistPick() {
    picking = false;
    picked = Object.create(null);
    closeHistMenu();
    if (histGrid) {
      var cells = histGrid.querySelectorAll(".tool-hist-cell");
      for (var i = 0; i < cells.length; i++) {
        cells[i].classList.remove("is-sel");
        cells[i].setAttribute("aria-label", tr("hist_view_aria"));
      }
    }
    syncPickUi();
  }

  /* 按本地日期分组，最新一天在最前；日期标题按当前语言格式写（中文「2027年1月2日」） */
  function histDayOf(it) {
    if (!it || !it.ts) return tr("hist_no_date");
    var d = new Date(it.ts);
    return tr("hist_day_fmt")
      .replace("{y}", String(d.getFullYear()))
      .replace("{m}", String(d.getMonth() + 1))
      .replace("{d}", String(d.getDate()));
  }

  function syncHistViewClass(cur) {
    if (layer) layer.classList.toggle("is-hist-immerse",
      cur === "hist" && histView === "immerse");
  }

  function applyHistView(v) {
    histView = v === "date" ? "date" : "immerse";
    try { localStorage.setItem("wow.upscale.histView", histView); } catch (e) {}
    if (histPage) histPage.setAttribute("data-hist-view", histView);
    if (histSubmenu) {
      var opts = histSubmenu.querySelectorAll(".hist-menu-b");
      for (var i = 0; i < opts.length; i++) {
        opts[i].setAttribute("aria-checked",
          opts[i].getAttribute("data-view") === histView ? "true" : "false");
      }
    }
    syncHistViewClass(steps[steps.length - 1]);
    syncNavHidden();
  }

  function closeHistMenu() {
    if (histMenu) { histMenu.hidden = true; histMenu.classList.remove("is-sub"); }
    if (histSubmenu) histSubmenu.hidden = true;
    if (histMenuView) histMenuView.setAttribute("aria-expanded", "false");
    if (histMore) histMore.setAttribute("aria-expanded", "false");
  }

  /* 长按缩略图直接进入多选并选中这一张，跟手机相册一致；
     触发后抑制紧随的 click，避免又打开大图。滚动时 touchmove 取消长按。 */
  function bindHistLongPress(cell, it) {
    var timer = null;
    var moved = false;
    function enterPick() {
      if (!picking) {
        picking = true;
        picked = Object.create(null);
        var cells = histGrid ? histGrid.querySelectorAll(".tool-hist-cell") : [];
        for (var i = 0; i < cells.length; i++) {
          cells[i].classList.remove("is-sel");
          cells[i].setAttribute("aria-label", tr("hist_pick_aria"));
        }
      }
      picked[it.id] = true;
      cell.classList.add("is-sel");
      cell.setAttribute("aria-label", tr("hist_pick_aria"));
      lastLongPressAt = Date.now();
      try { if (navigator.vibrate) navigator.vibrate(15); } catch (e) {}
      syncPickUi();
    }
    function start() {
      moved = false;
      cancel();
      timer = setTimeout(function () { timer = null; if (!moved) enterPick(); }, 500);
    }
    function cancel() {
      if (timer) { clearTimeout(timer); timer = null; }
    }
    cell.addEventListener("touchstart", start, { passive: true });
    cell.addEventListener("touchmove", function () { moved = true; cancel(); }, { passive: true });
    cell.addEventListener("touchend", cancel);
    cell.addEventListener("touchcancel", cancel);
    cell.addEventListener("mousedown", start);
    cell.addEventListener("mouseup", cancel);
    cell.addEventListener("mouseleave", cancel);
    cell.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      cancel();
      enterPick();
    });
  }

  function renderHist(list) {
    if (!histGrid) return;
    histList = list || [];
    histGrid.innerHTML = "";
    if (histEmpty) histEmpty.hidden = histList.length > 0;
    var shown = histList.slice().sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    var groups = [];
    var byDay = Object.create(null);
    for (var n = 0; n < shown.length; n++) {
      var day = histDayOf(shown[n]);
      if (!byDay[day]) { byDay[day] = []; groups.push(day); }
      byDay[day].push(shown[n]);
    }
    for (var g = 0; g < groups.length; g++) {
      var wrap = document.createElement("div");
      wrap.className = "hist-group";
      var heading = document.createElement("div");
      heading.className = "hist-day";
      heading.textContent = groups[g];
      wrap.appendChild(heading);
      var grid = document.createElement("div");
      grid.className = "tool-hist-grid";
      var items = byDay[groups[g]];
      for (var i = 0; i < items.length; i++) {
        (function (it) {
          var cell = document.createElement("button");
          cell.type = "button";
          cell.className = "tool-hist-cell" + (picked[it.id] ? " is-sel" : "")
              + (!it.thumb ? " is-nothumb" : "");
          cell.setAttribute("aria-label", tr(picking ? "hist_pick_aria" : "hist_view_aria"));
          var im = document.createElement("img");
          im.alt = "";
          im.loading = "lazy";
          if (it.thumb) im.src = it.thumb;
          cell.appendChild(im);
          var cap = document.createElement("span");
          cap.className = "tool-hist-cap";
          cap.textContent = histCap(it);
          cell.appendChild(cap);
          var tick = document.createElement("span");
          tick.className = "tool-hist-tick";
          cell.appendChild(tick);
          bindHistLongPress(cell, it);
          cell.addEventListener("click", function () {
            if (Date.now() - lastLongPressAt < 400) return;
            if (picking) {
              if (picked[it.id]) delete picked[it.id];
              else picked[it.id] = true;
              cell.classList.toggle("is-sel", !!picked[it.id]);
              syncPickUi();
            } else {
              openView(it.id, it);
            }
          });
          grid.appendChild(cell);
        })(items[i]);
      }
      wrap.appendChild(grid);
      histGrid.appendChild(wrap);
    }
    syncPickUi();
  }

  function loadHist() {
    if (!canHist()) return;
    var list = [];
    try { list = JSON.parse(native("historyList") || "[]") || []; } catch (e) { list = []; }
    renderHist(list);
  }

  function openView(id, it) {
    var src = "";
    if (window.WowNative && typeof window.WowNative.historyLoad === "function") {
      /* 大图走站内流式 URL，由 shouldInterceptRequest 直接读历史文件；
         不再把几十 MB 的 Base64 经 JS 桥搬回 Java 堆，避免查看失败或 OOM */
      var ext = (it && (it.ext === "webp" || it.mime === "image/webp")) ? "webp" : "png";
      src = "https://appassets.androidplatform.net/__wow_hist/"
          + encodeURIComponent(id) + "." + ext;
    } else {
      var d = native("historyLoad", id);
      if (!d) { toast(tr("toast_hist_missing")); loadHist(); return; }
      src = d;
    }
    viewId = id;
    if (viewImg) {
      viewImg.onerror = function () {
        viewImg.onerror = null;
        toast(tr("toast_hist_missing"));
        /* 大图层压过一格 history，加载失败关闭时要一并吃掉它，
           否则之后返回键会多按一次且弹错层级 */
        closeView(true);
      };
      viewImg.src = src;
    }
    if (viewMeta) {
      viewMeta.textContent = "";
      var lines = histMeta(it);
      for (var k = 0; k < lines.length; k++) {
        var sp = document.createElement("span");
        sp.textContent = lines[k];
        viewMeta.appendChild(sp);
      }
    }
    if (!viewPushed) {
      try { history.pushState({ wowView: 1 }, ""); viewPushed = true; } catch (e) {}
    }
    if (viewBox) viewBox.hidden = false;
    document.body.style.overflow = "hidden";
  }

  /* consume 为真时一并吃掉自己压的那层历史：
     点关闭按钮 / 点遮罩走 history.back()，返回键触发的 popstate 则不再动历史。 */
  function closeView(consume) {
    var wasPushed = viewPushed;
    viewPushed = false;
    if (viewBox) viewBox.hidden = true;
    if (viewImg) viewImg.removeAttribute("src");
    viewId = "";
    document.body.style.overflow = "";
    if (consume && wasPushed) {
      skipPop++;
      try { history.back(); } catch (e) { skipPop--; }
    }
  }

  if (viewBox) {
    document.getElementById("tol-view-x").addEventListener("click", function () { closeView(true); });
    viewBox.addEventListener("click", function (e) {
      if (e.target === viewBox) closeView(true);
    });
    document.getElementById("tol-view-save").addEventListener("click", function () {
      if (!viewId || !viewImg) return;
      /* 站内流式 URL 时按 id 让原生直接读历史文件保存 */
      if (window.WowNative && typeof window.WowNative.saveHistoryImage === "function") {
        try { window.WowNative.saveHistoryImage(viewId); } catch (e) {}
        return;
      }
      /* 回退：dataUrl 场景。历史项可能是 webp，后缀要跟着实际格式走 */
      var comma = viewImg.src.indexOf(",");
      var head = comma >= 0 ? viewImg.src.slice(0, comma) : "";
      var ext = head.indexOf("image/webp") >= 0 ? "webp" : "png";
      /* 两个实参，不能走 native() 那个只带一个参数的包装 */
      try {
        window.WowNative.saveDataUrl(viewImg.src, "wow-history-" + viewId + "." + ext);
      } catch (e) {}
    });
    /* 保存左侧「删除」：确认后删掉当前这张，关掉大图并刷新列表 */
    var viewDel = document.getElementById("tol-view-del");
    if (viewDel) {
      viewDel.addEventListener("click", function () {
        if (!viewId) return;
        var id = viewId;
        confirmAsk(tr("hist_del_one_title"), "", tr("delete_short"), tr("confirm_no"), true)
          .then(function (ok) {
            if (!ok || viewId !== id) return;
            native("historyDelete", id);
            closeView(true);
            if (typeof loadHist === "function") loadHist();
            toast(tr("toast_hist_deleted", { n: 1 }));
          });
      });
    }
  }

  /* 右上角竖三点菜单：选择 / 视图（沉浸视图、日期视图）/ 设置 */
  function toggleHistPick() {
    picking = !picking;
    picked = Object.create(null);
    var cells = histGrid ? histGrid.querySelectorAll(".tool-hist-cell") : [];
    for (var i = 0; i < cells.length; i++) {
      cells[i].classList.remove("is-sel");
      cells[i].setAttribute("aria-label", tr(picking ? "hist_pick_aria" : "hist_view_aria"));
    }
    syncPickUi();
  }
  if (histPick) histPick.addEventListener("click", toggleHistPick);
  if (histMore && histMenu) {
    histMore.addEventListener("click", function (e) {
      e.stopPropagation();
      var willOpen = histMenu.hidden;
      closeHistMenu();
      if (willOpen) {
        histMenu.hidden = false;
        histMore.setAttribute("aria-expanded", "true");
      }
    });
    histMenu.addEventListener("click", function (e) { e.stopPropagation(); });
  }
  if (histMenuPick) histMenuPick.addEventListener("click", function () {
    closeHistMenu();
    toggleHistPick();
  });
  if (histMenuView && histSubmenu) histMenuView.addEventListener("click", function () {
    var willOpen = histSubmenu.hidden;
    closeHistMenu();
    if (willOpen) {
      /* closeHistMenu 会把父菜单一起隐藏，子菜单嵌在父菜单内部，
         这里必须把父菜单恢复显示，否则「沉浸视图 / 日期视图」根本看不见 */
      histMenu.hidden = false;
      histSubmenu.hidden = false;
      histMenu.classList.add("is-sub");
      histMenuView.setAttribute("aria-expanded", "true");
      histMore.setAttribute("aria-expanded", "true");
    }
  });
  if (histSubmenu) {
    var vopts = histSubmenu.querySelectorAll(".hist-menu-b");
    for (var vi = 0; vi < vopts.length; vi++) {
      (function (btn) {
        btn.addEventListener("click", function () {
          applyHistView(btn.getAttribute("data-view"));
          closeHistMenu();
        });
      })(vopts[vi]);
    }
  }
  if (histMenuSet) histMenuSet.addEventListener("click", function () {
    closeHistMenu();
    if (typeof openLayer === "function") openLayer("main");
  });
  document.addEventListener("click", function (e) {
    if (histMenu && !histMenu.hidden && !(e.target && e.target.closest
        && (e.target.closest("#st-hist-menu") || e.target.closest("#st-hist-more")))) {
      closeHistMenu();
    }
  });

  /* 进入历史层时应用已保存的视图偏好 */
  applyHistView(histView);

  /* 右下角「删除」：只删勾中的，删完退回普通模式 */
  if (histDel) {
    histDel.addEventListener("click", function () {
      var ids = [];
      for (var k in picked) if (picked[k]) ids.push(k);
      if (!ids.length) return;
      confirmAsk(tr("hist_clear_title"), tr("hist_clear_msg"), tr("hist_yes"), tr("hist_no"), true)
        .then(function (ok) {
          if (!ok) return;
          for (var i = 0; i < ids.length; i++) {
            try { native("historyDelete", ids[i]); } catch (e) {}
          }
          picking = false;
          picked = Object.create(null);
          syncPickUi();
          loadHist();
          toast(tr("toast_hist_deleted", { n: ids.length }));
        });
    });
  }

  /* tools.js 算完会调这里；转 webp 存，比 PNG 小一个量级 */
  window.__wowHistoryAdd = function (canvasEl, meta) {
    if (!canHist() || !canvasEl) return;
    var url = "";
    try { url = canvasEl.toDataURL("image/webp", 0.92); } catch (e) { url = ""; }
    if (!url || url.indexOf("data:image/webp") !== 0) {
      try { url = canvasEl.toDataURL("image/png"); } catch (e2) { url = ""; }
    }
    /* 超大图转出来的字符串太长，桥接会卡；降一档质量再试 */
    if (url.length > 12 * 1024 * 1024) {
      try { url = canvasEl.toDataURL("image/webp", 0.8); } catch (e3) {}
    }
    if (!url || url.indexOf("data:") !== 0) {
      toast(tr("toast_hist_save_fail"));
      return;
    }
    var hid = "";
    try { hid = window.WowNative.historySave(url, JSON.stringify(meta || {})) || ""; } catch (e4) {}
    /* 原生返回空 id 表示写盘/索引失败，必须告诉用户，别静默丢图 */
    if (!hid) toast(tr("toast_hist_save_fail"));
    loadHist();
  };

  loadHist();
  window.__wowHistReload = loadHist;
  /* 站点/桌面版没有原生存储，底部导航栏不显示「历史」 */
  if (!canHist()) {
    var navHist = document.getElementById("nav-hist");
    if (navHist) navHist.hidden = true;
  }

  apply();
  refreshCache();
  /* 首屏读完所有设置后立刻镜像一次；系统杀后台前也再写一次。
     只写偏好键，操作再快也不会把 19MB 页面塞进 SharedPreferences。 */
  backupSettings();
  window.addEventListener("pagehide", backupSettings);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") backupSettings();
  });

  /* 打开应用自动查一次（静默）；查到新版才弹「稍后安装 / 立刻安装」。
     设置里关掉「启动时自动检查更新」后这里直接跳过，手动点仍然能查。 */
  if (canUpdate && autoOn()) {
    autoChecking = true;
    setTimeout(function () {
      try {
        window.WowNative.checkUpdate(true);
      } catch (e) {
        autoChecking = false;
      }
    }, 700);
  }
})();
`;

/* 首次启动引导页逻辑：标记存在 localStorage 并镜像到原生偏好，
   欢迎 / 了解 / 权限准备 / 语言外观，圆点与触摸滑动，即时生效。
   权限准备只在安卓原生包出现：选图走 SAF，无需存储权限，
   通知与后台运行按需开启，不阻断进入应用。 */
const ONBOARDING_JS = `
(function () {
  "use strict";
  var DONE = "wow.upscale.onboarded";
  var PAGE = "wow.upscale.obPage";
  var THEME = "wow.upscale.theme";
  var GH_URL = "https://github.com/JM508/Improvedimagequality";
  var LABELS = ${inlineJson(LANG_LABELS)};
  /* 语言列表只列 11 种具体语言；首次启动默认偏好是 follow，
     引导页文案由 i18n 运行时按系统语言渲染，让用户直接看懂 */
  var LANGS = ${inlineJson(Object.keys(I18N))};
  var layer = document.getElementById("ob-layer");
  if (!layer) return;
  /* 桌面/网页版没有原生权限桥，直接移除权限页并重排页码，保持三页 */
  var permSlide = null;
  (function () {
    var hasBridge = false;
    try { hasBridge = !!(window.WowNative && typeof window.WowNative.getNotify === "function"); }
    catch (e) {}
    if (hasBridge) { permSlide = layer.querySelector('[data-ob="2"]'); return; }
    var perm = layer.querySelector('[data-ob="2"]');
    if (perm && perm.parentNode) perm.parentNode.removeChild(perm);
    var rest = layer.querySelectorAll(".ob-slide");
    for (var i = 0; i < rest.length; i++) rest[i].setAttribute("data-ob", String(i));
  })();
  var slides = layer.querySelectorAll(".ob-slide");
  var dots = document.getElementById("ob-dots");
  var prev = document.getElementById("ob-prev");
  var next = document.getElementById("ob-next");
  var grid = document.getElementById("ob-lang-grid");
  var themeRow = document.getElementById("ob-theme-row");
  var ver = document.getElementById("ob-ver");
  var page = 0;
  var sx = null, sy = null;
  function tr(k) { var w = window.__wowI18n; return w ? w.t(k) : k; }
  function i18n() { return window.__wowI18n; }
  function native(fn, arg) {
    if (!window.WowNative || typeof window.WowNative[fn] !== "function") return null;
    try { return arguments.length > 1 ? window.WowNative[fn](arg) : window.WowNative[fn](); }
    catch (e) { return null; }
  }

  /* 语言按钮：显示名取自与设置页共用的 LANG_LABELS */
  for (var li = 0; li < LANGS.length; li++) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "ob-lang-b";
    b.setAttribute("data-ob-lang", LANGS[li]);
    b.textContent = LABELS[LANGS[li]] || LANGS[li];
    grid.appendChild(b);
  }
  for (var di = 0; di < slides.length; di++) {
    var d = document.createElement("button");
    d.type = "button";
    d.className = "ob-dot";
    d.setAttribute("aria-label", "第 " + (di + 1) + " 页");
    dots.appendChild(d);
  }
  var dotEls = dots.querySelectorAll(".ob-dot");

  function renderChoices() {
    var w = i18n();
    var cur = w ? w.pref() : "follow";
    var btns = grid.querySelectorAll(".ob-lang-b");
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute("data-ob-lang") === cur;
      btns[i].classList.toggle("is-on", on);
      btns[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
    var raw = null;
    try { raw = JSON.parse(localStorage.getItem(THEME) || "null"); } catch (e) {}
    var mode = raw ? (raw.follow ? "follow" : (raw.dark ? "dark" : "light")) : "follow";
    var segs = themeRow.querySelectorAll(".ob-seg");
    for (var j = 0; j < segs.length; j++) {
      var on2 = segs[j].getAttribute("data-ob-mode") === mode;
      segs[j].classList.toggle("is-on", on2);
      segs[j].setAttribute("aria-pressed", on2 ? "true" : "false");
    }
  }

  function renderPerms() {
    if (!permSlide) return;
    var items = permSlide.querySelectorAll("[data-ob-perm]");
    for (var i = 0; i < items.length; i++) {
      var b = items[i];
      var kind = b.getAttribute("data-ob-perm");
      var on = native(kind === "notify" ? "getNotify" : "getKeepAwake") === true;
      b.hidden = on;
      b.textContent = tr("ob_perm_on");
      var st = permSlide.querySelector('[data-ob-state="' + kind + '"]');
      if (st) {
        st.hidden = !on;
        var label = st.querySelector("[data-ob-state-label]");
        if (label) label.textContent = tr(kind === "notify" ? "ob_perm_done" : "ob_perm_awake_done");
      }
    }
  }
  if (permSlide) {
    permSlide.addEventListener("click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest("[data-ob-perm]") : null;
      if (!b) return;
      var kind = b.getAttribute("data-ob-perm");
      /* denied / pending 表示系统弹窗尚未确认，保持「授权」按钮可见，
         等原生 onRequestPermissionsResult / checkKeepExempt 回调刷新 */
      var r = kind === "notify" ? native("setNotify", true) : native("setKeepAwake", true);
      if (r === "pending" && window.__wowKeepAsk) window.__wowKeepAsk();
      if (r === "on" || r === null) renderPerms();
    });
  }
  window.__wowObPerms = renderPerms;

  function render() {
    for (var i = 0; i < slides.length; i++) {
      slides[i].classList.toggle("is-active", i === page);
      slides[i].classList.toggle("is-left", i < page);
    }
    for (var j = 0; j < dotEls.length; j++) dotEls[j].classList.toggle("is-on", j === page);
    prev.hidden = page === 0;
    next.textContent = page === slides.length - 1 ? tr("ob_start") : tr("ob_next");
    next.setAttribute("aria-label", next.textContent);
    try { localStorage.setItem(PAGE, String(page)); } catch (e) {}
  }
  function go(p) {
    page = Math.max(0, Math.min(slides.length - 1, p));
    render();
  }
  function finish() {
    try {
      localStorage.setItem(DONE, "1");
      localStorage.removeItem(PAGE);
    } catch (e) {}
    native("setOnboarded", true);
    try { if (window.__wowBackupSettings) window.__wowBackupSettings(); } catch (e) {}
    window.__wowObPerms = null;
    layer.classList.add("is-out");
    setTimeout(function () { layer.hidden = true; layer.classList.remove("is-out"); }, 240);
  }
  function show() {
    var p = 0;
    try { p = parseInt(localStorage.getItem(PAGE) || "0", 10) || 0; } catch (e) {}
    page = Math.max(0, Math.min(slides.length - 1, p));
    layer.hidden = false;
    /* finish 时注销了回调；从设置页「重看引导」时重新挂上，
       否则权限授权回来不会刷新引导页上的按钮与「已开启」徽章 */
    window.__wowObPerms = renderPerms;
    render();
    renderChoices();
    renderPerms();
  }
  window.__wowOnboarding = { show: show };

  prev.addEventListener("click", function () { go(page - 1); });
  next.addEventListener("click", function () {
    if (page === slides.length - 1) finish();
    else go(page + 1);
  });
  for (var k = 0; k < dotEls.length; k++) {
    (function (idx) {
      dotEls[idx].addEventListener("click", function () { go(idx); });
    })(k);
  }
  grid.addEventListener("click", function (e) {
    var b = e.target && e.target.closest ? e.target.closest(".ob-lang-b") : null;
    if (!b) return;
    var code = b.getAttribute("data-ob-lang");
    if (!code || !i18n()) return;
    /* apply 会重载页面；页码已存在 obPage，回来后停在同一页 */
    try { localStorage.setItem(PAGE, String(page)); } catch (err) {}
    i18n().apply(code);
  });
  themeRow.addEventListener("click", function (e) {
    var b = e.target && e.target.closest ? e.target.closest(".ob-seg") : null;
    if (!b || !window.__wowSetThemeMode) return;
    window.__wowSetThemeMode(b.getAttribute("data-ob-mode"));
    renderChoices();
  });
  function openExternal(url) {
    if (!url || url.indexOf("https://") !== 0) return;
    var r = native("openUrl", url);
    if (r !== null && String(r) !== "ok") return;
    if (r === null) window.open(url, "_blank");
  }
  document.getElementById("ob-repo").addEventListener("click", function () {
    openExternal(GH_URL);
  });
  layer.addEventListener("click", function (e) {
    var b = e.target && e.target.closest ? e.target.closest("[data-ob-url]") : null;
    if (b) openExternal(b.getAttribute("data-ob-url"));
  });
  layer.addEventListener("touchstart", function (e) {
    if (e.touches && e.touches.length === 1) {
      sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    }
  }, { passive: true });
  layer.addEventListener("touchend", function (e) {
    if (sx === null || !e.changedTouches || e.changedTouches.length !== 1) return;
    var dx = e.changedTouches[0].clientX - sx;
    var dy = e.changedTouches[0].clientY - sy;
    sx = null; sy = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) go(page + (dx < 0 ? 1 : -1));
  }, { passive: true });

  try {
    var info = JSON.parse(native("appInfo") || "null");
    if (info && info.versionName) {
      ver.textContent = tr("ob_ver") + " " + info.versionName;
      ver.hidden = false;
    }
  } catch (e) {}

  var done = "0";
  try { done = localStorage.getItem(DONE) || "0"; } catch (e) {}
  /* 原生偏好里的引导完成标记优先：WebView 数据被清或覆盖安装新版本后也不再弹引导页 */
  if (native("isOnboarded") === true) done = "1";
  if (done === "1") {
    try { localStorage.setItem(DONE, "1"); } catch (e) {}
  } else {
    show();
  }
})();
`;

/* 4. 组装页面 */
/* 内联进 <script> 的 JSON 必须转义 < > 与 U+2028/U+2029：
   字典哪天加了 </script> 或行终止符，不转义会直接截断脚本、整页白屏。
   用回调替换而不是字符串替换，避免 JSON 里的 $& 被当成替换模式。 */
function inlineJson(obj) {
  return JSON.stringify(obj).replace(/[<>\u2028\u2029]/g, (c) =>
    "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function buildI18nScript() {
  const rt = fs.readFileSync(path.join(HERE, "i18n-runtime.js"), "utf8");
  /* 必须用回调形式：replace 的第二个参数是字符串时，$& / $' / $$ 会被
     当成替换模式展开，字典里一旦出现这些字符就会把内联脚本改坏 */
  return rt
    .replace("__I18N_DICT__", () => inlineJson(I18N))
    .replace("__I18N_ALIAS__", () => inlineJson(LANG_ALIAS));
}

function page() {
  const css = toolCss();
  const bundle = toolMarkup();
  const body = bundle.html;
  must(body.includes('<div class="tool-root" id="tool-upscale">'), "工具容器标记变了，应用包插不进导航栏");
  const i18nScript = buildI18nScript();

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>画质提升</title>
<script>${BOOTSTRAP_JS}</script>
<script>${i18nScript}</script>
<style>
/* 站点主题变量（只保留工具页用到的几个） */
:root {
  --page: #f3f4f6;
  --text: #1a1c1f;
  --entry: #ffffff;
  --border: #e3e5e9;
  --secondary: #6b7280;
  --tertiary: #f2f3f5;
  --primary: #4f8cff;
  /* 主题色：默认沿用原来的蓝，开了动态色彩后由原生换成本机取到的颜色 */
  --accent: #4f8cff;
  --accent-soft: rgba(10, 132, 255, 0.14);
  /* 吸顶栏透底磨砂参数：alpha 低才能一直看见模糊字，渐隐只做柔和过渡 */
  --bar-bg: rgba(255, 255, 255, 0.26);
  --bar-blur: 30px;
  color-scheme: light dark;
}
/* 深浅色两套值：跟随时用 no-preference 的媒体查询，手动切换用 data-theme。
   两条深色规则的条件互斥（一条要求「没有 data-theme」，一条要求 =dark），
   不会互相打架，也不需要在深色块里堆 !important。 */
@media (prefers-color-scheme: dark) {
  :root:not([data-theme]) {
    --page: #0f1116;
    --text: #e9ecf1;
    --entry: #191c22;
    --border: #2c3139;
    --secondary: #98a2b3;
    --tertiary: #23272f;
    --bar-bg: rgba(15, 17, 22, 0.28);
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --page: #0f1116;
  --text: #e9ecf1;
  --entry: #191c22;
  --border: #2c3139;
  --secondary: #98a2b3;
  --tertiary: #23272f;
  --bar-bg: rgba(15, 17, 22, 0.28);
  color-scheme: dark;
}
:root[data-theme="light"] { color-scheme: light; }
/* 液态玻璃下吸顶栏更通透、模糊更强，放在深色变量之后保证叠加生效 */
html[data-nav-style="liquid"] {
  --bar-bg: rgba(255, 255, 255, 0.20);
  --bar-blur: 32px;
}
@media (prefers-color-scheme: dark) {
  html:not([data-theme])[data-nav-style="liquid"] {
    --bar-bg: rgba(30, 34, 44, 0.22);
  }
}
html[data-theme="dark"][data-nav-style="liquid"] {
  --bar-bg: rgba(30, 34, 44, 0.22);
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  background: var(--page);
  color: var(--text);
  font-family: system-ui, -apple-system, "PingFang SC", "MiSans", "Noto Sans SC",
    "Source Han Sans SC", "Microsoft YaHei", sans-serif;
  -webkit-text-size-adjust: 100%;
  -webkit-tap-highlight-color: transparent;
  overscroll-behavior-y: none;
}
/* 安全区：刘海与手势条。核心功能（模型与选图卡片）垂直居中于屏幕，
   底部留白让开固定导航栏，不把功能挤进导航栏。 */
#app {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  min-height: 100vh;
  padding: calc(var(--sat, env(safe-area-inset-top, 0px)) + 18px) 16px
           calc(var(--sab, env(safe-area-inset-bottom, 0px)) + 82px);
}
/* 卡片底板在应用里不需要：站点那块实底是为了压住壁纸，应用底色是纯色。
   去掉背景、边框和圆角。底部留白让开固定导航栏，内容不会被遮住。
   选择器带 #app 是为了压过下面从 site.css 截过来的 .tool-root。 */
#app .tool-root {
  width: 100%;
  margin: 0;
  padding: 24px 4px 6px;
  background: none;
  border: 0;
  border-radius: 0;
}

${css}
${SETTINGS_CSS}
${ONBOARDING_CSS}
</style>
</head>
<body>
${ONBOARDING_HTML}
<div id="app">
${body}
</div>
${SETTINGS_HTML(bundle.about)}
${HISTORY_VIEW}
${NAV_HTML}
<script src="/tools.js" defer></script>
<script>${SETTINGS_JS}</script>
<script>${ONBOARDING_JS}</script>
</body>
</html>
`;
}

/* 5. 落盘 */
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

function main() {
  must(fs.existsSync(path.join(SRC, "tools", "upscale", "upscalejs.es.js")),
    "_appsrc 里缺少工具库，先在应用仓库跑 node _refresh_appsrc.js 从站点重新固化");

  /* 不整目录删了重建：本机 safe-delete 护栏删 19MB 目录会中止（大目录走回收站超时），
     改成原地覆盖写。真要删模型时手动把旧 onnx 清掉即可。 */
  const up = path.join(OUT, "tools", "upscale");
  fs.mkdirSync(up, { recursive: true });
  fs.writeFileSync(path.join(up, "index.html"), page(), "utf8");
  /* 原生层 Toast / 保存结果 / 通知 / 更新错误提示的十一语字典，跟着应用包一起进 assets。
     语言代码与别名和前端 i18n-data.js 完全一致，避免原生与页面显示不同语言。 */
  fs.writeFileSync(path.join(OUT, "l10n_native.json"),
    JSON.stringify({ alias: LANG_ALIAS, dict: NATIVE_I18N }), "utf8");

  /* tools.js 站点版保持中文，应用包里的副本换成多语言 t() 调用。 */
  const toolsSrc = fs.readFileSync(path.join(SRC, "tools.js"), "utf8");
  fs.writeFileSync(path.join(OUT, "tools.js"), localizeTools(toolsSrc), "utf8");
  fs.copyFileSync(path.join(SRC, "tools", "upscale", "upscalejs.es.js"),
    path.join(up, "upscalejs.es.js"));
  copyDir(path.join(SRC, "tools", "upscale", "js"), path.join(up, "js"));
  copyDir(path.join(SRC, "tools", "upscale", "models"), path.join(up, "models"));

  /* 支持开发的收款码与爱发电图标：源图固化在 _appsrc/support/ 下，拷进应用包
     供页面显示、安卓侧也从收款码那份资源写相册。缺图时对应卡片隐藏，不影响打包。 */
  const supOut = path.join(OUT, "support");
  fs.mkdirSync(supOut, { recursive: true });
  const qrSrc = path.join(SRC, "support", "wechat.png");
  if (fs.existsSync(qrSrc)) {
    fs.copyFileSync(qrSrc, path.join(supOut, "wechat.png"));
  } else {
    console.log("提示：support/wechat.png 不存在，支持开发页会显示空状态");
  }
  const afdSrc = path.join(SRC, "support", "afdian.png");
  if (fs.existsSync(afdSrc)) {
    fs.copyFileSync(afdSrc, path.join(supOut, "afdian.png"));
  } else {
    console.log("提示：support/afdian.png 不存在，爱发电卡片会显示空状态");
  }

  let bytes = 0;
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else bytes += fs.statSync(p).size;
    }
  })(OUT);
  console.log("应用包已生成：" + (bytes / 1048576).toFixed(1) + " MB → " + OUT);
}

main();
