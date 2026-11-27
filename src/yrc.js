// 网易云逐字歌词（YRC / KLyric）解析与翻译行时间对齐辅助器。
// 存在 YRC/KLyric 时生成带逐字时间轴的 StructuredLyricLine[]；缺失时由主程序解析原始 lrc + tlyric。

const LRC_TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const YRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
// 前瞻匹配确保歌词文本内包含字面量 `(`（如 `(Ooh)`）时不被截断
const YRC_WORD_RE = /\((-?\d+),(\d+),\d+\)(.*?)(?=\(-?\d+,\d+,\d+\)|$)/g;
const KLYRIC_WORD_RE = /\((\d+),(\d+)\)(.*?)(?=\(\d+,\d+\)|$)/g;

function parseTranslationEntries(lrcText) {
  const entries = [];
  if (typeof lrcText !== "string" || !lrcText.trim()) return entries;
  for (const rawLine of lrcText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const matches = [...trimmed.matchAll(LRC_TIME_RE)];
    if (matches.length === 0) continue;
    const text = trimmed.replace(LRC_TIME_RE, "").trim();
    if (!text || text === "//") continue;
    for (const m of matches) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const frac = (m[3] || "0").padEnd(3, "0").slice(0, 3);
      entries.push({ time: min * 60000 + sec * 1000 + Number(frac), text });
    }
  }
  entries.sort((a, b) => a.time - b.time);
  return entries;
}

function attachTranslations(lines, tlyricText) {
  const transEntries = parseTranslationEntries(tlyricText);
  if (!transEntries.length || !lines.length) return lines;

  const used = new Uint8Array(transEntries.length);

  // 第一轮：精确时间戳匹配
  for (const line of lines) {
    const idx = transEntries.findIndex(
      (tr, i) => !used[i] && tr.time === line.time,
    );
    if (idx >= 0) {
      used[idx] = 1;
      if (transEntries[idx].text !== line.text) {
        line.translation = transEntries[idx].text;
      }
    }
  }

  // 第二轮：±500ms 容差内最近未配对译文
  for (const line of lines) {
    if (line.translation) continue;
    let bestIdx = -1;
    let bestDiff = 501;
    for (let i = 0; i < transEntries.length; i++) {
      if (used[i]) continue;
      const diff = Math.abs(transEntries[i].time - line.time);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      used[bestIdx] = 1;
      if (transEntries[bestIdx].text !== line.text) {
        line.translation = transEntries[bestIdx].text;
      }
    }
  }

  return lines;
}

export function parseNeteaseYrc(yrcText, tlyricText) {
  if (typeof yrcText !== "string" || !yrcText.trim()) return null;
  const lines = [];

  for (const rawLine of yrcText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("{")) continue;
    const lineMatch = YRC_LINE_RE.exec(trimmed);
    if (!lineMatch) continue;

    const lineStart = Math.max(0, Number(lineMatch[1]));
    const body = lineMatch[3];
    const words = [];
    let fullText = "";

    YRC_WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = YRC_WORD_RE.exec(body)) !== null) {
      const start = Math.max(0, Number(wm[1]));
      const dur = Number(wm[2]);
      const token = wm[3];
      if (!token) continue;
      fullText += token;
      words.push({
        time: start,
        endTime: start + Math.max(1, dur),
        text: token,
      });
    }

    const cleanText = fullText.trim();
    if (!cleanText || words.length === 0) continue;
    lines.push({
      time: lineStart,
      text: cleanText,
      words,
    });
  }

  if (lines.length === 0) return null;
  return attachTranslations(lines, tlyricText);
}

export function parseNeteaseKlyric(klyricText, tlyricText) {
  if (typeof klyricText !== "string" || !klyricText.trim()) return null;
  const lines = [];

  for (const rawLine of klyricText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("{")) continue;
    const lineMatch = YRC_LINE_RE.exec(trimmed);
    if (!lineMatch) continue;

    const lineStart = Math.max(0, Number(lineMatch[1]));
    const body = lineMatch[3];
    const words = [];
    let fullText = "";
    let cursor = lineStart;

    KLYRIC_WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = KLYRIC_WORD_RE.exec(body)) !== null) {
      const startOffset = Number(wm[1]);
      const dur = Number(wm[2]);
      const token = wm[3];
      if (!token) continue;
      const start = lineStart + Math.max(0, startOffset);
      const end = Math.max(start + 1, start + dur, cursor + 1);
      cursor = end;
      fullText += token;
      words.push({ time: start, endTime: end, text: token });
    }

    const cleanText = fullText.trim();
    if (!cleanText || words.length === 0) continue;
    lines.push({
      time: lineStart,
      text: cleanText,
      words,
    });
  }

  if (lines.length === 0) return null;
  return attachTranslations(lines, tlyricText);
}
