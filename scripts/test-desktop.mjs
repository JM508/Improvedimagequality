#!/usr/bin/env node
/* 桌面端本地服务与 Electron 配置回归测试（无第三方依赖，Node 20+）
   覆盖：127.0.0.1 绑定、CSP、路径穿越、外站导航、非 HTTP 协议、弹窗与下载行为。
   用 mock electron 载入 desktop/main.js，不需要安装 Electron，也不启动真实窗口。 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import Module from "node:module";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DESKTOP = path.join(ROOT, "desktop");
const mainPath = path.join(DESKTOP, "main.js");

const external = [];
const dialogs = [];
const navHandlers = [];
let openHandler = null;
let downloadHandler = null;
let webRequest = null;
let winOpts = null;
let loadUrl = null;
let readyResolve;
const ready = new Promise((r) => { readyResolve = r; });

const mockElectron = {
  app: { whenReady: () => ready, on() {}, quit() {} },
  BrowserWindow: class {
    constructor(opts) {
      winOpts = opts;
      this.webContents = {
        setWindowOpenHandler(fn) { openHandler = fn; },
        on(name, fn) { if (name === "will-navigate") navHandlers.push(fn); },
        session: {
          on(name, fn) { if (name === "will-download") downloadHandler = fn; },
          webRequest: {
            onBeforeSendHeaders(filter, fn) { webRequest = { filter, fn }; },
          },
        },
      };
      this.loadURL = (u) => { loadUrl = u; };
      this.on = () => {};
    }
  },
  shell: { openExternal: async (u) => { external.push(u); } },
  Menu: { setApplicationMenu() {} },
  dialog: {
    showErrorBox: (...a) => dialogs.push(a),
    showMessageBox: (...a) => dialogs.push(a),
  },
};

/* 桌面版 web/ 是打包时生成的忽略目录；测试只造一个最小入口，用完只删自己建的 */
const WEB = path.join(DESKTOP, "web");
const ENTRY_FILE = path.join(WEB, "tools", "upscale", "index.html");
const createdWeb = !fs.existsSync(ENTRY_FILE);
if (createdWeb) {
  fs.mkdirSync(path.dirname(ENTRY_FILE), { recursive: true });
  fs.writeFileSync(ENTRY_FILE, "<!doctype html><title>test</title>\n");
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") return mockElectron;
  return origLoad.call(this, request, parent, isMain);
};
try {
  delete require.cache[require.resolve(mainPath)];
  require(mainPath);
} finally {
  Module._load = origLoad;
}

readyResolve();
for (let i = 0; i < 50 && !loadUrl; i++) {
  await new Promise((r) => setTimeout(r, 10));
}
assert.ok(loadUrl, "本地服务未启动或窗口未加载");

const entryUrl = new URL(loadUrl);
const port = Number(entryUrl.port);
const token = entryUrl.searchParams.get("__wowt");
assert.ok(port > 0, "端口应为随机分配");
assert.equal(entryUrl.hostname, "127.0.0.1", "服务只能绑回环地址");
assert.equal(entryUrl.pathname, "/tools/upscale/", "入口路径");
assert.ok(token && token.length >= 32, "入口应携带一次性启动令牌");

/* 1. webPreferences 最小权限 */
assert.equal(winOpts.webPreferences.nodeIntegration, false);
assert.equal(winOpts.webPreferences.contextIsolation, true);
assert.equal(winOpts.webPreferences.sandbox, true);

/* 2. 静态文件服务：正常入口 + CSP，路径穿越一律 403 */
function get(rawPath, headers) {
  const h = headers === undefined
    ? { Host: `127.0.0.1:${port}`, "X-Wow-Local-Token": token }
    : headers;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, headers: h }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/* 2a. Host / 请求令牌 / 同源来源校验 */
const goodHost = `127.0.0.1:${port}`;
const entry = await get(`/tools/upscale/?__wowt=${token}`, { Host: goodHost });
assert.equal(entry.status, 200, "带令牌的入口应可访问");
assert.equal((await get("/tools/upscale/", { Host: goodHost, "X-Wow-Local-Token": token })).status,
  200, "带请求头令牌的资源应可访问");
