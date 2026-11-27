import { definePlugin, PluginError } from "dreamisle-plugin-sdk";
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

const PLACEHOLDER_PIC_IDS = ["5639395138885805", "109951162868128395"];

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

async function fetchSongDetailsByIds(ids, signal) {
  if (!ids.length) return [];
  const c = JSON.stringify(ids.map((id) => ({ id: Number(id) })));
  const { data } = await api.weapiPost(
    "/weapi/v3/song/detail",
    { c },
    { signal },
  );
  return (Array.isArray(data?.songs) ? data.songs : [])
    .map((s) => mapSongToTrack(s))
    .filter(Boolean);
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

export default definePlugin({
  async activate(pluginCtx) {
    ctx = pluginCtx;
    api = createNeteaseClient(ctx);
    ctx.logger.info("网易云音乐插件已启动");
  },

  async deactivate() {
    if (ctx) ctx.logger.info("网易云音乐插件已停止");
    ctx = null;
    api = null;
  },

  source: {
    async searchTracks(query, { page = 1, pageSize = 30, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const limit = Math.min(50, Math.max(1, Number(pageSize) || 30));
      const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
      const data = await api.eapiPost(
        "/api/cloudsearch/pc",
        { s: q, type: 1, limit, offset, total: true },
        { signal },
      );
      const songs = Array.isArray(data?.result?.songs) ? data.result.songs : [];
      const total = Number(data?.result?.songCount || 0);
      const items = songs.map((s) => mapSongToTrack(s)).filter(Boolean);
      return {
        items,
        hasMore: offset + items.length < total && items.length > 0,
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
      const { data } = await api.weapiPost(
        `/weapi/v1/album/${id}`,
        {},
        { signal },
      );
      const album = mapAlbum(data?.album) || {
        id,
        title: id,
        artist: "未知歌手",
      };
      const fallbackAlbumPic =
        data?.album?.picUrl || data?.album?.blurPicUrl || null;
      const tracks = (Array.isArray(data?.songs) ? data.songs : [])
        .map((s) => mapSongToTrack(s, fallbackAlbumPic))
        .filter(Boolean);
      return { album, tracks };
    },

    async getPlaylistTracks(
      playlistId,
      { page = 1, pageSize = 50, signal } = {},
    ) {
      const id = String(playlistId || "").trim();
      if (!/^\d+$/.test(id))
        throw new PluginError("NOT_FOUND", "无效的歌单 ID");
      const limit = Math.min(100, Math.max(1, Number(pageSize) || 50));
      const offset = (Math.max(1, Number(page) || 1) - 1) * limit;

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
      const embeddedTracks = (Array.isArray(rawPl.tracks) ? rawPl.tracks : [])
        .map((s) => mapSongToTrack(s))
        .filter(Boolean);

      let pageTracks = [];
      let total = allTrackIds.length || embeddedTracks.length;

      if (allTrackIds.length > 0) {
        const sliceIds = allTrackIds.slice(offset, offset + limit);
        const embeddedById = new Map(embeddedTracks.map((t) => [t.id, t]));
        const missingIds = sliceIds.filter((tid) => {
          const existing = embeddedById.get(tid);
          return !existing || !existing.artworkUrl;
        });
        if (missingIds.length > 0) {
          const fetched = await fetchSongDetailsByIds(missingIds, signal);
          for (const t of fetched) {
            const prev = embeddedById.get(t.id);
            embeddedById.set(
              t.id,
              prev
                ? { ...prev, ...t, artworkUrl: t.artworkUrl || prev.artworkUrl }
                : t,
            );
          }
        }
        pageTracks = sliceIds
          .map((tid) => embeddedById.get(tid))
          .filter(Boolean);
      } else {
        pageTracks = embeddedTracks.slice(offset, offset + limit);
      }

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
      const profile = await api
        .fetchAccountProfile({ signal })
        .catch(() => null);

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
          const items = daily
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
          const songs = (newSongRes.value?.data?.result || [])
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
        { signal },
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
        bitrate:
          Number.isFinite(item.br) && item.br > 0
            ? Math.round(item.br / 1000)
            : undefined,
        sampleRate:
          Number.isFinite(item.sr) && item.sr > 0 ? item.sr : undefined,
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
        return {
          loggedIn: true,
          displayName: profile.nickname,
          avatarUrl: profile.avatarUrl || undefined,
          badge: profile.badge,
        };
      },
    },
  },
});
