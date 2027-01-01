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
        session: { on(name, fn) { if (name === "will-download") downloadHandler = fn; } },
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

const port = Number(new URL(loadUrl).port);
assert.ok(port > 0, "端口应为随机分配");
assert.equal(new URL(loadUrl).hostname, "127.0.0.1", "服务只能绑回环地址");
assert.equal(new URL(loadUrl).pathname, "/tools/upscale/", "入口路径");

/* 1. webPreferences 最小权限 */
assert.equal(winOpts.webPreferences.nodeIntegration, false);
assert.equal(winOpts.webPreferences.contextIsolation, true);
assert.equal(winOpts.webPreferences.sandbox, true);

/* 2. 静态文件服务：正常入口 + CSP，路径穿越一律 403 */
function get(rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
const entry = await get("/tools/upscale/");
assert.equal(entry.status, 200, "入口应可访问");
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

/* 3. window.open 弹窗：本地放行、外站交系统浏览器、非 HTTP 拒绝 */
assert.equal(openHandler({ url: `http://127.0.0.1:${port}/tools/upscale/` }).action, "allow");
assert.equal(openHandler({ url: "https://example.com/" }).action, "deny");
assert.ok(external.includes("https://example.com/"));
const before = external.length;
for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi"]) {
  assert.equal(openHandler({ url: bad }).action, "deny", `非 HTTP(S) 应拒绝: ${bad}`);
}
assert.equal(external.length, before, "非 HTTP(S) 不应交给系统浏览器");

/* 4. 主框架导航：本地放行、外站阻止并交系统浏览器、file: 直接阻止 */
assert.equal(navHandlers.length, 1);
const nav = navHandlers[0];
let prevented = false;
nav({ preventDefault() { prevented = true; } }, `http://127.0.0.1:${port}/tools/upscale/`);
assert.equal(prevented, false, "本地导航不应阻止");
const extBefore = external.length;
prevented = false;
nav({ preventDefault() { prevented = true; } }, "https://evil.example/");
assert.equal(prevented, true, "外站导航应阻止");
assert.ok(external.includes("https://evil.example/"));
assert.equal(external.length, extBefore + 1);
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
