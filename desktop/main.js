/* Wow 画质提升 · 桌面版主进程

   起一个本地 HTTP 服务，而不是直接 file:// 打开页面，原因就一个：
   页面要在 Blob worker 里 import() 运行环境，还要 fetch 模型和 wasm，
   这些在 file:// 下全被 CORS 拦死。换成 127.0.0.1 之后浏览器行为和线上
   一样，HTML 响应同样带 CSP（放行 wasm-unsafe-eval 与 blob worker）。

   服务只绑回环地址，端口随机，进程退出就关；HTML 响应注入与线上等价的 CSP。 */
const { app, BrowserWindow, shell, Menu, dialog } = require("electron");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const http = require("http");

/* 每次启动生成一次性令牌：主框架入口用 query 携带，后续所有同源资源请求
   由主进程 webRequest 注入请求头。页面 JS 与外部本机进程都拿不到令牌。 */
const LAUNCH_TOKEN = crypto.randomBytes(24).toString("hex");

const ROOT = path.join(__dirname, "web");
const ROOT_REAL = (() => { try { return fs.realpathSync(ROOT); } catch (e) { return ROOT; } })();
const ENTRY = "/tools/upscale/";
/* 外链白名单与安卓端 openUrl 一致：只交给系统浏览器打开可信 https 域名，
   禁止页面借 window.open / 导航把任意地址送进 shell.openExternal */
const OPEN_HOSTS = ["github.com", "afdian.com", "wow-d9s.pages.dev", "wow-blog.app.workbuddy.host"];
function allowedExternal(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    /* 精确主机，与 Android 端一致；不放行任意子域 */
    return OPEN_HOSTS.some((host) => h === host);
  } catch (e) {
    return false;
  }
}
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".ort": "application/octet-stream",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mp4": "video/mp4"
};

function resolvePath(urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath.split("?")[0].split("#")[0]);
  } catch (e) {
    return null;
  }
  if (rel.endsWith("/")) rel += "index.html";
  const full = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ""));
  /* 防穿越：必须正好是 ROOT，或 ROOT 加分隔符开头的子路径。
     只比 startsWith(ROOT) 会被 web-evil 这类同前缀目录蒙过去 */
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
  return full;
}

function startServer() {
  return new Promise((resolve, reject) => {
    let localHost = "";
    const server = http.createServer((req, res) => {
      /* Host 必须精确等于绑定回环地址与随机端口，挡住 DNS rebinding：
         恶意网页把域名解析到 127.0.0.1 后若不带正确 Host，请求直接 403 */
      if (!localHost || req.headers.host !== localHost) {
        res.writeHead(403).end("forbidden host");
        return;
      }
      let u;
      try {
        u = new URL(req.url || "/", "http://" + localHost);
      } catch (e) {
        res.writeHead(403).end("bad request");
        return;
      }
      const qToken = u.searchParams.get("__wowt");
      const headerToken = req.headers["x-wow-local-token"];
      /* 仅入口导航允许用 query 带令牌；其余请求必须带 webRequest 注入的头 */
      const tokenOk = (qToken === LAUNCH_TOKEN && u.pathname === ENTRY)
          || headerToken === LAUNCH_TOKEN;
      if (!tokenOk) {
        res.writeHead(403).end("forbidden token");
        return;
      }
      const origin = req.headers.origin;
      if (origin && origin !== "http://" + localHost) {
        res.writeHead(403).end("forbidden origin");
        return;
      }
      const referer = req.headers.referer;
      if (referer && !referer.startsWith("http://" + localHost + "/")) {
        res.writeHead(403).end("forbidden referer");
        return;
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        res.writeHead(403).end("forbidden fetch-site");
        return;
      }
      const file = resolvePath(req.url || "/");
      if (!file) { res.writeHead(403).end("forbidden"); return; }
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) { res.writeHead(404).end("not found"); return; }
        /* 纯字符串边界挡不住目录内软链：realpath 解析后仍须落在 web 根内 */
        fs.realpath(file, (rpErr, real) => {
          if (rpErr || (real !== ROOT_REAL && !real.startsWith(ROOT_REAL + path.sep))) {
            res.writeHead(403).end("forbidden symlink");
            return;
          }
          const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
          const headers = {
            "Content-Type": type,
            "Content-Length": st.size,
            "Cache-Control": "no-cache",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-Frame-Options": "DENY"
          };
          if (type.startsWith("text/html")) {
            /* 页面为单文件内联脚本，除 inline 外与线上 CSP 等价 */
            headers["Content-Security-Policy"] = [
              "default-src 'self'",
              "script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob:",
              "font-src 'self' data:",
              "connect-src 'self' blob: data:",
              "worker-src 'self' blob:",
              "object-src 'none'",
              "base-uri 'self'",
              "form-action 'self'",
              "frame-ancestors 'none'"
            ].join("; ");
          }
          res.writeHead(200, headers);
          fs.createReadStream(file).on("error", () => {
            /* 文件在读取途中被移走时，别让流的 error 冒泡崩掉 Electron 主进程 */
            if (!res.headersSent) res.writeHead(500).end("read error");
            else res.destroy();
          }).pipe(res);
        });
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      localHost = "127.0.0.1:" + server.address().port;
      resolve(server);
    });
  });
}

let win = null;
let server = null;

function createWindow(port) {
  win = new BrowserWindow({
    width: 1180,
    height: 900,
    minWidth: 900,
    minHeight: 640,
    title: "Wow 画质提升",
    backgroundColor: "#12121a",
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false
    }
  });

  /* 只放行本地回环服务，其余仅白名单 https 丢给系统浏览器 */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return { action: "allow" };
    if (allowedExternal(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  /* setWindowOpenHandler 只管 window.open，主框架导航要单独拦：
     否则页面被导航到外站后会脱离本地 CSP，仍处于同源上下文 */
  win.webContents.on("will-navigate", (event, url) => {
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return;
    event.preventDefault();
    if (allowedExternal(url)) shell.openExternal(url);
  });

  /* 为发往本地服务的全部请求注入一次性令牌（主框架、fetch、wasm、blob worker 均覆盖），
     页面脚本读不到该头，外部本机进程也无法自行构造合法请求 */
  win.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: [`http://127.0.0.1:${port}/*`] },
    (details, callback) => {
      const headers = Object.assign({}, details.requestHeaders);
      headers["X-Wow-Local-Token"] = LAUNCH_TOKEN;
      callback({ requestHeaders: headers });
    }
  );

  /* 下载落到系统下载目录，完了告诉一声存在哪 */
  win.webContents.session.on("will-download", (event, item) => {
    item.once("done", (e, state) => {
      if (state === "completed") {
        dialog.showMessageBox(win, {
          type: "info",
          title: "已保存",
          message: "图片已保存",
          detail: item.getSavePath()
        });
      }
    });
  });

  win.loadURL(`http://127.0.0.1:${port}${ENTRY}?__wowt=${LAUNCH_TOKEN}`);
  win.on("closed", () => { win = null; });
}

app.whenReady().then(async () => {
  if (!fs.existsSync(path.join(ROOT, "tools", "upscale", "index.html"))) {
    dialog.showErrorBox("安装不完整", "找不到 web/tools/upscale/index.html，请重新解压整个文件夹。");
    app.quit();
    return;
  }
  Menu.setApplicationMenu(null);
  try {
    server = await startServer();
    createWindow(server.address().port);
  } catch (e) {
    dialog.showErrorBox("启动失败", String((e && e.message) || e));
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (server) server.close();
  app.quit();
});
