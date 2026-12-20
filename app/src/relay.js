// Fallback for cameras and mics when browsers can't connect directly: each person records
// their own camera/mic in small WebM pieces and sends them over the room's WebSocket; the
// server forwards them to whoever asked, and those browsers play them through MediaSource.
//
// Binary frames, client → server: [flag][payload]; server → client: [flag][36-byte sender id][payload].
// flag 1 starts a new recording: payload is [mime length][mime][first WebM piece]. flag 0 continues it.

const MIMES = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm'];
const enc = new TextEncoder(), dec = new TextDecoder();

export class RelaySender {
  constructor(sendBinary) {
    this.sendBinary = sendBinary;
    this.stream = null;
    this.wanted = false;
    this.rec = null;
  }

  setStream(stream) {
    this.stream = stream;
    if (this.wanted) this.restart();
  }

  start() { this.wanted = true; if (!this.rec) this.restart(); }

  stop() {
    this.wanted = false;
    if (this.rec) { this.rec.ondataavailable = null; if (this.rec.state !== 'inactive') this.rec.stop(); this.rec = null; }
  }

  // A fresh recording begins with a WebM header, which a newly listening browser needs.
  restart() {
    if (this.rec) { this.rec.ondataavailable = null; if (this.rec.state !== 'inactive') this.rec.stop(); this.rec = null; }
    if (!this.wanted || !this.stream || !this.stream.getTracks().length || typeof MediaRecorder === 'undefined') return;
    const hasAudio = this.stream.getAudioTracks().length > 0;
    const mime = MIMES.filter(m => hasAudio || !m.includes('opus')).find(m => MediaRecorder.isTypeSupported(m));
    if (!mime) return;
    const rec = new MediaRecorder(new MediaStream(this.stream.getTracks()), {
      mimeType: mime, videoBitsPerSecond: 250000, audioBitsPerSecond: 32000, videoKeyFrameIntervalDuration: 2000
    });
    this.rec = rec;
    let first = true;
    let chain = Promise.resolve();
    rec.ondataavailable = e => {
      if (!e.data.size) return;
      // arrayBuffer() is async; chain it so pieces go out in order.
      chain = chain.then(async () => {
        if (this.rec !== rec) return;
        const data = new Uint8Array(await e.data.arrayBuffer());
        let frame;
        if (first) {
          const m = enc.encode(mime);
          frame = new Uint8Array(2 + m.length + data.length);
          frame.set([1, m.length]); frame.set(m, 2); frame.set(data, 2 + m.length);
          first = false;
        } else {
          frame = new Uint8Array(1 + data.length);
          frame[0] = 0; frame.set(data, 1);
        }
        // A dropped piece breaks the stream for listeners; start a fresh recording instead.
        if (!this.sendBinary(frame) && !this.retry) this.retry = setTimeout(() => { this.retry = null; this.restart(); }, 1000);
      });
    };
    rec.start(250);
  }
}

// Plays one person's relayed camera/mic.
export class RelayPlayer {
  constructor(onUrl) {
    this.onUrl = onUrl;
    this.el = null;
    this.ms = null;
    this.sb = null;
    this.queue = [];
    this.url = '';
  }

  push(flag, payload) {
    if (flag === 1) {
      const len = payload[0];
      this.reset(dec.decode(payload.subarray(1, 1 + len)));
      payload = payload.subarray(1 + len);
    }
    if (!this.ms) return; // joined mid-recording; wait for the next header
    this.queue.push(payload);
    this.pump();
  }

  reset(mime) {
    if (this.url) URL.revokeObjectURL(this.url);
    this.queue = [];
    this.sb = null;
    const ms = new MediaSource();
    this.ms = ms;
    ms.addEventListener('sourceopen', () => {
      if (this.ms !== ms) return;
      try {
        this.sb = ms.addSourceBuffer(mime);
        this.sb.addEventListener('updateend', () => this.pump());
        this.pump();
      } catch { this.ms = null; }
    });
    this.url = URL.createObjectURL(ms);
    this.onUrl(this.url);
  }

  pump() {
    const sb = this.sb;
    if (!sb || sb.updating || !this.queue.length || this.ms?.readyState !== 'open') return;
    const el = this.el;
    // Trim old media so the buffer never fills up.
    if (el && sb.buffered.length && el.currentTime - sb.buffered.start(0) > 30) {
      sb.remove(sb.buffered.start(0), el.currentTime - 10);
      return;
    }
    try { sb.appendBuffer(this.queue.shift()); } catch { this.queue = []; }
    // Stay close to live: skip ahead if playback fell behind.
    if (el && sb.buffered.length) {
      const end = sb.buffered.end(sb.buffered.length - 1);
      if (end - el.currentTime > 1.5) el.currentTime = end - 0.3;
      if (el.paused) el.play().catch(() => { el.muted = true; el.play().catch(() => {}); });
    }
  }

  close() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.ms = null; this.sb = null; this.queue = [];
  }
}

export function parseRelayFrame(buf) {
  const bytes = new Uint8Array(buf);
  return { flag: bytes[0], from: dec.decode(bytes.subarray(1, 37)), payload: bytes.subarray(37) };
}
