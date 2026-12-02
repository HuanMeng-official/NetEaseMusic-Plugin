// 网易云音乐 API 客户端：统一封装 weapi / eapi 请求、Cookie 加密持久化、响应 Set-Cookie 自动合并与错误映射。
import crypto from "node:crypto";
import { PluginError } from "dreamisle-plugin-sdk";
import { eapiEncrypt, weapiEncrypt } from "./crypto.js";

const COOKIE_SECRET_KEY = "netease_cookie_jar";
const DEVICE_STORAGE_KEY = "netease_device_meta";
const PROFILE_STORAGE_KEY = "netease_profile_cache";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function parseCookieString(raw) {
  const map = {};
  if (typeof raw !== "string") return map;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (
      lower === "path" ||
      lower === "domain" ||
      lower === "expires" ||
      lower === "max-age" ||
      lower === "samesite" ||
      lower === "secure" ||
      lower === "httponly"
    ) {
      continue;
    }
    map[key] = val;
  }
  return map;
}

export function extractSetCookies(setCookieList) {
  const out = {};
  if (!Array.isArray(setCookieList)) return out;
  for (const line of setCookieList) {
    if (typeof line !== "string") continue;
    const first = line.split(";")[0] || "";
    const idx = first.indexOf("=");
    if (idx <= 0) continue;
    const key = first.slice(0, idx).trim();
    const val = first.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function createNeteaseClient(ctx) {
  let cachedCookies = null;
  let deviceMeta = null;

  async function ensureDeviceMeta() {
    if (deviceMeta) return deviceMeta;
    const stored = await ctx.storage.get(DEVICE_STORAGE_KEY);
    if (
      stored &&
      typeof stored.nmtid === "string" &&
      typeof stored.deviceId === "string"
    ) {
      deviceMeta = stored;
      return deviceMeta;
    }
    deviceMeta = {
      nmtid: crypto.randomBytes(16).toString("hex"),
      deviceId: crypto.randomBytes(16).toString("hex").toUpperCase(),
    };
    await ctx.storage.set(DEVICE_STORAGE_KEY, deviceMeta);
    return deviceMeta;
  }

  async function getCookieMap() {
    if (cachedCookies) return { ...cachedCookies };
    const raw = await ctx.secrets.get(COOKIE_SECRET_KEY);
    if (!raw) {
      cachedCookies = {};
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      cachedCookies = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      cachedCookies = parseCookieString(raw);
    }
    return { ...cachedCookies };
  }

  async function saveCookieMap(nextMap) {
    const cleaned = {};
    for (const [k, v] of Object.entries(nextMap || {})) {
      if (k && typeof v === "string" && v.length > 0) cleaned[k] = v;
    }
    cachedCookies = cleaned;
    if (Object.keys(cleaned).length === 0) {
      await ctx.secrets.delete(COOKIE_SECRET_KEY);
    } else {
      await ctx.secrets.set(COOKIE_SECRET_KEY, JSON.stringify(cleaned));
    }
  }

  async function mergeCookies(incoming) {
    if (!incoming || Object.keys(incoming).length === 0) return;
    const current = await getCookieMap();
    let changed = false;
    for (const [k, v] of Object.entries(incoming)) {
      if (k && typeof v === "string" && current[k] !== v) {
        current[k] = v;
        changed = true;
      }
    }
    if (changed) await saveCookieMap(current);
  }

  async function clearAuth() {
    cachedCookies = {};
    await ctx.secrets.delete(COOKIE_SECRET_KEY);
    await ctx.storage.delete(PROFILE_STORAGE_KEY);
  }

  async function hasSession() {
    const cookies = await getCookieMap();
    return Boolean(cookies.MUSIC_U);
  }

  async function buildCookieHeader(extra = {}) {
    const device = await ensureDeviceMeta();
    const stored = await getCookieMap();
    const merged = {
      os: "pc",
      appver: "3.0.18.203152",
      NMTID: device.nmtid,
      ...stored,
      ...extra,
    };
    return Object.entries(merged)
      .filter(([, v]) => v !== undefined && v !== null && String(v).length > 0)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async function getCommonHeaders(extraHeaders = {}) {
    const cfg = (await ctx.config.getAll()) || {};
    const headers = {
      "User-Agent": USER_AGENT,
      Referer: "https://music.163.com/",
      "Content-Type": "application/x-www-form-urlencoded",
      ...extraHeaders,
    };
    if (typeof cfg.realIp === "string" && cfg.realIp.trim()) {
      headers["X-Real-IP"] = cfg.realIp.trim();
      headers["X-Forwarded-For"] = cfg.realIp.trim();
    }
    return headers;
  }

  async function weapiPost(
    pathname,
    data = {},
    { signal, saveSetCookies = false } = {},
  ) {
    const cookies = await getCookieMap();
    const csrfToken = cookies.__csrf || "";
    const payload = { ...data, csrf_token: csrfToken };
    const encrypted = weapiEncrypt(payload);
    const body = new URLSearchParams(encrypted).toString();
    const url = `https://music.163.com${pathname}${
      pathname.includes("?") ? "&" : "?"
    }csrf_token=${encodeURIComponent(csrfToken)}`;

    const reqHeaders = await getCommonHeaders({
      Cookie: await buildCookieHeader(),
    });
    let res;
    try {
      res = await ctx.http.fetch(url, {
        method: "POST",
        headers: reqHeaders,
        body,
        timeoutMs: 12000,
        signal,
      });
    } catch (err) {
      const retryable =
        !signal?.aborted &&
        (err?.code === "NETWORK_ERROR" || err?.code === "TIMEOUT");
      ctx.logger.warn(
        `网易云 weapi 请求失败 [${pathname}]: ${err?.code || "ERR"} ${err?.message || err}`,
      );
      if (!retryable) throw err;
      res = await ctx.http.fetch(url, {
        method: "POST",
        headers: reqHeaders,
        body,
        timeoutMs: 12000,
        signal,
      });
    }

    const receivedCookies = extractSetCookies(res.setCookies);
    if (saveSetCookies && Object.keys(receivedCookies).length > 0) {
      await mergeCookies(receivedCookies);
    }

    let json;
    try {
      json = await res.json();
    } catch (err) {
      throw new PluginError(
        "NETWORK_ERROR",
        `网易云返回非 JSON 响应 (HTTP ${res.status})`,
        {
          cause: err,
        },
      );
    }

    if (json?.code === 301) {
      throw new PluginError("AUTH_REQUIRED", "请先登录网易云音乐账号");
    }
    if (json?.code === -460 || json?.code === -462) {
      throw new PluginError(
        "RATE_LIMITED",
        json.message || "网易云风控拦截，请稍后再试",
      );
    }
    return { data: json, setCookies: receivedCookies };
  }

  async function eapiPost(apiPath, data = {}, { signal, timeoutMs = 10000 } = {}) {
    const device = await ensureDeviceMeta();
    const cookies = await getCookieMap();
    const headerObj = {
      osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
      deviceId: device.deviceId,
      appver: "3.0.18.203152",
      versioncode: "140",
      mobilename: "",
      buildver: String(Math.floor(Date.now() / 1000)),
      resolution: "1920x1080",
      __csrf: cookies.__csrf || "",
      os: "pc",
      channel: "",
      requestId: `${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`,
      ...(cookies.MUSIC_U ? { MUSIC_U: cookies.MUSIC_U } : {}),
    };

    const payload = {
      ...data,
      header: JSON.stringify(headerObj),
    };
    const encrypted = eapiEncrypt(apiPath, payload);
    const eapiUrlPath = apiPath.replace(/^\/api\//, "/eapi/");
    const primaryUrl = `https://interface3.music.163.com${eapiUrlPath}`;
    const fallbackUrl = `https://interface.music.163.com${eapiUrlPath}`;
    const body = new URLSearchParams(encrypted).toString();
    const primaryTimeout = Math.max(3000, Number(timeoutMs) || 10000);
    const fallbackTimeout = Math.max(3000, Math.min(primaryTimeout, 6000));

    const reqHeaders = await getCommonHeaders({
      Cookie: await buildCookieHeader(),
    });
    let res;
    try {
      res = await ctx.http.fetch(primaryUrl, {
        method: "POST",
        headers: reqHeaders,
        body,
        timeoutMs: primaryTimeout,
        signal,
      });
    } catch (err) {
      const retryable =
        !signal?.aborted &&
        (err?.code === "NETWORK_ERROR" || err?.code === "TIMEOUT");
      ctx.logger.warn(
        `网易云 eapi 主网关失败 [${apiPath}]: ${err?.code || "ERR"} ${err?.message || err}`,
      );
      if (!retryable) throw err;
      res = await ctx.http.fetch(fallbackUrl, {
        method: "POST",
        headers: reqHeaders,
        body,
        timeoutMs: fallbackTimeout,
        signal,
      });
    }

    let json;
    try {
      json = await res.json();
    } catch (err) {
      throw new PluginError(
        "NETWORK_ERROR",
        `网易云接口返回异常 (HTTP ${res.status})`,
        {
          cause: err,
        },
      );
    }
    if (json?.code === 301) {
      throw new PluginError("AUTH_REQUIRED", "请先登录网易云音乐账号");
    }
    if (json?.code === -460 || json?.code === -462) {
      throw new PluginError(
        "RATE_LIMITED",
        json.message || "网易云请求受限，请稍后重试",
      );
    }
    return json;
  }

  async function fetchAccountProfile({ forceRefresh = false, signal } = {}) {
    if (!(await hasSession())) return null;
    if (!forceRefresh) {
      const cached = await ctx.storage.get(PROFILE_STORAGE_KEY);
      if (cached && cached.userId) return cached;
    }

    const { data } = await weapiPost(
      "/weapi/w/nuser/account/get",
      {},
      { signal },
    );
    const profile = data?.profile;
    const account = data?.account;
    if (!profile || !account || account.anonimousUser) {
      return null;
    }

    const vipType = Number(profile.vipType || account.vipType || 0);
    const normalized = {
      userId: String(profile.userId || account.id),
      nickname: profile.nickname || "网易云用户",
      avatarUrl: upgradeHttps(profile.avatarUrl),
      vipType,
      badge: vipType >= 11 ? "黑胶VIP" : vipType > 0 ? "VIP" : undefined,
    };
    await ctx.storage.set(PROFILE_STORAGE_KEY, normalized);
    return normalized;
  }

  return {
    getCookieMap,
    saveCookieMap,
    mergeCookies,
    clearAuth,
    hasSession,
    weapiPost,
    eapiPost,
    fetchAccountProfile,
  };
}

export function upgradeHttps(url) {
  if (typeof url !== "string" || !url) return null;
  if (url.startsWith("http://")) return `https://${url.slice(7)}`;
  return url;
}
