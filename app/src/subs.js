// Turns a subtitle file (.srt or .vtt) into WebVTT text the browser can show.

// Many Persian and Arabic .srt files are saved as Windows-1256 rather than UTF-8.
function decode(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { return new TextDecoder('windows-1256').decode(buffer); }
}

export function toVtt(buffer) {
  const text = decode(buffer).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (/^WEBVTT/.test(text)) return text + '\n';
  // SRT uses commas before milliseconds; WebVTT uses dots.
  const body = text.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  if (!/\d{2}:\d{2}\.\d{3}\s*-->/.test(body)) return null;
  return `WEBVTT\n\n${body}\n`;
}

const toSeconds = ts => {
  const p = ts.trim().split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
};

// Parses WebVTT into [{ start, end, text }] sorted by start time.
export function parseVtt(vtt) {
  const cues = [];
  for (const block of vtt.replace(/\n[ \t]+\n/g, '\n\n').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = toSeconds(a), end = toSeconds(b.trim().split(/\s+/)[0]);
    const text = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    if (text && Number.isFinite(start) && Number.isFinite(end)) cues.push({ start, end, text });
  }
  return cues.sort((x, y) => x.start - y.start);
}

// Text of every cue showing at `t` seconds.
export function cueAt(cues, t) {
  let lo = 0, hi = cues.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cues[mid].start <= t) lo = mid + 1; else hi = mid; }
  const out = [];
  // Overlapping cues are rare and short, so looking back a few is enough.
  for (let k = lo - 1; k >= 0 && k >= lo - 8; k--) if (cues[k].end > t) out.unshift(cues[k].text);
  return out.join('\n');
}
