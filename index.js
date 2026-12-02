import { definePlugin, parseTrackUri, PluginError } from "dreamisle-plugin-sdk";
import {
  createNeteaseClient,
  parseCookieString,
  upgradeHttps,
} from "./src/api.js";
import { encodeQrSvgDataUrl } from "./src/qrcode.js";
import { parseNeteaseKlyric, parseNeteaseYrc } from "./src/yrc.js";

const VALID_LEVELS = new Set([
  "standard",
  "higher",
  "exhigh",
  "lossless",
  "hires",
  "jyeffect",
  "sky",
  "jymaster",
]);

const FALLBACK_QUALITY_MAP = {
  standard: "standard",
  high: "exhigh",
  lossless: "lossless",
  hires: "hires",
};

let ctx = null;
let api = null;
let unsubscribeConfig = null;

const PLACEHOLDER_PIC_IDS = ["5639395138885805", "109951162868128395"];
const PLAYLIST_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_PLAYLIST_CACHE = 20;
const SONG_DETAIL_BATCH_SIZE = 200;
const DRAWER_SECTION_ID = "netease-playlists";
const DRAWER_DAILY_ID = "__daily__";
const DRAWER_FM_ID = "__fm__";
const AUTO_SKIP_CODES = new Set(["VIP_REQUIRED", "GEO_BLOCKED", "NOT_FOUND"]);
const MAX_CONSECUTIVE_SKIPS = 5;
const SKIP_WINDOW_MS = 15000;

const playlistDetailCache = new Map();
let cachedDrawerPlaylists = [];
let activeDrawerItemId = null;
let likedIdsCache = { userId: null, ids: new Set(), fetchedAt: 0 };
let lastDetailContext = null; // { kind: 'comments' | 'simi', songId, track, tracks? }
let skipGuard = { count: 0, windowStart: 0, lastUri: "" };
let fmRefillInFlight = false;

function isPrivilegePlayable(rawSong, privilege, { allowVipTrial }) {
  if (!rawSong) return false;
  if (privilege) {
    if (Number(privilege.st) < 0) return false;
    const pl = Number(privilege.pl || 0);
    const fl = Number(privilege.fl || 0);
    if (pl <= 0 && fl <= 0) {
      const fee = Number(privilege.fee ?? rawSong.fee ?? 0);
      if (fee === 4) return false;
      if (fee === 1 && !allowVipTrial) return false;
      if (fee === 0 && Number(privilege.st) < 0) return false;
    }
  }
  return true;
}

function buildPrivilegeMap(privileges) {
  const map = new Map();
  if (!Array.isArray(privileges)) return map;
  for (const p of privileges) {
    if (p && p.id != null) map.set(String(p.id), p);
  }
  return map;
}

async function getPlayabilityConfig() {
  const cfg = (await ctx?.config?.getAll()) || {};
  return {
    filterUnplayable: cfg.filterUnplayable === true,
    allowVipTrial: cfg.allowVipTrial !== false,
  };
}

function inferBitsPerSample(level, type) {
  const lv = String(level || "").toLowerCase();
  if (lv === "hires" || lv === "jymaster" || lv === "sky") return 24;
  if (lv === "lossless" || String(type || "").toLowerCase() === "flac") {
    return 16;
  }
  return undefined;
}

function normalizeNeteasePicUrl(rawUrl, size = 640) {
  const url = upgradeHttps(rawUrl);
  if (!url) return null;
  if (PLACEHOLDER_PIC_IDS.some((id) => url.includes(id))) return null;
  if (url.includes("126.net/") && !url.includes("?")) {
    return `${url}?param=${size}y${size}&imageView=1&type=jpg`;
  }
  return url;
}

function mapSongToTrack(raw, fallbackArtworkUrl = null) {
  if (!raw || raw.id == null) return null;
  const safeFallback =
    typeof fallbackArtworkUrl === "string" ? fallbackArtworkUrl : null;
  const artists = Array.isArray(raw.ar)
    ? raw.ar
    : Array.isArray(raw.artists)
      ? raw.artists
      : [];
  const artistName =
    artists
      .map((a) => a?.name)
      .filter(Boolean)
      .join(" / ") || "未知歌手";
  const albumObj = raw.al || raw.album || null;
  const durationMs = Number(raw.dt ?? raw.duration ?? 0);
  const rawPic =
    albumObj?.picUrl || raw.picUrl || raw.pc?.cover || safeFallback || null;
  const artworkUrl = normalizeNeteasePicUrl(rawPic, 640);

  return {
    id: String(raw.id),
    title: String(raw.name || raw.id),
    artist: artistName,
    album: albumObj?.name ? String(albumObj.name) : null,
    duration: durationMs > 0 ? Math.round(durationMs / 1000) : null,
    trackNo: Number.isInteger(raw.no) && raw.no > 0 ? raw.no : null,
    artworkUrl,
    extra: {
      fee: Number(raw.fee || 0),
      albumId: albumObj?.id ? String(albumObj.id) : null,
    },
  };
}

function mapAlbum(raw) {
  if (!raw || raw.id == null) return null;
  const artistName =
    raw.artist?.name ||
    (Array.isArray(raw.artists)
      ? raw.artists
          .map((a) => a?.name)
          .filter(Boolean)
          .join(" / ")
      : "") ||
    "未知歌手";
  const publishTime = Number(raw.publishTime || 0);
  const year = publishTime > 0 ? new Date(publishTime).getFullYear() : null;

  return {
    id: String(raw.id),
    title: String(raw.name || raw.id),
    artist: artistName,
    year: year && year > 1900 && year < 2200 ? year : null,
    artworkUrl: normalizeNeteasePicUrl(
      raw.picUrl || raw.blurPicUrl || null,
      400,
    ),
    trackCount: Number.isInteger(raw.size) ? raw.size : null,
    description:
      typeof raw.description === "string"
        ? raw.description.slice(0, 300)
        : null,
  };
}

function mapPlaylist(raw) {
  if (!raw || raw.id == null) return null;
  return {
    id: String(raw.id),
    title: String(raw.name || raw.id),
    creator: raw.creator?.nickname ? String(raw.creator.nickname) : null,
    artworkUrl: normalizeNeteasePicUrl(
      raw.coverImgUrl || raw.picUrl || null,
      400,
    ),
    trackCount: Number.isInteger(raw.trackCount) ? raw.trackCount : null,
    description:
      typeof raw.description === "string"
        ? raw.description.slice(0, 300)
        : null,
  };
}

