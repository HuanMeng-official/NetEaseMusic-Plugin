// 网易云音乐 weapi / eapi 加密实现（纯 Node node:crypto + BigInt，零外部依赖，兼容 Node 22 OpenSSL 3）。
import crypto from "node:crypto";

const IV = Buffer.from("0102030405060708");
const PRESET_KEY = Buffer.from("0CoJUm6Qyw8W8jud");
const EAPI_KEY = Buffer.from("e82ckenh8dichen8");
const BASE62 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// 网易云 Web 端 1024-bit RSA 公钥模数（e = 65537）
const RSA_MODULUS = BigInt(
  "0x00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725" +
    "152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312" +
    "ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424" +
    "d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7",
);
const RSA_EXPONENT = 0x10001n;

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function aesEncrypt(buffer, mode, key, iv, format) {
  const cipher = crypto.createCipheriv(mode, key, iv);
  return Buffer.concat([cipher.update(buffer), cipher.final()]).toString(
    format,
  );
}

function rsaEncryptRaw(buffer) {
  const hex = buffer.toString("hex");
  const m = hex ? BigInt("0x" + hex) : 0n;
  return modPow(m, RSA_EXPONENT, RSA_MODULUS).toString(16).padStart(256, "0");
}

export function weapiEncrypt(object) {
  const text = JSON.stringify(object);
  const rand = crypto.randomBytes(16);
  const secretKey = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) {
    secretKey[i] = BASE62.charCodeAt(rand[i] % 62);
  }

  const first = aesEncrypt(
    Buffer.from(text, "utf8"),
    "aes-128-cbc",
    PRESET_KEY,
    IV,
    "base64",
  );
  const params = aesEncrypt(
    Buffer.from(first, "utf8"),
    "aes-128-cbc",
    secretKey,
    IV,
    "base64",
  );
  const reversedKey = Buffer.from(secretKey).reverse();
  const encSecKey = rsaEncryptRaw(reversedKey);
  return { params, encSecKey };
}

export function eapiEncrypt(apiPath, object) {
  const text = typeof object === "string" ? object : JSON.stringify(object);
  const message = `nobody${apiPath}use${text}md5forencrypt`;
  const digest = crypto.createHash("md5").update(message).digest("hex");
  const payload = `${apiPath}-36cd479b6b5-${text}-36cd479b6b5-${digest}`;
  const params = aesEncrypt(
    Buffer.from(payload, "utf8"),
    "aes-128-ecb",
    EAPI_KEY,
    Buffer.alloc(0),
    "hex",
  ).toUpperCase();
  return { params };
}
