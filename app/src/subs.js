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
