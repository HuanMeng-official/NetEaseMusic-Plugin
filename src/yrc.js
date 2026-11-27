// 网易云逐词歌词（YRC）解析与翻译行时间对齐辅助器。
// 存在 YRC 时生成带逐词时间轴的 StructuredLyricLine[]；缺失时由主程序使用原始 lrc / tlyric / romalrc。

const LRC_LINE_RE = /^\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\](.*)$/;
const YRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
const YRC_WORD_RE = /\((\d+),(\d+),\d+\)([^(]*)/g;

function parseSimpleLrcMap(lrcText) {
  const entries = [];
  if (typeof lrcText !== "string" || !lrcText.trim()) return entries;
  for (const rawLine of lrcText.split(/\r?\n/)) {
    const m = LRC_LINE_RE.exec(rawLine.trim());
    if (!m) continue;
    const min = Number(m[1]);
    const sec = Number(m[2]);
    const frac = (m[3] || "0").padEnd(3, "0").slice(0, 3);
    const time = min * 60000 + sec * 1000 + Number(frac);
    const text = m[4].trim();
    if (text) entries.push({ time, text });
  }
  return entries;
}

function findNearestTranslation(entries, targetTimeMs) {
  if (!entries.length) return undefined;
  let best = null;
  let bestDiff = 600;
  for (const item of entries) {
    const diff = Math.abs(item.time - targetTimeMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = item.text;
    }
  }
  return best || undefined;
}

export function parseNeteaseYrc(yrcText, tlyricText) {
  if (typeof yrcText !== "string" || !yrcText.trim()) return null;
  const transEntries = parseSimpleLrcMap(tlyricText);
  const lines = [];

  for (const rawLine of yrcText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("{")) continue;
    const lineMatch = YRC_LINE_RE.exec(trimmed);
    if (!lineMatch) continue;

    const lineStart = Number(lineMatch[1]);
    const body = lineMatch[3];
    const words = [];
    let fullText = "";

    YRC_WORD_RE.lastIndex = 0;
    let wm;
    while ((wm = YRC_WORD_RE.exec(body)) !== null) {
      const start = Number(wm[1]);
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

    if (!fullText.trim() || words.length === 0) continue;
    const translation = findNearestTranslation(transEntries, lineStart);
    lines.push({
      time: lineStart,
      text: fullText.trim(),
      ...(translation ? { translation } : {}),
      words,
    });
  }

  return lines.length > 0 ? lines : null;
}