function mimeFromType(type) {
  const lower = String(type || "").toLowerCase();
  if (lower === "flac") return "audio/flac";
  if (lower === "m4a" || lower === "aac") return "audio/mp4";
  if (lower === "ogg") return "audio/ogg";
  if (lower === "wav") return "audio/wav";
  return "audio/mpeg";
}

function normalizeMatchText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s\-_()（）[\]【】'"`·.,!?]+/g, "");
}

async function fetchSongDetailsWithPrivileges(ids, signal) {
  if (!ids.length) return { songs: [], privilegeById: new Map() };
  const songs = [];
  const privilegeById = new Map();
  for (let i = 0; i < ids.length; i += SONG_DETAIL_BATCH_SIZE) {
    const batch = ids.slice(i, i + SONG_DETAIL_BATCH_SIZE);
    const c = JSON.stringify(batch.map((id) => ({ id: Number(id) })));
    const { data } = await api.weapiPost(
      "/weapi/v3/song/detail",
      { c },
      { signal },
    );
    if (Array.isArray(data?.songs)) songs.push(...data.songs);
    for (const [k, v] of buildPrivilegeMap(data?.privileges)) {
      privilegeById.set(k, v);
    }
  }
  return { songs, privilegeById };
}

async function fetchSongDetailsByIds(ids, signal) {
  const { songs } = await fetchSongDetailsWithPrivileges(ids, signal);
  return songs.map((s) => mapSongToTrack(s)).filter(Boolean);
}

