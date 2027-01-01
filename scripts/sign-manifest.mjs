#!/usr/bin/env node
/* 清单签名与验签工具：RSA-3072 / SHA256withRSA。
   Android 26+ 原生 java.security.Signature("SHA256withRSA") 可直接验证，
   不需要额外依赖，也不依赖 Node 20 才有而旧 Android 没有的算法。

   用法：
     node scripts/sign-manifest.mjs keygen [私钥路径]
         生成密钥对；私钥写入本机（默认 ~/.wow-upscale-manifest.key，chmod 600，绝不入库），
         公钥写入 docs/manifest-public-key.json。
     node scripts/sign-manifest.mjs sign <文件> [私钥路径]
         对文件原始字节签名，输出 <文件>.sig（单行 base64）。
     node scripts/sign-manifest.mjs verify <文件> [签名文件]
         用 docs/manifest-public-key.json 验签，退出码 0 通过、1 失败。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBJSON = path.join(ROOT, "docs", "manifest-public-key.json");
const DEFAULT_KEY = process.env.MANIFEST_SIGN_KEY
  || path.join(os.homedir(), ".wow-upscale-manifest.key");
const ALGO = "RSA-3072 / SHA256withRSA";

function loadPublic() {
  const j = JSON.parse(fs.readFileSync(PUBJSON, "utf8"));
  return createPublicKey({
    key: Buffer.from(j.spkiBase64, "base64"),
    format: "der", type: "spki",
  });
}

const [cmd, arg, arg2] = process.argv.slice(2);
if (cmd === "keygen") {
  const keyPath = arg || DEFAULT_KEY;
  if (fs.existsSync(keyPath)) throw new Error("私钥已存在，拒绝覆盖: " + keyPath);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
  const b64 = publicKey.toString("base64");
  const j = {
    note: "更新清单与 docs/asset-hashes.json 的验签公钥（SPKI DER base64）。客户端内置同一份公钥；私钥只在本机，绝不入库。线上清单尚未附带 .sig 时客户端保持兼容，附带后该源验签不通过即拒收；app 安装另有官方签名证书固定兜底。",
    algorithm: ALGO,
    spkiBase64: b64,
    spkiSha256: createHash("sha256").update(publicKey).digest("hex"),
  };
  fs.writeFileSync(PUBJSON, JSON.stringify(j, null, 2) + "\n");
  console.log("私钥:", keyPath, "公钥:", PUBJSON, "指纹:", j.spkiSha256);
} else if (cmd === "sign") {
  if (!arg) throw new Error("用法: sign <文件> [私钥路径]");
  const priv = createPrivateKey(fs.readFileSync(arg2 || DEFAULT_KEY, "utf8"));
  const sig = sign("sha256", fs.readFileSync(arg), priv).toString("base64") + "\n";
  fs.writeFileSync(arg + ".sig", sig);
  console.log("已签名:", arg + ".sig");
} else if (cmd === "verify") {
  if (!arg) throw new Error("用法: verify <文件> [签名文件]");
  const sigPath = arg2 || arg + ".sig";
  const ok = verify("sha256", fs.readFileSync(arg), loadPublic(),
    Buffer.from(fs.readFileSync(sigPath, "utf8").trim(), "base64"));
  if (!ok) {
    console.error("验签失败:", arg);
    process.exit(1);
  }
  console.log("验签通过:", arg);
} else {
  console.error("用法: keygen | sign <文件> | verify <文件>");
  process.exit(2);
}
