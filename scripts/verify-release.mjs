#!/usr/bin/env node
/* 官方发布页哈希交叉验证：把「本地正式包 / GitHub Release / 站点清单 / 主域 / 镜像域」
   的 versionCode、versionName、size、SHA-256 与官方签名证书固定指纹串起来核对，
   任一处不一致即退出 1，避免发版时只更新了一半。

   用法：
     node scripts/verify-release.mjs                    # 联网核对线上四处
     node scripts/verify-release.mjs --apk <path.apk>   # 再加本地 APK 的摘要、版本与签名证书
     node scripts/verify-release.mjs --offline --apk <path.apk>  # 仅核对本地包与固定证书
   GitHub API 读取公开仓库，可选环境变量 GH_TOKEN 提高限额。 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "JM508/Improvedimagequality";
const SITE_MANIFEST = "https://raw.githubusercontent.com/JM508/wow/main/static/dl/upscale.json";
const LIVE = [
  ["主域", "https://wow-d9s.pages.dev/dl/upscale.json?sharecode=K5FOLVJHQR"],
  ["镜像域", "https://wow-blog.app.workbuddy.host/dl/upscale.json?sharecode=K5FOLVJHQR"],
];
const argv = process.argv.slice(2);
const offline = argv.includes("--offline");
const apkIdx = argv.indexOf("--apk");
const apkPath = apkIdx >= 0 ? argv[apkIdx + 1] : null;
const signing = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "signing.json"), "utf8"));
const expectedCert = signing.certSha256.toLowerCase();
let bad = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  if (!cond) bad++;
}
function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function androidTool(name) {
  const dirs = fs.readdirSync("/opt/android-sdk/build-tools").sort();
  return path.join("/opt/android-sdk/build-tools", dirs[dirs.length - 1], name);
}
async function getJson(url) {
  const headers = {};
  if (url.includes("api.github.com") && process.env.GH_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  }
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

/* 本地正式包：摘要、包内版本与签名证书固定指纹 */
if (apkPath) {
  const apk = path.resolve(apkPath);
  if (!fs.existsSync(apk)) throw new Error("APK 不存在: " + apk);
  const sha = sha256File(apk);
  console.log(`本地 APK: ${apk} (${fs.statSync(apk).size} B, sha256=${sha})`);
  const badging = execFileSync(androidTool("aapt"), ["dump", "badging", apk], { encoding: "utf8" });
  const vc = /versionCode='(\d+)'/.exec(badging)?.[1] || "";
  const vn = /versionName='([^']+)'/.exec(badging)?.[1] || "";
  const certOut = execFileSync(androidTool("apksigner"), ["verify", "--print-certs", apk],
    { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  const cert = (/Signer #1 certificate SHA-256 digest:\s*([0-9a-fA-F]{64})/.exec(certOut)?.[1] || "").toLowerCase();
  check("本地 APK 签名证书匹配 docs/signing.json", cert === expectedCert, cert);
  globalThis.__local = { sha, size: fs.statSync(apk).size, versionCode: Number(vc), versionName: vn, cert };
}

if (!offline) {
  const rel = await getJson(`https://api.github.com/repos/${REPO}/releases/latest`);
  const asset = (rel.assets || []).find((a) => a.name.endsWith(".apk"));
  if (!asset) throw new Error("Latest Release 没有 APK 附件");
  const relSha = (asset.digest || "").replace(/^sha256:/i, "").toLowerCase();
  const site = await getJson(SITE_MANIFEST);
  console.log(`Release: ${rel.tag_name} / ${rel.name} — ${asset.name} (${asset.size} B, sha256=${relSha})`);
  console.log(`站点清单: vc${site.versionCode} / ${site.versionName} — ${site.size} B, sha256=${site.sha256}`);
  check("Release 附件 SHA-256 = 站点清单 SHA-256", relSha === site.sha256.toLowerCase(), relSha);
  check("Release 附件大小 = 站点清单 size", asset.size === site.size, String(asset.size));
  check("Release tag 与清单版本一致", rel.tag_name.replace(/^v/, "") === site.versionName, rel.tag_name);
  check("Release ghUrl 指向同一 tag 的 APK",
    site.ghUrl === `https://github.com/${REPO}/releases/download/${rel.tag_name}/${asset.name}`, site.ghUrl);

  for (const [label, url] of LIVE) {
    try {
      const m = await getJson(url);
      check(`${label}清单 SHA-256 = 站点清单`, String(m.sha256).toLowerCase() === site.sha256.toLowerCase(),
        `${m.versionCode}/${m.versionName} ${String(m.sha256).slice(0, 12)}`);
      check(`${label}清单版本 = 站点清单`,
        m.versionCode === site.versionCode && m.versionName === site.versionName,
        `${m.versionCode}/${m.versionName}`);
    } catch (e) {
      check(`${label}清单可达`, false, e.message);
    }
  }
  if (globalThis.__local) {
    const L = globalThis.__local;
    check("本地 APK SHA-256 = Release 附件", L.sha === relSha, L.sha);
    check("本地 APK versionCode = 站点清单", L.versionCode === site.versionCode, String(L.versionCode));
  }
}

if (bad) {
  console.error(`交叉验证失败：${bad} 项不一致`);
  process.exit(1);
}
console.log(offline ? "离线交叉验证通过" : "线上交叉验证通过");
