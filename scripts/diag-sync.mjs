#!/usr/bin/env node
/* ══════════════════════════════════════════════════════════════
   异常上报 → GitHub Issue 同步脚本（GitHub Actions 定时运行）
   ──────────────────────────────────────────────────────────────
   1. 从云服务数据面拉取 synced_at 为空的 diag_reports 行；
   2. 按指纹（level|tag|msg 的 md5 前 16 位）去重：
      · 没有对应 Issue → 新建（带 app-diag 标签）；
      · 已有且打开 → 超过 12 小时才补一条评论，避免刷屏；
      · 已有但已关闭 → 仅当上报版本高于关闭基线时才重新打开；基线优先取议题正文/评论里的
        <!-- diag-fixed-vc:N -->（关闭时标注的修复版本），没有才回退首次上报版本（已修问题不被积压旧行顶开）；
   3. 处理完把行标为 synced_at；标记失败下次重跑，去重保证不重复开单。
   环境变量：GITHUB_TOKEN / GITHUB_REPOSITORY / DIAG_API / DIAG_KEY
   ══════════════════════════════════════════════════════════════ */
import { createHash } from "node:crypto";

const API = (process.env.DIAG_API || "https://wow-blog.app.workbuddy.host/.cloud/database/rest").replace(/\/+$/, "");
const KEY = process.env.DIAG_KEY || "";
const ORIGIN = "https://wow-blog.app.workbuddy.host";
const TOKEN = process.env.GITHUB_TOKEN || "";
const REPO = process.env.GITHUB_REPOSITORY || "";
const LABEL = "app-diag";
const FETCH_LIMIT = 20;
const MAX_NEW_ISSUES = 8;
const COMMENT_GAP_MS = 12 * 3600 * 1000;

if (!TOKEN || !REPO || !KEY) {
  console.error("缺少环境变量：GITHUB_TOKEN / GITHUB_REPOSITORY / DIAG_KEY");
  process.exit(2);
}

async function cloud(path, init = {}) {
  const r = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(20000),
    /* 云数据面地址固定，不跟随 3xx，避免把 x-wb-webapp-access-key 带到重定向目标 */
    redirect: "error",
    headers: {
      "x-wb-webapp-access-key": KEY,
      "Origin": ORIGIN,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
  });
  const txt = await r.text();
  if (!r.ok) {
    throw new Error(`云数据面 ${init.method || "GET"} ${path} -> HTTP ${r.status} ${txt.slice(0, 200)}`);
  }
  return txt ? JSON.parse(txt) : null;
}