async function findBestNeteaseTrack(
  query,
  signal,
  { requireArtwork = false } = {},
) {
  const title = String(query?.title || "").trim();
  if (!title) return null;
  const artist = String(query?.artist || "").trim();
  const searchStr =
    artist && artist !== "Unknown" && artist !== "未知歌手"
      ? `${title} ${artist}`
      : title;

  const data = await api.eapiPost(
    "/api/cloudsearch/pc",
    { s: searchStr, type: 1, limit: 8, offset: 0, total: false },
    { signal },
  );
  let candidates = (Array.isArray(data?.result?.songs) ? data.result.songs : [])
    .map((s) => mapSongToTrack(s))
    .filter(Boolean);
  if (requireArtwork) {
    candidates = candidates.filter((c) => Boolean(c.artworkUrl));
  }
  if (candidates.length === 0) return null;

  const wantTitle = normalizeMatchText(title);
  const wantArtist = normalizeMatchText(artist);
  const wantDur = Number.isFinite(query?.duration) ? query.duration : null;

  let best = candidates[0];
  let bestScore = -1;
  for (const c of candidates) {
    let score = 0;
    const cTitle = normalizeMatchText(c.title);
    const cArtist = normalizeMatchText(c.artist);
    if (cTitle === wantTitle) score += 50;
    else if (cTitle.includes(wantTitle) || wantTitle.includes(cTitle)) {
      score += 25;
    }
    if (
      wantArtist &&
      (cArtist.includes(wantArtist) || wantArtist.includes(cArtist))
    ) {
      score += 30;
    }
    if (wantDur && c.duration) {
      const diff = Math.abs(wantDur - c.duration);
      if (diff <= 3) score += 20;
      else if (diff <= 8) score += 10;
    }
    if (c.artworkUrl) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

async function fetchLyricsById(songId, signal) {
  const res = await api.eapiPost(
    "/api/song/lyric/v1",
    {
      id: Number(songId),
      cp: false,
      tv: 0,
      lv: 0,
      rv: 0,
      kv: 0,
      yv: 0,
      ytv: 0,
      yrv: 0,
    },
    { signal },
  );

  const lrc =
    typeof res?.lrc?.lyric === "string" && res.lrc.lyric.trim()
      ? res.lrc.lyric
      : undefined;
  const tlyric =
    typeof res?.tlyric?.lyric === "string" && res.tlyric.lyric.trim()
      ? res.tlyric.lyric
      : undefined;
  const romalrc =
    typeof res?.romalrc?.lyric === "string" && res.romalrc.lyric.trim()
      ? res.romalrc.lyric
      : undefined;
  const yrcRaw =
    typeof res?.yrc?.lyric === "string" && res.yrc.lyric.trim()
      ? res.yrc.lyric
      : undefined;
  const klyricRaw =
    typeof res?.klyric?.lyric === "string" && res.klyric.lyric.trim()
      ? res.klyric.lyric
      : undefined;
  const ytlrc =
    typeof res?.ytlrc?.lyric === "string" && res.ytlrc.lyric.trim()
      ? res.ytlrc.lyric
      : tlyric;

  const lines = yrcRaw
    ? parseNeteaseYrc(yrcRaw, ytlrc)
    : klyricRaw
      ? parseNeteaseKlyric(klyricRaw, tlyric)
      : null;
  if (!lrc && !lines) return null;
  return {
    ...(lrc ? { lrc } : {}),
    ...(tlyric ? { tlyric } : {}),
    ...(romalrc ? { romalrc } : {}),
    ...(lines ? { lines } : {}),
  };
}

function formatCommentCount(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return "0 赞";
  if (num >= 10000) return `${(num / 10000).toFixed(1)}w 赞`;
  return `${num} 赞`;
}

function formatCommentTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  try {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  } catch {
    return "";
  }
}

async function resolveNeteaseSongIdForTrack(track) {
  if (!track) return null;
  const parsed = typeof track.uri === "string" ? parseTrackUri(track.uri) : null;
  if (parsed && parsed.pluginId === ctx?.pluginId && /^\d+$/.test(parsed.trackId)) {
    return parsed.trackId;
  }
  const matched = await findBestNeteaseTrack(track);
  return matched && /^\d+$/.test(matched.id) ? matched.id : null;
}

async function fetchLikedSongIdSet(profile, { forceRefresh = false } = {}) {
  if (!profile?.userId) return new Set();
  const now = Date.now();
  if (
    !forceRefresh &&
    likedIdsCache.userId === profile.userId &&
    now - likedIdsCache.fetchedAt < 2 * 60 * 1000
  ) {
    return likedIdsCache.ids;
  }
  const { data } = await api.weapiPost("/weapi/song/like/get", {
    uid: Number(profile.userId),
  });
  const ids = new Set(
    (Array.isArray(data?.ids) ? data.ids : []).map((id) => String(id)),
  );
  likedIdsCache = { userId: profile.userId, ids, fetchedAt: now };
  return ids;
}

async function publishDrawerSection(playlists = cachedDrawerPlaylists) {
  if (!ctx?.ui?.setDrawerSections) return;
  const cfg = (await ctx.config.getAll()) || {};
  if (cfg.showPlaylistsInDrawer === false || !Array.isArray(playlists) || playlists.length === 0) {
    await ctx.ui.setDrawerSections([]).catch(() => {});
    return;
  }
  const items = [
    {
      id: DRAWER_DAILY_ID,
      title: "每日推荐",
      subtitle: "网易云今日个性化推荐歌曲",
      badge: "日推",
      active: activeDrawerItemId === DRAWER_DAILY_ID,
    },
    {
      id: DRAWER_FM_ID,
      title: "私人 FM",
      subtitle: "网易云无限私人电台（自动续播）",
      badge: "FM",
      active: activeDrawerItemId === DRAWER_FM_ID,
    },
    ...playlists.slice(0, 40).map((pl) => ({
      id: pl.id,
      title: pl.title,
      subtitle: pl.creator ? `创建者：${pl.creator}` : undefined,
      badge: Number.isInteger(pl.trackCount) ? String(pl.trackCount) : undefined,
      active: activeDrawerItemId === pl.id,
    })),
  ];
  await ctx.ui
    .setDrawerSections([
      {
        id: DRAWER_SECTION_ID,
        title: "网易云歌单",
        collapsible: true,
        items,
      },
    ])
    .catch(() => {});
}

async function syncUserPlaylistsToDrawer({ notifyOnError = false } = {}) {
  if (!ctx || !api) return;
  const cfg = (await ctx.config.getAll()) || {};
  if (cfg.showPlaylistsInDrawer === false) {
    cachedDrawerPlaylists = [];
    await ctx.ui.setDrawerSections([]).catch(() => {});
    return;
  }
  try {
    const profile = await api.fetchAccountProfile({ forceRefresh: false });
    if (!profile) {
      cachedDrawerPlaylists = [];
      await ctx.ui.setDrawerSections([]).catch(() => {});
      return;
    }
    const { data } = await api.weapiPost("/weapi/user/playlist", {
      uid: Number(profile.userId),
      limit: 60,
      offset: 0,
      includeVideo: true,
    });
    cachedDrawerPlaylists = (Array.isArray(data?.playlist) ? data.playlist : [])
      .map(mapPlaylist)
      .filter(Boolean);
    await publishDrawerSection(cachedDrawerPlaylists);
  } catch (err) {
    if (notifyOnError) {
      await ctx.ui.toast(`同步网易云歌单失败：${err?.message || err}`).catch(() => {});
    }
  }
}

async function registerStaticUiExtensions() {
  if (!ctx?.ui) return;
  await Promise.allSettled([
    ctx.ui.setContextMenuItems([
      { id: "netease-like", label: "红心收藏 / 取消喜欢（网易云）", when: "own-plugin" },
      { id: "netease-comments", label: "查看网易云热评", when: "all" },
      { id: "netease-simi", label: "查找相似歌曲（网易云）", when: "all" },
    ]),
    ctx.ui.setCommands([
      {
        id: "play-daily",
        label: "播放每日推荐",
        description: "获取网易云今日推荐歌曲并立即播放",
      },
      {
        id: "play-fm",
        label: "开启私人 FM",
        description: "启动网易云私人 FM 电台，播至末尾自动续播",
      },
      {
        id: "refresh-drawer",
        label: "刷新左侧歌单",
        description: "重新同步网易云账号歌单到左侧抽屉",
      },
    ]),
  ]);
}

async function fetchPersonalFmTracks() {
  const [{ data }, playCfg] = await Promise.all([
    api.weapiPost("/weapi/v1/radio/get", {}),
    getPlayabilityConfig(),
  ]);
  const rawList = Array.isArray(data?.data) ? data.data : [];
  const filtered = playCfg.filterUnplayable
    ? rawList.filter((s) => isPrivilegePlayable(s, s?.privilege, playCfg))
    : rawList;
  return filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
}

async function playDailyRecommendations() {
  const profile = await api.fetchAccountProfile({ forceRefresh: false });
  if (!profile) {
    throw new PluginError("AUTH_REQUIRED", "请先在设置中登录网易云音乐账号");
  }
  const [{ data }, playCfg] = await Promise.all([
    api.weapiPost("/weapi/v3/discovery/recommend/songs", {}),
    getPlayabilityConfig(),
  ]);
  const daily = data?.data?.dailySongs || [];
  const filtered = playCfg.filterUnplayable
    ? daily.filter((s) => isPrivilegePlayable(s, s?.privilege, playCfg))
    : daily;
  const tracks = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
  if (tracks.length === 0) {
    await ctx.ui.toast("今日暂无可播放的每日推荐歌曲");
    return;
  }
  activeDrawerItemId = DRAWER_DAILY_ID;
  await ctx.queue.playTracks(tracks, {
    startIndex: 0,
    queueId: "daily-recommend",
    queueTitle: "网易云每日推荐",
  });
  await publishDrawerSection();
  await ctx.ui.toast(`已开始播放每日推荐（${tracks.length} 首）`);
}

async function playPersonalFm() {
  const tracks = await fetchPersonalFmTracks();
  if (tracks.length === 0) {
    await ctx.ui.toast("暂未获取到私人 FM 推荐歌曲");
    return;
  }
  activeDrawerItemId = DRAWER_FM_ID;
  await ctx.queue.playTracks(tracks, {
    startIndex: 0,
    queueId: "personal-fm",
    queueTitle: "网易云私人 FM",
  });
  await publishDrawerSection();
  await ctx.ui.toast("已开启网易云私人 FM");
}

async function showCommentsDetail(songId, track) {
  const { data } = await api.weapiPost(
    `/weapi/v1/resource/comments/R_SO_4_${songId}`,
    {
      rid: `R_SO_4_${songId}`,
      limit: 20,
      offset: 0,
      beforeTime: 0,
    },
  );
  const hot = Array.isArray(data?.hotComments) ? data.hotComments : [];
  const latest = Array.isArray(data?.comments) ? data.comments : [];
  const total = Number(data?.total || 0);
  const mapComment = (c) => ({
    title: c?.user?.nickname || "网易云用户",
    subtitle: c?.timeStr || formatCommentTime(c?.time) || undefined,
    body: String(c?.content || "").trim(),
    meta: formatCommentCount(c?.likedCount),
  });

  const blocks = [
    {
      type: "kv",
      items: [
        { key: "总评论数", value: total > 0 ? total.toLocaleString() : String(hot.length + latest.length) },
        { key: "精彩热评", value: `${hot.length} 条` },
      ],
    },
  ];
  if (hot.length > 0) {
    blocks.push({
      type: "list",
      heading: "精彩评论",
      items: hot.slice(0, 15).map(mapComment),
    });
  }
  if (latest.length > 0) {
    blocks.push({
      type: "list",
      heading: hot.length > 0 ? "最新评论" : "热门评论",
      items: latest.slice(0, 15).map(mapComment),
    });
  }
  if (hot.length === 0 && latest.length === 0) {
    blocks.push({ type: "text", text: "这首歌暂时还没有评论。" });
  }

  lastDetailContext = { kind: "comments", songId, track };
  await ctx.ui.showDetail({
    title: `网易云热评 · ${track.title}`,
    subtitle: track.artist || undefined,
    blocks,
    actions: [{ id: "refresh-comments", label: "刷新评论", primary: true }],
  });
}

async function showSimilarSongsDetail(songId, track) {
  const [{ data }, playCfg] = await Promise.all([
    api.weapiPost("/weapi/v1/discovery/simiSong", {
      songid: Number(songId),
      limit: 15,
      offset: 0,
    }),
    getPlayabilityConfig(),
  ]);
  const rawSongs = Array.isArray(data?.songs) ? data.songs : [];
  const filtered = playCfg.filterUnplayable
    ? rawSongs.filter((s) => isPrivilegePlayable(s, s?.privilege, playCfg))
    : rawSongs;
  const tracks = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);

  lastDetailContext = { kind: "simi", songId, track, tracks };
  await ctx.ui.showDetail({
    title: `相似歌曲 · ${track.title}`,
    subtitle: tracks.length > 0 ? `点击任意曲目可立即插播（共 ${tracks.length} 首）` : track.artist || undefined,
    blocks:
      tracks.length > 0
        ? [{ type: "tracks", heading: "网易云相似推荐", tracks }]
        : [{ type: "text", text: "暂未找到相似歌曲推荐。" }],
    actions:
      tracks.length > 0
        ? [{ id: "append-simi-tracks", label: "全部加入播放队列", primary: true }]
        : undefined,
  });
}