for (const [name, p, h] of [
  ["缺少令牌", "/tools/upscale/", { Host: goodHost }],
  ["错误令牌", "/tools/upscale/", { Host: goodHost, "X-Wow-Local-Token": "wrong" }],
  ["非入口只用 query 令牌", `/tools/upscale/index.html?__wowt=${token}`, { Host: goodHost }],
  ["Host 为 localhost", "/tools/upscale/", { Host: `localhost:${port}`, "X-Wow-Local-Token": token }],
  ["Host 为外域", "/tools/upscale/", { Host: "evil.example", "X-Wow-Local-Token": token }],
  ["Origin 不同源", "/tools/upscale/", { Host: goodHost, "X-Wow-Local-Token": token, Origin: "https://evil.example" }],
  ["Referer 不同源", "/tools/upscale/", { Host: goodHost, "X-Wow-Local-Token": token, Referer: "https://evil.example/" }],
  ["跨站 Fetch-Site", "/tools/upscale/", { Host: goodHost, "X-Wow-Local-Token": token, "Sec-Fetch-Site": "cross-site" }],
]) {
  const r = await get(p, h);
  assert.equal(r.status, 403, `${name} 应被拒: ${r.status}`);
}
assert.ok(webRequest && webRequest.filter.urls.includes(`http://127.0.0.1:${port}/*`));
let injected = null;
webRequest.fn({ requestHeaders: { "User-Agent": "test" } }, (d) => { injected = d.requestHeaders; });
assert.equal(injected["X-Wow-Local-Token"], token, "webRequest 应注入一次性令牌");
assert.equal(injected["User-Agent"], "test", "webRequest 应保留原请求头");
assert.ok(entry.headers["content-security-policy"].includes("default-src 'self'"));
assert.ok(entry.headers["content-security-policy"].includes("frame-ancestors 'none'"));
for (const bad of [
  "/../package.json",
  "/%2e%2e/package.json",
  "/tools/../../package.json",
  "/tools/upscale/../../../main.js",
  "/..%5cpackage.json",
]) {
  const r = await get(bad);
  assert.ok(r.status === 403 || r.status === 404, `路径穿越应被拒: ${bad} -> ${r.status}`);
}
assert.equal((await get("/tools/upscale/no-such-file.js")).status, 404);

/* 3. window.open 弹窗：本地放行、白名单外站交系统浏览器、其余拒绝 */
assert.equal(openHandler({ url: `http://127.0.0.1:${port}/tools/upscale/` }).action, "allow");
assert.equal(openHandler({ url: "https://example.com/" }).action, "deny");
assert.equal(openHandler({ url: "https://github.com/JM508/Improvedimagequality" }).action, "deny");
assert.ok(external.includes("https://github.com/JM508/Improvedimagequality"));
assert.ok(!external.includes("https://example.com/"), "非白名单外站不应交给系统浏览器");
const before = external.length;
for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi",
                   "https://github.com@evil.example/", "https://evil.github.com/"]) {
  assert.equal(openHandler({ url: bad }).action, "deny", `危险地址应拒绝: ${bad}`);
}
assert.equal(external.length, before, "危险地址不应交给系统浏览器");

/* 4. 主框架导航：本地放行、白名单外站阻止并交系统浏览器、其余直接阻止 */
assert.equal(navHandlers.length, 1);
const nav = navHandlers[0];
let prevented = false;
nav({ preventDefault() { prevented = true; } }, `http://127.0.0.1:${port}/tools/upscale/`);
assert.equal(prevented, false, "本地导航不应阻止");
const extBefore = external.length;
prevented = false;
nav({ preventDefault() { prevented = true; } }, "https://evil.example/");
assert.equal(prevented, true, "外站导航应阻止");
assert.equal(external.length, extBefore, "非白名单外站不应交给系统浏览器");
prevented = false;
nav({ preventDefault() { prevented = true; } }, "https://github.com/JM508/Improvedimagequality");
assert.equal(prevented, true, "白名单外站也应阻止在 WebView 内导航");
assert.equal(external.length, extBefore + 1, "白名单外站应交系统浏览器");
prevented = false;
nav({ preventDefault() { prevented = true; } }, "file:///etc/passwd");
assert.equal(prevented, true, "file: 导航应阻止");
assert.equal(external.length, extBefore + 1, "file: 不应交给系统浏览器");

/* 5. 下载完成提示 */
assert.ok(downloadHandler);
const dlgBefore = dialogs.length;
let doneCb = null;
downloadHandler({}, {
  getSavePath: () => "/tmp/test.png",
  once(name, fn) { if (name === "done") doneCb = fn; },
});
assert.ok(doneCb);
doneCb(null, "completed");
assert.equal(dialogs.length, dlgBefore + 1, "下载完成应弹保存路径提示");

/* 6. 源码配置回归 */
const src = fs.readFileSync(mainPath, "utf8");
assert.ok(src.includes('server.listen(0, "127.0.0.1"'));
assert.ok(src.includes("full !== ROOT && !full.startsWith(ROOT + path.sep)"));

if (createdWeb) fs.rmSync(WEB, { recursive: true, force: true });
console.log("桌面端回归测试: 全部通过");
process.exit(0);