async function gh(method, path, body) {
  const r = await fetch("https://api.github.com" + path, {
    method,
    signal: AbortSignal.timeout(20000),
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": `Bearer ${TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "wow-diag-sync",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch (e) { /* 非 JSON 响应 */ }
  return { ok: r.ok, status: r.status, data };
}

function sigOf(row) {
  let msg = String(row.msg || "");
  /* OOM 的报错里带本次分配字节数、剩余内存、堆上限，每次都不一样；
     不归一化的话同一类 OOM 每次都会算成新指纹、各开一条议题
     （议题 #7~#23 的 OutOfMemoryError 刷屏就是这么来的）。 */
  if (/OutOfMemoryError|Failed to allocate/i.test(msg)) {
    msg = msg.split("\n")[0].replace(/\d+/g, "#");
  }
  return createHash("md5").update(`${row.level}|${row.tag}|${msg}`).digest("hex").slice(0, 16);
}

function markerOf(sig) {
  return `<!-- diag-sig:${sig} -->`;
}

function findSig(body) {
  const m = /<!-- diag-sig:([0-9a-f]{16}) -->/.exec(String(body || ""));
  return m ? m[1] : "";
}

/* 议题正文里的「应用版本」行带 versionCode，用来判断重复上报是否来自更新的版本 */
function vcOf(body) {
  const m = /（vc(\d+)）/.exec(String(body || ""));
  return m ? Number(m[1]) : 0;
}

/* 上报版本号异常（非整数、0、超大值）时按 0 处理，避免单条脏数据
   凭 Number("999999999") 顶开已关闭议题；正常 versionCode 远小于 10000 */
function plausibleVc(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 10000 ? n : 0;
}

/* 已修议题的关闭基线：正文或评论里的 <!-- diag-fixed-vc:N --> 表示
   N 及以上版本已修复，只有 versionCode > N 的真实新复发才允许重开。
   没有标记时回退到议题正文首次上报的 versionCode。 */
async function fixedVcOf(issue) {
  let best = 0;
  const scan = (s) => {
    for (const m of String(s || "").matchAll(/<!--\s*diag-fixed-vc:(\d+)\s*-->/g)) {
      best = Math.max(best, Number(m[1]) || 0);
    }
  };
  scan(issue && issue.body);
  if (best > 0) return best;
  try {
    const c = await gh("GET", `/repos/${REPO}/issues/${issue.number}/comments?per_page=100`);
    if (c.ok && Array.isArray(c.data)) for (const item of c.data) {
      const b = String(item.body || "");
      /* 机器人「再次出现 / 问题再次出现」评论由客户端可控字段拼成，
         不能让它参与关闭基线判定，防止伪造 diag-fixed-vc 标记压住真实复发 */
      if (/^(再次出现|问题再次出现)[:：]/.test(b.trim())) continue;
      scan(b);
    }
  } catch (e) {
    /* 读不到评论时按老规则回退，不阻断主流程 */
  }
  return best;
}

/* 日志发生时间（Diag 固定 UTC+8 写「yyyy-MM-dd HH:mm:ss.SSS」）。
   补报的旧日志入库时间很新，但发生时间早于议题关闭/创建时间，
   不能拿它当「新版复现」去顶开或评论议题。 */
function reportTimeOf(row) {
  const s = String(row.ts || "").trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(s)) {
    const t = Date.parse(s.replace(" ", "T") + "+08:00");
    if (Number.isFinite(t)) return t;
  }
  const t = Date.parse(row.created_at || "");
  return Number.isFinite(t) ? t : 0;
}

function oneLine(s, max) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/* 上报内容来自客户端，可含 Markdown 围栏或 HTML 注释；
   不处理的话能闭合 ~~~text 代码块、伪造 diag-sig 标记或注入任意 Issue 正文 */
function safeFence(s) {
  return String(s || "")
      .replace(/(~{3,}|`{3,})/g, (m) => m.split("").join("\u200b"))
      .replace(/<!--/g, "< !--")
      .replace(/-->/g, "-- >")
      .replace(/<\/(details)>/gi, "< /$1>")
      .trim();
}

function safeCell(s, max) {
  /* 表格单元格同样会进 Issue 正文或评论：模型/版本等字段客户端可控，
     若只转管道符，仍可夹带 <!-- diag-sig:... --> 或 <!-- diag-fixed-vc:N -->
     污染去重签名与关闭基线，故与异常摘要一样统一中和围栏和 HTML 注释 */
  return safeFence(oneLine(s, max).replace(/\|/g, "\\|")) || "-";
}

function safeAtom(s, max) {
  return String(s == null ? "" : s).replace(/[^A-Za-z0-9_.\-]/g, "?").slice(0, max) || "?";
}

function buildBody(row, sig) {
  const msg = safeFence(row.msg);
  return [
    `### ${safeAtom(row.level, 12)} · ${safeAtom(row.tag, 32)}`,
    "",
    "| 项 | 值 |",
    "|---|---|",
    `| 应用版本 | ${safeCell(row.ver, 24)}（vc${safeAtom(row.vc, 8)}） |`,
    `| 发生时间 | ${safeCell(row.ts, 32)} |`,
    `| 机型 | ${safeCell(row.model, 64)} |`,
    `| 系统 | ${safeCell(row.os, 64)} |`,
    `| ColorOS | ${safeCell(row.cos, 64)} |`,
    `| 上报入库 | ${safeCell(row.created_at, 48)} |`,
    "",
    "<details><summary>异常摘要</summary>",
    "",
    "~~~text",
    msg,
    "~~~",
    "",
    "</details>",
    "",
    markerOf(sig),
  ].join("\n");
}

async function ensureLabel() {
  const r = await gh("POST", `/repos/${REPO}/labels`, {
    name: LABEL,
    color: "0e8a16",
    description: "画质提升应用自动上报的异常",
  });
  if (!r.ok && r.status !== 422) {
    console.warn(`创建标签失败（忽略）：HTTP ${r.status}`);
  }
}

async function loadIssues() {
  const map = new Map();
  for (let page = 1; page <= 5; page++) {
    const r = await gh(
      "GET",
      `/repos/${REPO}/issues?state=all&labels=${encodeURIComponent(LABEL)}&per_page=100&page=${page}&sort=created&direction=desc`
    );
    if (!r.ok || !Array.isArray(r.data)) {
      console.warn(`读取已有 Issue 失败：HTTP ${r.status}`);
      break;
    }
    for (const it of r.data) {
      if (it.pull_request) continue;
      const sig = findSig(it.body);
      if (!sig) continue;
      const prev = map.get(sig);
      if (!prev || (prev.state === "closed" && it.state === "open")) map.set(sig, it);
    }
    if (r.data.length < 100) break;
  }
  return map;
}

async function main() {
  const rows = await cloud(`/diag_reports?synced_at=is.null&order=id.asc&limit=${FETCH_LIMIT}`);
  if (!Array.isArray(rows) || rows.length === 0) {
    console.log("没有待同步的异常上报");
    return;
  }
  console.log(`待同步 ${rows.length} 条`);
  await ensureLabel();
  const existing = await loadIssues();
  const doneIds = [];
  let created = 0, commented = 0, skipped = 0;

  for (const row of rows) {
    const sig = sigOf(row);
    const it = existing.get(sig);
    try {
      if (it) {
        if (it.state === "open") {
          const age = Date.now() - Date.parse(it.updated_at || 0);
          const newerThanIssue = reportTimeOf(row) > Date.parse(it.created_at || 0);
          if (age > COMMENT_GAP_MS && newerThanIssue) {
            const c = await gh("POST", `/repos/${REPO}/issues/${it.number}/comments`, {
              body: `再次出现：${safeCell(row.ver, 24)}（vc${safeAtom(row.vc, 8)}）· ${safeCell(row.model, 64)} · ${safeCell(row.created_at || row.ts, 48)}`,
            });
            if (c.ok) {
              commented++;
              it.updated_at = new Date().toISOString();
              doneIds.push(row.id);
            } else {
              /* 评论失败不能标记已同步，否则这条上报会永久丢失 */
              console.warn(`评论 Issue #${it.number} 失败：HTTP ${c.status}`);
            }
          } else {
            skipped++;
            doneIds.push(row.id);
          }
        } else if (plausibleVc(row.vc) > (await fixedVcOf(it) || vcOf(it.body))
            && reportTimeOf(row) > Date.parse(it.closed_at || it.created_at || 0)) {
          const o = await gh("PATCH", `/repos/${REPO}/issues/${it.number}`, { state: "open" });
          if (!o.ok) {
            console.warn(`重开 Issue #${it.number} 失败：HTTP ${o.status}`);
            continue;
          }
          const c = await gh("POST", `/repos/${REPO}/issues/${it.number}/comments`, {
            body: `问题再次出现：${safeCell(row.ver, 24)}（vc${safeAtom(row.vc, 8)}）· ${safeCell(row.model, 64)} · ${safeCell(row.created_at || row.ts, 48)}`,
          });
          if (!c.ok) {
            /* 议题已重开，不标已同步，下轮补上评论（PATCH 幂等） */
            console.warn(`重开后评论 Issue #${it.number} 失败：HTTP ${c.status}`);
            continue;
          }
          it.state = "open";
          it.updated_at = new Date().toISOString();
          commented++;
          doneIds.push(row.id);
        } else {
          /* 已关闭议题对应的同版本（或更旧版本）上报：视为已修问题在旧包上的残留，
             只标记已同步，不再重开议题，避免旧版本用户反复把已关闭议题顶开 */
          skipped++;
          doneIds.push(row.id);
        }
        continue;
      }
      if (created >= MAX_NEW_ISSUES) {
        skipped++;
        continue;
      }
      const titleMsg = safeFence(safeCell(row.msg, 48)).replace(/[`~<>#]/g, "");
      const title = `[应用异常] ${safeAtom(row.level, 12)} · ${safeAtom(row.tag, 32)} · ${titleMsg}`;
      const r = await gh("POST", `/repos/${REPO}/issues`, {
        title,
        body: buildBody(row, sig),
        labels: [LABEL],
      });
      if (!r.ok) {
        console.warn(`新建 Issue 失败：HTTP ${r.status} ${(r.data && r.data.message) || ""}`);
        continue;
      }
      existing.set(sig, r.data);
      created++;
      doneIds.push(row.id);
    } catch (e) {
      console.warn(`处理上报 #${row.id} 失败：${e && e.message ? e.message : e}`);
    }
  }

  const ids = doneIds.map((id) => Number(id)).filter(Number.isFinite);
  if (ids.length) {
    await cloud(`/diag_reports?id=in.(${ids.join(",")})`, {
      method: "PATCH",
      headers: { "Prefer": "return=minimal" },
      body: JSON.stringify({ synced_at: new Date().toISOString() }),
    });
  }
  console.log(`完成：新建 ${created}，更新/评论 ${commented}，跳过 ${skipped}，标记已同步 ${doneIds.length}`);
}

main().catch((e) => {
  console.error("同步失败：", e && e.stack ? e.stack : e);
  process.exit(1);
});