async function toggleNeteaseLike(songId, track) {
  const profile = await api.fetchAccountProfile({ forceRefresh: false });
  if (!profile) {
    throw new PluginError("AUTH_REQUIRED", "请先在设置中登录网易云音乐账号");
  }
  const likedSet = await fetchLikedSongIdSet(profile);
  const nextLike = !likedSet.has(songId);
  const { data } = await api.weapiPost("/weapi/radio/like", {
    alg: "itembased",
    trackId: Number(songId),
    like: nextLike,
    time: "3",
  });
  if (Number(data?.code) !== 200) {
    throw new PluginError(
      "NETWORK_ERROR",
      data?.message || "更新网易云红心状态失败",
    );
  }
  if (nextLike) likedSet.add(songId);
  else likedSet.delete(songId);
  await ctx.ui.toast(
    nextLike
      ? `已将「${track.title}」红心收藏到网易云`
      : `已取消「${track.title}」的网易云红心`,
  );
}

const pluginDefinition = definePlugin({
  async activate(pluginCtx) {
    ctx = pluginCtx;
    api = createNeteaseClient(ctx);
    await registerStaticUiExtensions();
    unsubscribeConfig = ctx.config.onChange(() => {
      syncUserPlaylistsToDrawer().catch(() => {});
    });
    // 异步非阻塞拉取用户歌单到左抽屉，绝不阻塞插件启动握手
    syncUserPlaylistsToDrawer().catch(() => {});
    ctx.logger.info("网易云音乐插件已启动");
  },

  async deactivate() {
    if (unsubscribeConfig) {
      unsubscribeConfig();
      unsubscribeConfig = null;
    }
    if (ctx) ctx.logger.info("网易云音乐插件已停止");
    playlistDetailCache.clear();
    cachedDrawerPlaylists = [];
    activeDrawerItemId = null;
    likedIdsCache = { userId: null, ids: new Set(), fetchedAt: 0 };
    lastDetailContext = null;
    skipGuard = { count: 0, windowStart: 0, lastUri: "" };
    fmRefillInFlight = false;
    ctx = null;
    api = null;
  },

  source: {
    async searchTracks(query, { page = 1, pageSize = 30, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const limit = Math.min(50, Math.max(1, Number(pageSize) || 30));
      const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
      const [data, playCfg] = await Promise.all([
        api.eapiPost(
          "/api/cloudsearch/pc",
          { s: q, type: 1, limit, offset, total: true },
          { signal },
        ),
        getPlayabilityConfig(),
      ]);
      const rawSongs = Array.isArray(data?.result?.songs)
        ? data.result.songs
        : [];
      const total = Number(data?.result?.songCount || 0);
      const filtered = playCfg.filterUnplayable
        ? rawSongs.filter((s) =>
            isPrivilegePlayable(s, s?.privilege, playCfg),
          )
        : rawSongs;
      const items = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
      return {
        items,
        hasMore: offset + rawSongs.length < total && rawSongs.length > 0,
        total,
      };
    },

    async searchAlbums(query, { page = 1, pageSize = 24, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const limit = Math.min(50, Math.max(1, Number(pageSize) || 24));
      const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
      const data = await api.eapiPost(
        "/api/cloudsearch/pc",
        { s: q, type: 10, limit, offset, total: true },
        { signal },
      );
      const albums = Array.isArray(data?.result?.albums)
        ? data.result.albums
        : [];
      const total = Number(data?.result?.albumCount || 0);
      const items = albums.map(mapAlbum).filter(Boolean);
      return {
        items,
        hasMore: offset + items.length < total && items.length > 0,
        total,
      };
    },

    async searchPlaylists(query, { page = 1, pageSize = 24, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const limit = Math.min(50, Math.max(1, Number(pageSize) || 24));
      const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
      const data = await api.eapiPost(
        "/api/cloudsearch/pc",
        { s: q, type: 1000, limit, offset, total: true },
        { signal },
      );
      const playlists = Array.isArray(data?.result?.playlists)
        ? data.result.playlists
        : [];
      const total = Number(data?.result?.playlistCount || 0);
      const items = playlists.map(mapPlaylist).filter(Boolean);
      return {
        items,
        hasMore: offset + items.length < total && items.length > 0,
        total,
      };
    },

    async getAlbumTracks(albumId, { signal } = {}) {
      const id = String(albumId || "").trim();
      if (!/^\d+$/.test(id))
        throw new PluginError("NOT_FOUND", "无效的专辑 ID");
      const [{ data }, playCfg] = await Promise.all([
        api.weapiPost(`/weapi/v1/album/${id}`, {}, { signal }),
        getPlayabilityConfig(),
      ]);
      const album = mapAlbum(data?.album) || {
        id,
        title: id,
        artist: "未知歌手",
      };
      const fallbackAlbumPic =
        data?.album?.picUrl || data?.album?.blurPicUrl || null;
      const rawSongs = Array.isArray(data?.songs) ? data.songs : [];
      const filtered = playCfg.filterUnplayable
        ? rawSongs.filter((s) =>
            isPrivilegePlayable(s, s?.privilege, playCfg),
          )
        : rawSongs;
      const tracks = filtered
        .map((s) => mapSongToTrack(s, fallbackAlbumPic))
        .filter(Boolean);
      return { album, tracks };
    },

    async getPlaylistTracks(
      playlistId,
      { page = 1, pageSize = 200, signal } = {},
    ) {
      const id = String(playlistId || "").trim();
      if (!/^\d+$/.test(id))
        throw new PluginError("NOT_FOUND", "无效的歌单 ID");
      const limit = Math.min(500, Math.max(1, Number(pageSize) || 200));
      const pageNum = Math.max(1, Number(page) || 1);
      const offset = (pageNum - 1) * limit;
      const playCfg = await getPlayabilityConfig();

      // 短缓存歌单结构与全量 trackIds（仅第一页主动刷新，翻页复用避免重复请求 /playlist/detail）
      const now = Date.now();
      let cached =
        pageNum > 1 ? playlistDetailCache.get(id) || null : null;
      if (cached && now - cached.fetchedAt > PLAYLIST_CACHE_TTL_MS) {
        playlistDetailCache.delete(id);
        cached = null;
      }

      if (!cached) {
        const { data } = await api.weapiPost(
          "/weapi/v6/playlist/detail",
          { id: Number(id), n: 100000, s: 0 },
          { signal },
        );
        const rawPl = data?.playlist;
        if (!rawPl) throw new PluginError("NOT_FOUND", "歌单不存在或无权访问");

        const playlist = mapPlaylist(rawPl) || { id, title: id };
        const allTrackIds = Array.isArray(rawPl.trackIds)
          ? rawPl.trackIds.map((item) => String(item.id))
          : [];
        const embeddedRaw = Array.isArray(rawPl.tracks) ? rawPl.tracks : [];
        const privilegeById = buildPrivilegeMap(data?.privileges);

        cached = {
          playlist,
          allTrackIds,
          embeddedRaw,
          embeddedById: new Map(
            embeddedRaw
              .filter((s) => s && s.id != null)
              .map((s) => [String(s.id), s]),
          ),
          privilegeById,
          fetchedAt: now,
        };
        playlistDetailCache.delete(id);
        playlistDetailCache.set(id, cached);
        if (playlistDetailCache.size > MAX_PLAYLIST_CACHE) {
          const oldest = playlistDetailCache.keys().next().value;
          playlistDetailCache.delete(oldest);
        }
      }

      const { playlist, allTrackIds, embeddedRaw, embeddedById, privilegeById } =
        cached;
      let pageRawSongs = [];
      let total = allTrackIds.length || embeddedRaw.length;

      if (allTrackIds.length > 0) {
        const sliceIds = allTrackIds.slice(offset, offset + limit);
        const missingIds = sliceIds.filter((tid) => {
          const existing = embeddedById.get(tid);
          return !existing || !(existing.al?.picUrl || existing.album?.picUrl);
        });
        if (missingIds.length > 0) {
          const fetched = await fetchSongDetailsWithPrivileges(
            missingIds,
            signal,
          );
          for (const rawSong of fetched.songs) {
            if (rawSong && rawSong.id != null) {
              embeddedById.set(String(rawSong.id), rawSong);
            }
          }
          for (const [k, v] of fetched.privilegeById) {
            privilegeById.set(k, v);
          }
        }
        pageRawSongs = sliceIds
          .map((tid) => embeddedById.get(tid))
          .filter(Boolean);
      } else {
        pageRawSongs = embeddedRaw.slice(offset, offset + limit);
      }

      const filtered = playCfg.filterUnplayable
        ? pageRawSongs.filter((s) =>
            isPrivilegePlayable(
              s,
              privilegeById.get(String(s.id)) || s?.privilege,
              playCfg,
            ),
          )
        : pageRawSongs;
      const pageTracks = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);

      return {
        playlist,
        tracks: {
          items: pageTracks,
          hasMore: offset + limit < total,
          total,
        },
      };
    },

    async getHomeSections({ signal } = {}) {
      const sections = [];
      const [profile, playCfg] = await Promise.all([
        api.fetchAccountProfile({ signal }).catch(() => null),
        getPlayabilityConfig(),
      ]);

      if (profile) {
        const [dailyRes, userPlRes, recPlRes] = await Promise.allSettled([
          api.weapiPost("/weapi/v3/discovery/recommend/songs", {}, { signal }),
          api.weapiPost(
            "/weapi/user/playlist",
            {
              uid: Number(profile.userId),
              limit: 12,
              offset: 0,
              includeVideo: true,
            },
            { signal },
          ),
          api.weapiPost(
            "/weapi/v1/discovery/recommend/resource",
            {},
            { signal },
          ),
        ]);

        if (dailyRes.status === "fulfilled") {
          const daily = dailyRes.value?.data?.data?.dailySongs || [];
          const filteredDaily = playCfg.filterUnplayable
            ? daily.filter((s) => isPrivilegePlayable(s, s?.privilege, playCfg))
            : daily;
          const items = filteredDaily
            .slice(0, 20)
            .map((s) => mapSongToTrack(s))
            .filter(Boolean);
          if (items.length > 0) {
            sections.push({
              id: "daily-songs",
              title: "每日推荐歌曲",
              kind: "tracks",
              items,
            });
          }
        }
        if (userPlRes.status === "fulfilled") {
          const pls = (userPlRes.value?.data?.playlist || [])
            .map(mapPlaylist)
            .filter(Boolean);
          if (pls.length > 0) {
            sections.push({
              id: "my-playlists",
              title: "我的歌单",
              kind: "playlists",
              items: pls,
            });
          }
        }
        if (recPlRes.status === "fulfilled") {
          const recs = (recPlRes.value?.data?.recommend || [])
            .map(mapPlaylist)
            .filter(Boolean);
          if (recs.length > 0) {
            sections.push({
              id: "recommend-playlists",
              title: "每日推荐歌单",
              kind: "playlists",
              items: recs,
            });
          }
        }
      }

      // 访客或推荐结果较少时，补充公开热门歌单、新碟上架与新歌速递
      if (sections.length === 0) {
        const [hotPlRes, newAlbumRes, newSongRes] = await Promise.allSettled([
          api.weapiPost(
            "/weapi/personalized/playlist",
            { limit: 12, total: true, n: 1000 },
            { signal },
          ),
          api.weapiPost(
            "/weapi/album/new",
            { area: "ALL", offset: 0, limit: 18, total: true },
            { signal },
          ),
          api.weapiPost(
            "/weapi/personalized/newsong",
            { type: "recommend", limit: 15 },
            { signal },
          ),
        ]);

        if (hotPlRes.status === "fulfilled") {
          const pls = (hotPlRes.value?.data?.result || [])
            .map(mapPlaylist)
            .filter(Boolean);
          if (pls.length > 0) {
            sections.push({
              id: "hot-playlists",
              title: "热门推荐歌单",
              kind: "playlists",
              items: pls,
            });
          }
        }
        if (newAlbumRes.status === "fulfilled") {
          const albums = (newAlbumRes.value?.data?.albums || [])
            .map(mapAlbum)
            .filter(Boolean);
          if (albums.length > 0) {
            sections.push({
              id: "new-albums",
              title: "新碟上架",
              kind: "albums",
              items: albums,
            });
          }
        }
        if (newSongRes.status === "fulfilled") {
          const rawNew = newSongRes.value?.data?.result || [];
          const filteredNew = playCfg.filterUnplayable
            ? rawNew.filter((item) =>
                isPrivilegePlayable(
                  item?.song,
                  item?.song?.privilege,
                  playCfg,
                ),
              )
            : rawNew;
          const songs = filteredNew
            .map((item) => mapSongToTrack(item?.song, item?.picUrl))
            .filter(Boolean);
          if (songs.length > 0) {
            sections.push({
              id: "new-songs",
              title: "新歌速递",
              kind: "tracks",
              items: songs,
            });
          }
        }
      } else {
        // 已登录用户首页也补充「新碟上架」专辑分区，供在线探索与专辑 Cover Flow 共用
        const newAlbumRes = await api
          .weapiPost(
            "/weapi/album/new",
            { area: "ALL", offset: 0, limit: 18, total: true },
            { signal },
          )
          .catch(() => null);
        const albums = (newAlbumRes?.data?.albums || [])
          .map(mapAlbum)
          .filter(Boolean);
        if (albums.length > 0) {
          sections.push({
            id: "new-albums",
            title: "新碟上架",
            kind: "albums",
            items: albums,
          });
        }
      }

      return sections;
    },

    async getUserAlbums({ signal } = {}) {
      const seen = new Set();
      const out = [];
      const appendUnique = (list) => {
        for (const item of list) {
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          out.push(item);
        }
      };

      const profile = await api
        .fetchAccountProfile({ signal })
        .catch(() => null);

      const tasks = [
        api.weapiPost(
          "/weapi/album/new",
          { area: "ALL", offset: 0, limit: 24, total: true },
          { signal },
        ),
      ];
      if (profile) {
        tasks.unshift(
          api.weapiPost(
            "/weapi/album/sublist",
            { limit: 100, offset: 0, total: true },
            { signal },
          ),
        );
      }

      const settled = await Promise.allSettled(tasks);
      if (profile) {
        const subRes = settled[0];
        if (subRes?.status === "fulfilled") {
          const subAlbums = (
            Array.isArray(subRes.value?.data?.data)
              ? subRes.value.data.data
              : []
          )
            .map(mapAlbum)
            .filter(Boolean);
          appendUnique(subAlbums);
        }
      }

      const newRes = settled[profile ? 1 : 0];
      if (newRes?.status === "fulfilled") {
        const newAlbums = (
          Array.isArray(newRes.value?.data?.albums)
            ? newRes.value.data.albums
            : []
        )
          .map(mapAlbum)
          .filter(Boolean);
        appendUnique(newAlbums);
      }

      return out;
    },

    async getUserPlaylists({ signal } = {}) {
      const profile = await api.fetchAccountProfile({ signal });
      if (!profile) {
        throw new PluginError(
          "AUTH_REQUIRED",
          "请先在设置中登录网易云音乐账号",
        );
      }
      const { data } = await api.weapiPost(
        "/weapi/user/playlist",
        {
          uid: Number(profile.userId),
          limit: 200,
          offset: 0,
          includeVideo: true,
        },
        { signal },
      );
      return (Array.isArray(data?.playlist) ? data.playlist : [])
        .map(mapPlaylist)
        .filter(Boolean);
    },

    async resolveStream(track, { quality, signal } = {}) {
      const id = String(track?.id || "").trim();
      if (!/^\d+$/.test(id))
        throw new PluginError("NOT_FOUND", "无效的网易云曲目 ID");

      const cfg = (await ctx.config.getAll()) || {};
      const configLevel = VALID_LEVELS.has(cfg.quality) ? cfg.quality : null;
      const level = configLevel || FALLBACK_QUALITY_MAP[quality] || "lossless";
      const allowVipTrial = cfg.allowVipTrial !== false;

      const res = await api.eapiPost(
        "/api/song/enhance/player/url/v1",
        {
          ids: `[${id}]`,
          level,
          encodeType: "flac",
          ...(level === "sky" ? { immerseType: "c51" } : {}),
        },
        { signal, timeoutMs: 8000 },
      );

      const item = Array.isArray(res?.data) ? res.data[0] : null;
      if (!item || !item.url) {
        if (item?.code === -110 || item?.fee === 1) {
          throw new PluginError(
            "VIP_REQUIRED",
            "该歌曲需要网易云音乐 VIP 会员权限",
          );
        }
        if (item?.fee === 4) {
          throw new PluginError("VIP_REQUIRED", "该歌曲需要单独购买数字专辑");
        }
        throw new PluginError(
          "GEO_BLOCKED",
          "该歌曲暂无版权或无法获取播放链接",
        );
      }

      if (item.freeTrialInfo && !allowVipTrial) {
        throw new PluginError(
          "VIP_REQUIRED",
          "该歌曲仅支持 VIP 试听，请登录会员账号",
        );
      }

      const expiSec = Number(item.expi) || 1200;
      const streamUrl = upgradeHttps(item.url) || item.url;
      return {
        url: streamUrl,
        headers: {
          Referer: "https://music.163.com/",
        },
        mimeType: mimeFromType(item.type),
        // 按 Dreamisle SDK StreamSource 规范直接输出 bps（网易云 item.br 原始单位即为 bps）
        bitrate:
          Number.isFinite(item.br) && item.br > 0
            ? Math.round(item.br)
            : undefined,
        sampleRate:
          Number.isFinite(item.sr) && item.sr > 0
            ? Math.round(item.sr)
            : undefined,
        bitsPerSample: inferBitsPerSample(item.level, item.type),
        codec:
          typeof item.type === "string" ? item.type.toUpperCase() : undefined,
        expiresAt: Date.now() + Math.max(60, expiSec - 60) * 1000,
      };
    },

    async getCover(track, { signal } = {}) {
      let picUrl = normalizeNeteasePicUrl(track?.artworkUrl || null, 640);
      if (!picUrl && /^\d+$/.test(String(track?.id || ""))) {
        const details = await fetchSongDetailsByIds([track.id], signal).catch(
          () => [],
        );
        picUrl = normalizeNeteasePicUrl(details[0]?.artworkUrl || null, 640);
      }
      // 云盘曲目或无专辑图的旧曲目：按歌名 + 歌手回退搜索一次封面
      if (!picUrl && track?.title) {
        const matched = await findBestNeteaseTrack(track, signal, {
          requireArtwork: true,
        }).catch(() => null);
        picUrl = normalizeNeteasePicUrl(matched?.artworkUrl || null, 640);
      }
      if (!picUrl) return null;
      return {
        url: picUrl,
        headers: {
          Referer: "https://music.163.com/",
        },
      };
    },

    async matchCover(query, { signal } = {}) {
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.enableLocalCoverMatch === false) return null;
      const best = await findBestNeteaseTrack(query, signal, {
        requireArtwork: true,
      });
      const picUrl = normalizeNeteasePicUrl(best?.artworkUrl || null, 640);
      if (!picUrl) return null;
      return {
        url: picUrl,
        headers: {
          Referer: "https://music.163.com/",
        },
      };
    },
  },

  lyrics: {
    async getLyrics(track, { signal } = {}) {
      const id = String(track?.id || "").trim();
      if (!/^\d+$/.test(id)) return null;
      return fetchLyricsById(id, signal);
    },

    async matchLyrics(query, { signal } = {}) {
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.enableLocalMatch !== true) return null;
      const best = await findBestNeteaseTrack(query, signal);
      if (!best) return null;
      return fetchLyricsById(best.id, signal);
    },
  },

  auth: {
    async getAccount() {
      const profile = await api.fetchAccountProfile({ forceRefresh: false });
      if (!profile) return { loggedIn: false };
      return {
        loggedIn: true,
        displayName: profile.nickname,
        avatarUrl: profile.avatarUrl || undefined,
        badge: profile.badge,
      };
    },

    async logout() {
      try {
        await api.weapiPost("/weapi/logout", {});
      } catch {}
      await api.clearAuth();
      cachedDrawerPlaylists = [];
      activeDrawerItemId = null;
      likedIdsCache = { userId: null, ids: new Set(), fetchedAt: 0 };
      await ctx?.ui?.setDrawerSections([]).catch(() => {});
    },

    qr: {
      async start() {
        const { data } = await api.weapiPost("/weapi/login/qrcode/unikey", {
          type: 1,
        });
        const unikey = data?.unikey;
        if (typeof unikey !== "string" || !unikey) {
          throw new PluginError("NETWORK_ERROR", "获取网易云登录二维码失败");
        }
        const qrUrl = `https://music.163.com/login?codekey=${encodeURIComponent(unikey)}`;
        const qrDataUrl = encodeQrSvgDataUrl(qrUrl);
        return {
          key: unikey,
          qrText: qrUrl,
          qrDataUrl,
          expiresInSec: 180,
          tip: "请打开网易云音乐 App 扫一扫登录",
        };
      },

      async poll(key) {
        const { data, setCookies } = await api.weapiPost(
          "/weapi/login/qrcode/client/login",
          { key, type: 1 },
          { saveSetCookies: true },
        );
        const code = Number(data?.code);

        if (code === 800) {
          return { status: "expired", message: "二维码已过期，请刷新后重试" };
        }
        if (code === 801) {
          return { status: "pending", message: "等待扫码中…" };
        }
        if (code === 802) {
          const who = data?.nickname ? `（${data.nickname}）` : "";
          return {
            status: "scanned",
            message: `已扫码${who}，请在手机上点击确认登录`,
          };
        }
        if (code === 803) {
          if (typeof data?.cookie === "string" && data.cookie.trim()) {
            await api.mergeCookies(parseCookieString(data.cookie));
          } else if (Object.keys(setCookies).length > 0) {
            await api.mergeCookies(setCookies);
          }
          const profile = await api.fetchAccountProfile({ forceRefresh: true });
          ctx.logger.info("网易云扫码登录成功", {
            user: profile?.nickname || "unknown",
          });
          likedIdsCache = { userId: null, ids: new Set(), fetchedAt: 0 };
          syncUserPlaylistsToDrawer().catch(() => {});
          return {
            status: "confirmed",
            account: {
              loggedIn: true,
              displayName: profile?.nickname || "网易云用户",
              avatarUrl: profile?.avatarUrl || undefined,
              badge: profile?.badge,
            },
          };
        }

        return { status: "pending", message: data?.message || "等待扫码…" };
      },
    },

    form: {
      fields: [
        {
          key: "cookie",
          type: "password",
          label: "MUSIC_U 或完整 Cookie",
          placeholder: "粘贴 MUSIC_U 值或完整 Cookie 字符串",
          required: true,
        },
      ],

      async submit(values) {
        const raw = String(values?.cookie || "").trim();
        if (!raw)
          throw new PluginError(
            "AUTH_REQUIRED",
            "请输入有效的 MUSIC_U 或 Cookie",
          );
        const parsed = raw.includes("=")
          ? parseCookieString(raw)
          : { MUSIC_U: raw };
        if (!parsed.MUSIC_U) {
          throw new PluginError(
            "AUTH_REQUIRED",
            "Cookie 中未找到 MUSIC_U 字段",
          );
        }
        await api.saveCookieMap(parsed);
        const profile = await api.fetchAccountProfile({ forceRefresh: true });
        if (!profile) {
          await api.clearAuth();
          throw new PluginError(
            "AUTH_REQUIRED",
            "Cookie 无效或已过期，请重新获取",
          );
        }
        ctx.logger.info("网易云 Cookie 登录成功", { user: profile.nickname });
        likedIdsCache = { userId: null, ids: new Set(), fetchedAt: 0 };
        syncUserPlaylistsToDrawer().catch(() => {});
        return {
          loggedIn: true,
          displayName: profile.nickname,
          avatarUrl: profile.avatarUrl || undefined,
          badge: profile.badge,
        };
      },
    },
  },

  lifecycle: {
    async onTrackChange({ track }) {
      if (!ctx || !track) return;
      // 切到另一首歌时，如果播放正常进入私人 FM 末尾，自动向队列续加下一批 FM 曲目
      if (track.uri !== skipGuard.lastUri) {
        skipGuard.lastUri = "";
      }
      if (fmRefillInFlight) return;
      try {
        const q = await ctx.queue.get();
        const aq = q?.activeQueue;
        if (
          aq?.type === "online-playlist" &&
          aq.pluginId === ctx.pluginId &&
          aq.id === "personal-fm" &&
          q.tracks.length > 0 &&
          q.currentIndex >= q.tracks.length - 1
        ) {
          fmRefillInFlight = true;
          const existingUris = new Set(q.tracks.map((item) => item.uri));
          const nextBatch = (await fetchPersonalFmTracks()).filter(
            (t) => !existingUris.has(`dream-track://${ctx.pluginId}/${encodeURIComponent(t.id)}`),
          );
          if (nextBatch.length > 0) {
            await ctx.queue.append(nextBatch);
          }
        }
      } catch {} finally {
        fmRefillInFlight = false;
      }
    },

    async onTrackError({ track, error }) {
      if (!ctx || !track || track.pluginId !== ctx.pluginId) return;
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.autoSkipUnplayable !== true) return;
      const code = error?.code || "";
      if (!AUTO_SKIP_CODES.has(code)) return;

      const now = Date.now();
      if (now - skipGuard.windowStart > SKIP_WINDOW_MS) {
        skipGuard = { count: 0, windowStart: now, lastUri: "" };
      }
      if (skipGuard.lastUri === track.uri) return;
      if (skipGuard.count >= MAX_CONSECUTIVE_SKIPS) {
        await ctx.ui
          .toast("连续多首曲目无权限或无版权，已停止自动跳过")
          .catch(() => {});
        return;
      }

      const st = await ctx.player.getState().catch(() => null);
      if (!st || st.queueLength <= 1 || st.playMode === "one") return;
      if (st.track?.uri && st.track.uri !== track.uri) return;

      skipGuard.count += 1;
      skipGuard.lastUri = track.uri;
      await ctx.ui
        .toast(`「${track.title}」无权限或无版权，已自动切下一首`)
        .catch(() => {});
      await ctx.player.next().catch(() => {});
    },
  },

  ui: {
    async onDrawerItemClick({ sectionId, itemId }) {
      if (sectionId !== DRAWER_SECTION_ID) return;
      if (itemId === DRAWER_DAILY_ID) {
        await playDailyRecommendations();
        return;
      }
      if (itemId === DRAWER_FM_ID) {
        await playPersonalFm();
        return;
      }
      const res = await pluginDefinition.source.getPlaylistTracks(itemId, {
        page: 1,
        pageSize: 200,
      });
      const tracks = res?.tracks?.items || [];
      if (tracks.length === 0) {
        await ctx.ui.toast("该歌单中暂无可播放曲目");
        return;
      }
      activeDrawerItemId = itemId;
      await ctx.queue.playTracks(tracks, {
        startIndex: 0,
        queueId: itemId,
        queueTitle: res.playlist?.title || itemId,
      });
      await publishDrawerSection();
    },

    async onContextMenuAction({ actionId, track }) {
      if (!track) return;
      const songId = await resolveNeteaseSongIdForTrack(track);
      if (!songId) {
        await ctx.ui.toast("未能在网易云匹配到该曲目");
        return;
      }
      if (actionId === "netease-like") {
        await toggleNeteaseLike(songId, track);
      } else if (actionId === "netease-comments") {
        await showCommentsDetail(songId, track);
      } else if (actionId === "netease-simi") {
        await showSimilarSongsDetail(songId, track);
      }
    },

    async onCommand({ commandId }) {
      if (commandId === "play-daily") {
        await playDailyRecommendations();
      } else if (commandId === "play-fm") {
        await playPersonalFm();
      } else if (commandId === "refresh-drawer") {
        await syncUserPlaylistsToDrawer({ notifyOnError: true });
        await ctx.ui.toast(
          cachedDrawerPlaylists.length > 0
            ? `已同步 ${cachedDrawerPlaylists.length} 个网易云歌单到左侧抽屉`
            : "请先登录网易云账号并开启左侧抽屉歌单显示",
        );
      }
    },

    async onDetailAction({ actionId }) {
      if (actionId === "refresh-comments" && lastDetailContext?.kind === "comments") {
        await showCommentsDetail(lastDetailContext.songId, lastDetailContext.track);
        return;
      }
      if (
        actionId === "append-simi-tracks" &&
        lastDetailContext?.kind === "simi" &&
        Array.isArray(lastDetailContext.tracks) &&
        lastDetailContext.tracks.length > 0
      ) {
        const added = await ctx.queue.append(lastDetailContext.tracks);
        await ctx.ui.toast(`已将 ${added} 首相似歌曲加入播放队列`);
      }
    },
  },
});

export default pluginDefinition;
