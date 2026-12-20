import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { PeerMesh } from './peers.js';
import { RelayPlayer, RelaySender, parseRelayFrame } from './relay.js';
import { cueAt, parseVtt, toVtt } from './subs.js';
import { SelfVideo, StreamAudio, StreamVideo } from './media.jsx';
import {
  CamIcon, ChatIcon, CloseIcon, CopyIcon, FullscreenIcon, HandIcon, HangUpIcon, LayoutIcon,
  CaptionsIcon, FolderIcon, LinkIcon, MicIcon, MutedBadgeIcon, PauseIcon, PeopleIcon, PlayIcon, SendIcon, SmileIcon
} from './icons.jsx';

const EMOJI = ['😂', '😮', '😍', '😱', '👏', '🔥'];
// Served by our own server so it plays from any network.
const SAMPLE = `${location.origin}/sample.webm`;
const SELF_COLOR = '#5b6ee1';
const HEARTBEAT_MS = 4000;
const DRIFT_S = 0.75;
const isMkv = u => /\.mkv(?:$|[?#])/i.test(u);
const VIDEO_ERRORS = {
  link: ["This link can't be played", 'Make sure it points straight to a video file (.mp4, .webm or .mkv), not a web page. Some sites also block their videos from playing on other websites.'],
  mkv: ["This browser can't open this .mkv", 'Most .mkv files play in Chrome and Edge. If it still fails there, the file uses a format browsers can’t decode — an .mp4 (H.264 + AAC) version will work everywhere.'],
  file: ["This file can't be played in the browser", 'Chrome can’t decode the format inside this file, even though VLC can. An .mp4 (H.264 + AAC) version will work — convert it once with ffmpeg.'],
  video: ["The picture can't be shown", 'This file’s video is probably HEVC (H.265), which most browsers can’t decode. Use a version encoded as H.264, VP9 or AV1.']
};

const fmt = s => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(x)}` : `${m}:${p(x)}`;
};
const mb = n => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
const size = n => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : mb(n));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => { const d = new Date(); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
let uid = 0;

export default function Room({ session, code, name, initial, stream, camOn, micOn, toggleCam, toggleMic, onLeft }) {
  const { sock, welcome } = session;
  const meId = welcome.id;

  // Room membership and roles live in a ref so socket handlers always see the latest values.
  const room = useRef(null);
  if (!room.current) {
    room.current = {
      host: welcome.state.host,
      controller: welcome.state.controller,
      members: new Map(welcome.state.members.map(m => [m.id, m])),
      names: new Map(welcome.state.members.map(m => [m.id, m.name]))
    };
  }
  const [, rerender] = useReducer(n => n + 1, 0);
  const R = room.current;

  const [movie, setMovieState] = useState({ url: welcome.state.url, title: welcome.state.title, local: welcome.state.local });
  // This viewer's own copy (a file from their computer or their own link). Never leaves the browser.
  const [own, setOwn] = useState(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [ownLink, setOwnLink] = useState('');
  const pendingOwn = useRef(null);
  // A movie the host is uploading for everyone: { name, received, size, by }.
  const [upload, setUpload] = useState(welcome.state.uploading ? { ...welcome.state.uploading, by: welcome.state.host } : null);
  const [uploadErr, setUploadErr] = useState('');
  const uploadJob = useRef(null);
  const [peerState, setPeerState] = useState({});
  // Room subtitles { name, vtt, by }; showing them and their delay are each person's own choice.
  const [subs, setSubs] = useState(welcome.state.subs);
  const [subsOn, setSubsOn] = useState(true);
  const [subDelay, setSubDelay] = useState(0);
  const [ccOpen, setCcOpen] = useState(false);
  const [subsErr, setSubsErr] = useState('');
  // People whose camera/mic we get through the server because a direct connection failed.
  const [relayed, setRelayed] = useState({});
  const [relayUrls, setRelayUrls] = useState({});
  const relayPlayers = useRef(new Map());
  const relaySender = useRef(null);
  const relayTimers = useRef(new Map());
  const forceRelay = new URLSearchParams(location.search).has('relay');
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [vidErr, setVidErr] = useState(null);
  const [vidDiag, setVidDiag] = useState('');
  const [noSound, setNoSound] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [dur, setDur] = useState(0);
  const [needsTap, setNeedsTap] = useState(false);

  const [msgs, setMsgs] = useState(() => [{
    id: ++uid, sys: true, time: now(),
    text: welcome.created ? 'You created the room — you are the host' : `You joined. ${welcome.state.members.find(m => m.id === welcome.state.host)?.name || 'Someone'} is the host`
  }]);
  const [draft, setDraft] = useState('');
  const [panel, setPanelState] = useState('chat');
  const [seenCount, setSeenCount] = useState(1);
  const [tiles, setTiles] = useState('side');
  const [requests, setRequests] = useState([]);
  const [askPending, setAskPending] = useState(false);
  const [reactions, setReactions] = useState([]);
  const [reactOpen, setReactOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [clock, setClock] = useState(now());
  const [remoteStreams, setRemoteStreams] = useState({});

  const videoRef = useRef(null);
  const playerRef = useRef(null);
  const chatRef = useRef(null);
  const meshRef = useRef(null);
  const timers = useRef([]);
  const seekTimer = useRef(null);
  // Last known shared playback position: { playing, time, at } where `at` is the local receive time.
  const pb = useRef({ ...welcome.playback, at: Date.now() });

  const later = (fn, ms) => { timers.current.push(setTimeout(fn, ms)); };
  const nameOf = id => (id === meId ? 'You' : R.names.get(id) || 'Someone');
  const push = (text, sys, who) => setMsgs(m => [...m, { id: ++uid, text, sys, who, time: now() }]);
  const iControl = () => R.controller === meId;

  // Play/pause events we caused ourselves while lining up with the room; they must not be re-shared.
  const quiet = useRef(false);
  const quietRate = useRef(false);
  const [rate, setRateState] = useState(welcome.playback.rate || 1);
  const [speedOpen, setSpeedOpen] = useState(false);
  const applyShared = force => {
    const v = videoRef.current;
    if (!v || (iControl() && !force) || v.readyState < 1) return;
    const p = pb.current, rate = p.rate || 1;
    if (v.playbackRate !== rate) { quietRate.current = true; v.playbackRate = rate; }
    const target = p.time + (p.playing ? ((Date.now() - p.at) / 1000) * rate : 0);
    if (Math.abs(v.currentTime - target) > DRIFT_S) v.currentTime = target;
    if (p.playing && v.paused) {
      quiet.current = true;
      v.play().then(() => setNeedsTap(false)).catch(() => { quiet.current = false; setNeedsTap(true); });
    } else if (!p.playing && !v.paused) { quiet.current = true; v.pause(); }
    if (!p.playing) setNeedsTap(false);
  };

  const share = (action, time) => {
    const v = videoRef.current;
    if (!v || !iControl()) return;
    const t = time ?? v.currentTime;
    pb.current = { playing: !v.paused, time: t, rate: v.playbackRate, at: Date.now() };
    sock.send({ type: 'playback', playing: !v.paused, time: t, rate: v.playbackRate, action });
  };

  const handle = msg => {
    switch (msg.type) {
      case 'joined':
        R.members.set(msg.member.id, msg.member);
        R.names.set(msg.member.id, msg.member.name);
        push(`${msg.member.name} joined`, true);
        break;
      case 'left': {
        const wasHost = R.host;
        R.members.delete(msg.id);
        R.host = msg.state.host; R.controller = msg.state.controller;
        meshRef.current?.drop(msg.id);
        relayPlayers.current.get(msg.id)?.close(); relayPlayers.current.delete(msg.id);
        clearTimeout(relayTimers.current.get(msg.id)); relayTimers.current.delete(msg.id);
        setRelayed(r => { const n = { ...r }; delete n[msg.id]; return n; });
        setRelayUrls(r => { const n = { ...r }; delete n[msg.id]; return n; });
        setRequests(r => r.filter(x => x !== msg.id));
        push(`${nameOf(msg.id)} left`, true);
        if (wasHost !== R.host) {
          setAskPending(false);
          push(R.host === meId ? 'You are now the host' : `${nameOf(R.host)} is now the host`, true);
        }
        break;
      }
      case 'media': {
        const m = R.members.get(msg.id);
        if (m) R.members.set(msg.id, { ...m, micOn: msg.micOn, camOn: msg.camOn });
        break;
      }
      case 'chat':
        push(msg.text, false, msg.from === meId ? 'You' : msg.name);
        break;
      case 'react': {
        const id = ++uid;
        setReactions(r => [...r, { id, e: msg.emoji, who: nameOf(msg.from), x: 8 + Math.random() * 78 }]);
        later(() => setReactions(r => r.filter(x => x.id !== id)), 2700);
        break;
      }
      case 'url':
        pb.current = { playing: false, time: 0, rate: 1, at: Date.now() };
        setMovieState({ url: msg.url, title: msg.title, local: msg.local });
        setSubs(null); setSubDelay(0);
        setOwn(msg.by === meId ? pendingOwn.current : null); pendingOwn.current = null;
        setPickerOpen(false); setEditingUrl(false); setVidErr(null); setVidDiag(''); setNoSound(false); setPlaying(false); setCur(0); setDur(0); setNeedsTap(false);
        if (msg.shared) {
          setUpload(null);
          push(msg.by === meId ? `“${msg.title}” is uploaded — everyone can watch it now` : `${nameOf(msg.by)} shared “${msg.title}” — it's ready to watch`, true);
        } else if (msg.local) {
          push(msg.by === meId
            ? `You're playing “${msg.title}” from your computer — everyone opens their own copy`
            : `${nameOf(msg.by)} is playing “${msg.title}” — open your own copy to watch`, true);
        } else push(msg.by === meId ? 'You loaded the movie for everyone' : `${nameOf(msg.by)} loaded the movie`, true);
        break;
      case 'uploadReady':
        runUpload(msg.id, msg.chunk);
        break;
      case 'uploadError':
        uploadJob.current = null; pendingOwn.current = null; setUpload(null);
        setUploadErr(msg.reason === 'too-big'
          ? `That file is too big to share — the limit is ${size(msg.max)}.`
          : "The server doesn't have room for a file that big right now.");
        break;
      case 'uploading':
        if (msg.cancelled) {
          setUpload(null);
          push(`Sharing “${msg.name}” was cancelled`, true);
        } else {
          if (!upload) push(msg.by === meId ? `Uploading “${msg.name}” so everyone can watch it…` : `${nameOf(msg.by)} is uploading “${msg.name}” to share with everyone`, true);
          setUpload({ name: msg.name, received: msg.received, size: msg.size, by: msg.by });
        }
        break;
      case 'playback':
        pb.current = { playing: msg.playing, time: msg.time, rate: msg.rate, at: Date.now() };
        applyShared();
        if (msg.action === 'play') push(`${nameOf(msg.by)} played at ${fmt(msg.time)}`, true);
        else if (msg.action === 'pause') push(`${nameOf(msg.by)} paused at ${fmt(msg.time)}`, true);
        else if (msg.action === 'seek') push(`${nameOf(msg.by)} jumped to ${fmt(msg.time)}`, true);
        else if (msg.action === 'rate') push(`${nameOf(msg.by)} set the speed to ${msg.rate}×`, true);
        break;
      case 'subs':
        setSubs(msg.subs); setSubsOn(true); setSubDelay(0); setSubsErr('');
        if (msg.subs) push(msg.by === meId ? `You added subtitles “${msg.subs.name}” for everyone` : `${nameOf(msg.by)} added subtitles “${msg.subs.name}”`, true);
        else push(`${nameOf(msg.by)} removed the subtitles`, true);
        break;
      case 'copy':
        push(`${nameOf(msg.from)} is watching their own copy`, true);
        break;
      case 'request':
        setRequests(r => (r.includes(msg.from) ? r : [...r, msg.from]));
        break;
      case 'declined':
        setAskPending(false);
        push(`${nameOf(msg.by)} said not now`, true);
        break;
      case 'control': {
        R.host = msg.state.host; R.controller = msg.state.controller;
        setRequests(r => r.filter(x => x !== msg.to));
        if (msg.to === meId) setAskPending(false);
        if (msg.how === 'took') push(msg.by === meId ? 'You took back control' : `${nameOf(msg.by)} took back control`, true);
        else if (msg.by === meId) push(`You gave control to ${nameOf(msg.to)}`, true);
        else if (msg.to === meId) push(`${nameOf(msg.by)} gave you control`, true);
        else push(`${nameOf(msg.by)} gave control to ${nameOf(msg.to)}`, true);
        if (R.controller !== meId) applyShared();
        break;
      }
      case 'relayStart':
        relaySender.current?.start();
        break;
      case 'relayRestart':
        relaySender.current?.start(); relaySender.current?.restart();
        break;
      case 'relayStop':
        relaySender.current?.stop();
        break;
      case 'signal':
        meshRef.current?.handle(msg.from, msg.data);
        break;
    }
    rerender();
  };
  const handleRef = useRef(handle);
  handleRef.current = handle;

  // Connect: socket handler, peer mesh, clock and the controller's sync heartbeat.
  useEffect(() => {
    const mesh = new PeerMesh({
      iceServers: welcome.iceServers,
      signal: (to, data) => sock.send({ type: 'signal', to, data }),
      onStream: (id, s) => setRemoteStreams(r => ({ ...r, [id]: s })),
      onGone: id => {
        setRemoteStreams(r => { const n = { ...r }; delete n[id]; return n; });
        setPeerState(r => { const n = { ...r }; delete n[id]; return n; });
      },
      onState: (id, st) => {
        setPeerState(r => ({ ...r, [id]: st }));
      }
    });
    meshRef.current = mesh;
    const sender = new RelaySender(d => sock.sendBinary(d));
    sender.setStream(stream);
    relaySender.current = sender;
    const onBinary = buf => {
      const { flag, from, payload } = parseRelayFrame(buf);
      let player = relayPlayers.current.get(from);
      if (!player) {
        player = new RelayPlayer(url => setRelayUrls(r => ({ ...r, [from]: url })));
        relayPlayers.current.set(from, player);
      }
      player.push(flag, payload);
    };
    sock.listen(m => handleRef.current(m), () => { mesh.close(); sender.stop(); onLeft('lost'); }, onBinary);
    for (const m of welcome.state.members) if (m.id !== meId) mesh.connect(m.id);

    const clockTimer = setInterval(() => setClock(now()), 15000);
    const beat = setInterval(() => {
      const v = videoRef.current;
      if (v && !v.paused && R.controller === meId) share('sync');
    }, HEARTBEAT_MS);
    return () => {
      clearInterval(clockTimer); clearInterval(beat); clearTimeout(seekTimer.current);
      timers.current.forEach(clearTimeout);
      mesh.close();
      sender.stop();
      relayPlayers.current.forEach(p => p.close());
      relayTimers.current.forEach(clearTimeout);
      sock.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { meshRef.current?.setTracks(stream); relaySender.current?.setStream(stream); }, [stream]);
  // Fall back to the server relay for anyone we can't reach directly within 8 seconds.
  const requestRelay = id => {
    if (relayed[id]) return;
    setRelayed(r => ({ ...r, [id]: true }));
    sock.send({ type: 'relayWant', from: id });
  };
  useEffect(() => {
    const timers = relayTimers.current;
    for (const p of [...R.members.values()]) {
      if (p.id === meId || relayed[p.id]) continue;
      const st = peerState[p.id];
      if (forceRelay || st === 'failed') { requestRelay(p.id); continue; }
      if (st === 'connected') { clearTimeout(timers.get(p.id)); timers.delete(p.id); continue; }
      if (!timers.has(p.id)) timers.set(p.id, setTimeout(() => { timers.delete(p.id); requestRelayRef.current(p.id); }, 8000));
    }
  });
  const requestRelayRef = useRef(requestRelay);
  requestRelayRef.current = id => { if (peerState[id] !== 'connected') requestRelay(id); };
  // Subtitles are timed against the video ourselves: the current line is looked up from the
  // video's time minus this person's delay, so changing the delay never touches the cues.
  const cues = useMemo(() => (subs ? parseVtt(subs.vtt) : []), [subs]);
  const [cueText, setCueText] = useState('');
  useEffect(() => {
    if (!cues.length || !subsOn) { setCueText(''); return; }
    let raf;
    const tick = () => {
      const v = videoRef.current;
      const text = v ? cueAt(cues, v.currentTime - subDelay) : '';
      setCueText(prev => (prev === text ? prev : text));
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [cues, subDelay, subsOn]);
  useEffect(() => () => { if (own?.file) URL.revokeObjectURL(own.src); }, [own]);
  const firstMedia = useRef(true);
  useEffect(() => {
    if (firstMedia.current) { firstMedia.current = false; return; }
    sock.send({ type: 'media', micOn, camOn });
  }, [micOn, camOn, sock]);

  useEffect(() => {
    if (chatRef.current) chatRef.current.scrollTop = chatRef.current.scrollHeight;
  }, [msgs.length, panel]);

  // ----- Actions -----
  const iAmHost = R.host === meId;
  const mine = R.controller === meId;

  const setMovie = e => {
    e?.preventDefault();
    const u = urlInput.trim(); if (!u) return;
    sock.send({ type: 'setUrl', url: u });
  };
  const useSample = () => { setUrlInput(SAMPLE); sock.send({ type: 'setUrl', url: SAMPLE }); };
  const changeUrl = () => { setUrlInput(movie.url); setEditingUrl(true); };
  // Host: play a file from this computer; everyone else is asked to open their own copy.
  const hostFile = e => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    pendingOwn.current = { src: URL.createObjectURL(file), label: file.name, file: true };
    sock.send({ type: 'setUrl', local: true, title: file.name });
  };
  // Host: upload a file to the room so everyone streams it from the server.
  const shareFile = e => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    setUploadErr('');
    if (file.size > welcome.maxUpload) { setUploadErr(`That file is too big to share — the limit is ${size(welcome.maxUpload)}.`); return; }
    pendingOwn.current = { src: URL.createObjectURL(file), label: file.name, file: true };
    uploadJob.current = { file, cancelled: false, t0: 0 };
    sock.send({ type: 'startUpload', name: file.name, size: file.size });
  };
  const runUpload = async (id, chunk) => {
    const job = uploadJob.current;
    if (!job) return;
    job.t0 = Date.now();
    let offset = 0, tries = 0;
    while (offset < job.file.size && !job.cancelled) {
      try {
        const r = await fetch(`/upload/${id}?offset=${offset}`, { method: 'PUT', body: job.file.slice(offset, Math.min(offset + chunk, job.file.size)) });
        const body = await r.json().catch(() => ({}));
        if (r.status === 404 || r.status === 413) break;
        if (typeof body.received === 'number') offset = body.received;
        if (r.ok) tries = 0;
        else { if (++tries > 8) break; await sleep(500 * tries); }
      } catch {
        if (job.cancelled || ++tries > 8) break;
        await sleep(1000 * 2 ** Math.min(tries, 4));
      }
    }
    if (offset < job.file.size && !job.cancelled) {
      setUploadErr('The upload stopped — check your connection and share the file again.');
      sock.send({ type: 'cancelUpload' });
    }
    if (uploadJob.current === job) uploadJob.current = null;
  };
  const cancelUpload = () => {
    if (uploadJob.current) uploadJob.current.cancelled = true;
    uploadJob.current = null; pendingOwn.current = null;
    sock.send({ type: 'cancelUpload' });
  };
  const addSubs = async e => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    const vtt = file.size < 900 * 1024 ? toVtt(await file.arrayBuffer()) : null;
    if (!vtt) { setSubsErr('That doesn’t look like an .srt or .vtt subtitle file (or it’s too big).'); return; }
    setSubsErr(''); setCcOpen(false);
    sock.send({ type: 'subs', name: file.name, vtt });
  };
  const useOwn = next => {
    setOwn(next); setPickerOpen(false); setVidErr(null); setVidDiag(''); setNoSound(false);
    sock.send({ type: 'copy', file: next.file });
  };
  const ownFile = e => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (file) useOwn({ src: URL.createObjectURL(file), label: file.name, file: true });
  };
  const ownLinkSubmit = e => {
    e.preventDefault();
    const u = ownLink.trim();
    if (u) useOwn({ src: u, label: u, file: false });
  };

  const togglePlay = () => {
    const v = videoRef.current; if (!v) return;
    if (!mine) { if (needsTap) applyShared(); return; }
    if (v.paused) v.play().catch(() => {}); else v.pause();
  };
  const onPlay = () => {
    setPlaying(true);
    if (quiet.current) { quiet.current = false; return; }
    if (!iControl()) return;
    push(`You played at ${fmt(videoRef.current?.currentTime)} — synced for everyone`, true);
    share('play');
  };
  const onPause = () => {
    setPlaying(false);
    if (quiet.current) { quiet.current = false; return; }
    if (!iControl()) return;
    push(`You paused at ${fmt(videoRef.current?.currentTime)}`, true);
    share('pause');
  };
  // Speed is part of the shared playback state, so only the person in control can change it.
  const onRateChange = e => {
    const r = e.target.playbackRate;
    setRateState(r);
    if (quietRate.current) { quietRate.current = false; return; }
    if (!iControl()) return;
    push(`You set the speed to ${r}× for everyone`, true);
    share('rate');
  };
  const setSpeed = r => {
    setSpeedOpen(false);
    const v = videoRef.current;
    if (v && mine && v.playbackRate !== r) v.playbackRate = r;
  };
  const seek = e => {
    if (!mine) return;
    const t = +e.target.value;
    const v = videoRef.current; if (v) v.currentTime = t;
    setCur(t);
    clearTimeout(seekTimer.current);
    seekTimer.current = setTimeout(() => { push(`You jumped to ${fmt(t)}`, true); share('seek', t); }, 250);
  };
  // Browsers open many .mkv files but silently skip audio they can't decode (AC3, DTS…).
  const checkSound = () => {
    if (!isMkv(srcName)) return;
    later(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.currentTime < 1) return;
      if (v.webkitAudioDecodedByteCount === 0 || v.mozHasAudio === false) setNoSound(true);
    }, 3000);
  };
  const onMeta = e => {
    const v = e.target;
    setDur(v.duration || 0);
    if (v.videoWidth === 0) setVidErr('video');
    applyShared(true);
  };
  const onVideoError = e => {
    const err = e.target.error;
    setVidErr(own?.file ? 'file' : err?.code === 4 && isMkv(srcName) ? 'mkv' : 'link');
    // Collect details the person can screenshot when a link won't play.
    const v = document.createElement('video');
    const can = ['video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 'video/webm; codecs="vp9, opus"', 'video/x-matroska']
      .map(t => `${t.split(';')[0].split('/')[1]}:${v.canPlayType(t) || 'no'}`).join(' ');
    const base = `Error ${err?.code ?? '?'} ${err?.message || ''} · ${can} · ${navigator.userAgent} · build ${__BUILD__}`;
    setVidDiag(base);
    fetch(src, { headers: { Range: 'bytes=0-1' }, referrerPolicy: 'no-referrer' })
      .then(r => setVidDiag(`HTTP ${r.status} ${r.headers.get('content-type') || ''} · ${base}`))
      .catch(() => setVidDiag(`HTTP check refused (cross-site or network) · ${base}`));
  };

  const fullscreen = () => {
    const el = playerRef.current, v = videoRef.current;
    if (el?.requestFullscreen) el.requestFullscreen().catch(() => {});
    else if (v?.webkitEnterFullscreen) v.webkitEnterFullscreen();
  };

  const giveControl = id => sock.send({ type: 'giveControl', to: id });
  const answer = (id, allow) => {
    sock.send({ type: 'answerRequest', to: id, allow });
    setRequests(r => r.filter(x => x !== id));
    if (!allow) push(`You declined ${nameOf(id)}'s request`, true);
  };
  const takeBack = () => sock.send({ type: 'takeBack' });
  const askControl = () => {
    setAskPending(true);
    push(`You asked ${nameOf(R.host)} for control`, true);
    sock.send({ type: 'askControl' });
  };
  const react = e => sock.send({ type: 'react', emoji: e });

  const copyLink = () => {
    const link = location.href.split('#')[0] + '#room-' + code;
    try { navigator.clipboard.writeText(link).catch(() => {}); } catch { /* ignore */ }
    setCopied(true); later(() => setCopied(false), 1600);
  };
  const send = () => {
    const t = draft.trim(); if (!t) return;
    setDraft('');
    sock.send({ type: 'chat', text: t });
  };
  const leave = () => {
    sock.send({ type: 'leave' });
    onLeft('left');
  };
  const setPanel = p => {
    const next = panel === p ? null : p;
    if (next === 'chat' || panel === 'chat') setSeenCount(msgs.length);
    setPanelState(next);
  };
  const closePanel = () => { setPanelState(null); setSeenCount(msgs.length); };

  // ----- Derived view values -----
  const others = [...R.members.values()].filter(m => m.id !== meId);
  const role = id => [R.host === id ? 'Host' : '', R.controller === id ? 'In control' : ''].filter(Boolean).join(' · ');
  const suffix = id => (R.controller === id ? ' · in control' : R.host === id ? ' · host' : '');
  const chatOpen = panel === 'chat';
  const unread = chatOpen ? 0 : Math.max(0, msgs.length - seenCount);
  const hasMovie = movie.local || !!movie.url;
  const src = own?.src || (movie.local ? '' : movie.url);
  const srcName = own?.label || movie.url;
  const showPaste = iAmHost && (!hasMovie || editingUrl);
  const showWaiting = !hasMovie && !iAmHost;
  const showUpload = !!upload && (!hasMovie || showPaste);
  const showPicker = !showPaste && hasMovie && (!src || pickerOpen);
  const uploadPct = upload ? Math.floor((upload.received / upload.size) * 100) : 0;
  const uploadEta = (() => {
    const job = uploadJob.current;
    if (!upload || !job?.t0 || upload.received === 0) return '';
    const secs = (Date.now() - job.t0) / 1000, rate = upload.received / secs;
    const left = (upload.size - upload.received) / rate;
    return ` · ${mb(rate)}/s · about ${left > 90 ? `${Math.ceil(left / 60)} min` : `${Math.ceil(left)} s`} left`;
  })();
  const hasUrl = !!src && !showPaste && !showPicker;
  const showBigPlay = !vidErr && ((mine && !playing && cur === 0) || (!mine && needsTap));
  const tilesSide = tiles === 'side' && !panel;
  const count = others.length + 1;

  const tileList = (
    <>
      <div className="tile">
        {camOn && stream
          ? <SelfVideo stream={stream} className="mirror" />
          : <span className="avatar tile-avatar" style={{ background: SELF_COLOR }}>{initial}</span>}
        <span className="tile-name">You{suffix(meId)}</span>
        {!micOn && <span className="tile-muted"><MutedBadgeIcon /></span>}
      </div>
      {others.map(p => (
        <div className="tile" key={p.id}>
          {relayed[p.id] && relayUrls[p.id] && (
            // Kept mounted while the camera is off so their voice keeps playing.
            <RelayVideo url={relayUrls[p.id]} player={relayPlayers.current.get(p.id)} hidden={!p.camOn} />
          )}
          {!relayed[p.id] && p.camOn && remoteStreams[p.id] && <StreamVideo stream={remoteStreams[p.id]} />}
          {!(p.camOn && (relayed[p.id] ? relayUrls[p.id] : remoteStreams[p.id])) && <span className="avatar tile-avatar" style={{ background: p.color }}>{(p.name[0] || '?').toUpperCase()}</span>}
          <span className="tile-name">{p.name}{suffix(p.id)}</span>
          {relayed[p.id]
            ? <span className="tile-status">Via server</span>
            : (peerState[p.id] === 'connecting' || peerState[p.id] === 'new' || peerState[p.id] === 'failed') && <span className="tile-status">Connecting…</span>}
          {!p.micOn && <span className="tile-muted"><MutedBadgeIcon /></span>}
        </div>
      ))}
    </>
  );

  return (
    <div className="room">
      {others.map(p => !relayed[p.id] && remoteStreams[p.id] && <StreamAudio key={p.id} stream={remoteStreams[p.id]} />)}
      <div className="stage">
        <div className="stage-main">
          <div className="player" ref={playerRef}>
            {showUpload && (
              <div className="overlay-msg upload">
                <h2>{upload.by === meId ? `Uploading “${upload.name}”` : `${nameOf(upload.by)} is sharing “${upload.name}”`}</h2>
                <div className="progress"><span style={{ width: `${uploadPct}%` }} /></div>
                <p>{uploadPct}% of {size(upload.size)}{upload.by === meId ? uploadEta : ''}</p>
                <p className="fine-dark">{upload.by === meId ? 'Keep this tab open until it finishes. Everyone can start watching as soon as it’s done.' : 'It will start here for you automatically once it’s uploaded.'}</p>
                {upload.by === meId && <button className="btn-ghost-light" onClick={cancelUpload}>Cancel</button>}
              </div>
            )}
            {showPaste && !showUpload && (
              <form className="paste" onSubmit={setMovie}>
                <div className="paste-kicker">You're the host</div>
                <h2>Paste a movie link to start watching.</h2>
                <div className="paste-row">
                  <input placeholder="https://…/movie.mp4" value={urlInput} onChange={e => setUrlInput(e.target.value)} />
                  <button type="submit" className="btn-light">Load for everyone</button>
                </div>
                <div className="paste-or">
                  <span>or</span>
                  <label className="file-btn"><FolderIcon />Share a file from this computer<input type="file" accept="video/*,.mkv" hidden onChange={shareFile} /></label>
                  <span>It's uploaded to this room so everyone can watch, and deleted when the room closes.</span>
                </div>
                {uploadErr && <p className="paste-err">{uploadErr}</p>}
                <div className="paste-hint">
                  <span>Direct links (.mp4, .webm, .mkv) work best.</span>
                  <button type="button" className="link-light" onClick={useSample}>Try a sample movie</button>
                  <label className="link-light">Everyone already has the file?<input type="file" accept="video/*,.mkv" hidden onChange={hostFile} /></label>
                  {editingUrl && hasMovie && <button type="button" className="link-light" onClick={() => setEditingUrl(false)}>Keep current movie</button>}
                </div>
              </form>
            )}
            {showWaiting && !showUpload && (
              <div className="overlay-msg">
                <h2>{nameOf(R.host)} is picking the movie</h2>
                <p>It will start here for you automatically.</p>
              </div>
            )}
            {showPicker && (
              <form className="paste" onSubmit={ownLinkSubmit}>
                <div className="paste-kicker">{movie.local ? `${nameOf(R.host)} is playing a file from their computer` : 'Use your own copy'}</div>
                <h2>{movie.local ? `Open your copy of “${movie.title}”` : 'Open your own copy of the movie'}</h2>
                <div className="paste-or">
                  <label className="file-btn"><FolderIcon />Choose a file<input type="file" accept="video/*,.mkv" hidden onChange={ownFile} /></label>
                  <span>Pick the same movie on your computer. Nothing is uploaded — only play, pause and seek are shared.</span>
                </div>
                <div className="paste-row">
                  <input placeholder="…or paste your own link to it" value={ownLink} onChange={e => setOwnLink(e.target.value)} />
                  <button type="submit" className="btn-light">Use this link</button>
                </div>
                <div className="paste-hint">
                  {pickerOpen && src && <button type="button" className="link-light" onClick={() => setPickerOpen(false)}>Cancel</button>}
                  {own && !movie.local && movie.url && <button type="button" className="link-light" onClick={() => { setOwn(null); setPickerOpen(false); setVidErr(null); }}>Go back to the room’s link</button>}
                </div>
              </form>
            )}
            {hasUrl && (
              <>
                <video
                  key={src} ref={videoRef} className="movie" src={src} playsInline preload="auto"
                  onClick={togglePlay} onPlay={onPlay} onPause={onPause}
                  onTimeUpdate={e => setCur(e.target.currentTime)}
                  onPlaying={checkSound} onLoadedMetadata={onMeta} onError={onVideoError} onRateChange={onRateChange}
                >
                </video>
                {subsOn && cueText && <div className="subtitle"><span dir="auto">{cueText}</span></div>}
                {showBigPlay && (
                  <>
                    <button className="big-play" onClick={togglePlay} title={mine ? 'Play for everyone' : 'Start playback'}><PlayIcon size={32} /></button>
                    {!mine && <span className="big-play-label">Tap to catch up with {nameOf(R.controller)}</span>}
                  </>
                )}
                {upload && !showUpload && (
                  <div className="notice"><span>{upload.by === meId ? 'Uploading' : `${nameOf(upload.by)} is sharing`} “{upload.name}” — {uploadPct}%</span></div>
                )}
                {noSound && !vidErr && !upload && (
                  <div className="notice">
                    <span>No sound? This .mkv’s audio is probably AC3 or DTS, which browsers can’t play. Use a version with AAC or Opus audio.</span>
                    <button className="panel-close" onClick={() => setNoSound(false)} title="Dismiss"><CloseIcon /></button>
                  </div>
                )}
                {vidErr && (
                  <div className="overlay-msg err">
                    <h3>{VIDEO_ERRORS[vidErr][0]}</h3>
                    <p>{VIDEO_ERRORS[vidErr][1]}</p>
                    {vidDiag && <code className="diag">{vidDiag}</code>}
                    <div className="err-actions">
                      <button className="btn-light" onClick={() => setPickerOpen(true)}>Use my own copy</button>
                      {iAmHost && !movie.local && <button className="btn-ghost-light" onClick={changeUrl}>Try another link</button>}
                    </div>
                  </div>
                )}
                {speedOpen && mine && (
                  <div className="speed-menu">
                    <div className="cc-title">Speed for everyone</div>
                    {[0.5, 0.75, 1, 1.25, 1.5, 2].map(r => (
                      <button key={r} className={r === rate ? 'on' : ''} onClick={() => setSpeed(r)}>{r === 1 ? 'Normal' : `${r}×`}</button>
                    ))}
                  </div>
                )}
                {ccOpen && (
                  <div className="cc-menu">
                    <div className="cc-title">Subtitles</div>
                    {subs ? (
                      <>
                        <div className="cc-name" title={subs.name}>{subs.name}</div>
                        <label className="cc-row"><input type="checkbox" checked={subsOn} onChange={e => setSubsOn(e.target.checked)} /> Show subtitles</label>
                        <div className="cc-row">
                          <span>Delay</span>
                          <button onClick={() => setSubDelay(d => +(d - 0.5).toFixed(1))} title="Show earlier">−0.5s</button>
                          <span className="cc-delay">{subDelay > 0 ? '+' : ''}{subDelay.toFixed(1)}s</span>
                          <button onClick={() => setSubDelay(d => +(d + 0.5).toFixed(1))} title="Show later">+0.5s</button>
                        </div>
                        <div className="cc-actions">
                          <label className="link-light">Replace…<input type="file" accept=".srt,.vtt" hidden onChange={addSubs} /></label>
                          <button className="link-light" onClick={() => { sock.send({ type: 'subs', vtt: '' }); setCcOpen(false); }}>Remove for everyone</button>
                        </div>
                      </>
                    ) : (
                      <label className="file-btn"><CaptionsIcon />Add subtitles (.srt, .vtt)<input type="file" accept=".srt,.vtt" hidden onChange={addSubs} /></label>
                    )}
                    {subsErr && <p className="paste-err">{subsErr}</p>}
                    <p className="cc-note">Shared with everyone in the room. Subtitles built into an .mkv can’t be shown by browsers — use a separate .srt file.</p>
                  </div>
                )}
                <div className="controls">
                  <button className="icon-btn" onClick={togglePlay} disabled={!mine} title="Play / pause">
                    {playing ? <PauseIcon /> : <PlayIcon size={20} />}
                  </button>
                  <span className="time">{fmt(cur)} / {fmt(dur)}</span>
                  <input className="scrub" type="range" min="0" max={dur || 0} step="0.1" value={cur} onChange={seek} disabled={!mine} aria-label="Seek" />
                  <span className={'chip' + (mine ? ' on' : '')}>{mine ? "You're in control" : `${nameOf(R.controller)} is in control`}</span>
                  <button className="speed-btn" onClick={() => setSpeedOpen(!speedOpen)} disabled={!mine} title={mine ? 'Playback speed (for everyone)' : `Speed is set by ${nameOf(R.controller)}`}>{rate}×</button>
                  <button className={'icon-btn' + (subs && subsOn ? ' cc-on' : '')} onClick={() => setCcOpen(!ccOpen)} title="Subtitles"><CaptionsIcon /></button>
                  <button className="icon-btn" onClick={() => setPickerOpen(true)} title="Use my own copy"><FolderIcon /></button>
                  {iAmHost && <button className="icon-btn" onClick={changeUrl} title="Change movie"><LinkIcon /></button>}
                  <button className="icon-btn" onClick={fullscreen} title="Full screen"><FullscreenIcon /></button>
                </div>
              </>
            )}
            <div className="reactions">
              {reactions.map(r => (
                <div key={r.id} className="reaction" style={{ left: r.x + '%' }}>
                  <span className="reaction-emoji">{r.e}</span>
                  <span className="reaction-who">{r.who}</span>
                </div>
              ))}
            </div>
            {requests.length > 0 && (
              <div className="requests">
                {requests.map(id => {
                  const p = R.members.get(id);
                  if (!p) return null;
                  return (
                    <div className="request" key={id}>
                      <div className="request-head">
                        <span className="avatar" style={{ width: 36, height: 36, background: p.color }}>{(p.name[0] || '?').toUpperCase()}</span>
                        <span><strong>{p.name}</strong> wants to control the movie</span>
                      </div>
                      <div className="request-actions">
                        <button className="btn-ghost-light" onClick={() => answer(id, false)}>Not now</button>
                        <button className="btn-light" onClick={() => answer(id, true)}>Give control</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {!tilesSide && <div className="tiles-below">{tileList}</div>}
        </div>
        {tilesSide && <div className="tiles-side">{tileList}</div>}
        {panel && (
          <aside className="panel">
            <div className="panel-head">
              <span className="panel-title">{chatOpen ? 'In-room messages' : 'People'}</span>
              <button className="panel-close" onClick={closePanel} title="Close"><CloseIcon /></button>
            </div>
            {panel === 'people' && (
              <div className="people-list">
                <div className="people-heading">IN THE ROOM · {count}</div>
                <div className="person">
                  <span className="avatar" style={{ background: SELF_COLOR }}>{initial}</span>
                  <div className="person-body"><div className="person-name">{name} (you)</div>{role(meId) && <div className="person-role">{role(meId)}</div>}</div>
                </div>
                {others.map(p => (
                  <div className="person other" key={p.id}>
                    <span className="avatar" style={{ background: p.color }}>{(p.name[0] || '?').toUpperCase()}</span>
                    <div className="person-body"><div className="person-name">{p.name}</div>{role(p.id) && <div className="person-role">{role(p.id)}</div>}</div>
                    {iAmHost && R.controller !== p.id && <button className="btn-give" onClick={() => giveControl(p.id)}>Give control</button>}
                  </div>
                ))}
              </div>
            )}
            {chatOpen && (
              <>
                <div className="chat-note">Messages are only visible to people in the room and are deleted when it closes.</div>
                <div className="chat-log" ref={chatRef}>
                  {msgs.map(m => (m.sys
                    ? <div key={m.id} className="chat-sys">{m.text}</div>
                    : (
                      <div key={m.id} className="chat-msg">
                        <div className="chat-meta"><strong>{m.who}</strong><span>{m.time}</span></div>
                        <div className="chat-text">{m.text}</div>
                      </div>
                    )))}
                </div>
                <div className="composer-wrap">
                  <div className="composer">
                    <input placeholder="Send a message" value={draft} maxLength={2000} onChange={e => setDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); send(); } }} />
                    <button onClick={send} title="Send"><SendIcon /></button>
                  </div>
                </div>
              </>
            )}
          </aside>
        )}
      </div>

      <div className="bar">
        <div className="bar-left">
          <span>{clock}</span><span className="bar-sep" />
          <span className="bar-code">{code}</span>
          <button className="btn-copy" onClick={copyLink} title="Copy room link"><CopyIcon />{copied ? 'Copied' : 'Copy link'}</button>
        </div>
        <div className="bar-center">
          <button onClick={toggleMic} title={micOn ? 'Turn off microphone' : 'Turn on microphone'} className={'cbtn ' + (micOn ? 'hov' : 'red')}><MicIcon off={!micOn} /></button>
          <button onClick={toggleCam} title={camOn ? 'Turn off camera' : 'Turn on camera'} className={'cbtn ' + (camOn ? 'hov' : 'red')}><CamIcon off={!camOn} /></button>
          <button onClick={() => setReactOpen(!reactOpen)} title="Send a reaction" className={'cbtn' + (reactOpen ? ' on' : '')}><SmileIcon /></button>
          {!iAmHost && !mine && !askPending && <button className="pill" onClick={askControl}><HandIcon />Ask for control</button>}
          {askPending && <span className="pill-wait">Asking {nameOf(R.host)}…</span>}
          {iAmHost && !mine && <button className="pill" onClick={takeBack}>Take back control</button>}
          <button onClick={leave} title="Leave room" className="cbtn red leave"><HangUpIcon /></button>
          {reactOpen && (
            <div className="emoji-pop">
              {EMOJI.map(e => <button key={e} onClick={() => react(e)}>{e}</button>)}
            </div>
          )}
        </div>
        <div className="bar-right">
          <button onClick={() => setTiles(tiles === 'side' ? 'below' : 'side')} title={tiles === 'side' ? 'Show cameras below the movie' : 'Show cameras beside the movie'} className="cbtn ghost"><LayoutIcon /></button>
          <button onClick={() => setPanel('people')} title="People" className={'cbtn' + (panel === 'people' ? ' on' : '')}>
            <PeopleIcon />
            <span className="badge">{count}</span>
          </button>
          <button onClick={() => setPanel('chat')} title="Chat" className={'cbtn' + (chatOpen ? ' on' : '')}>
            <ChatIcon />
            {unread > 0 && <span className="badge unread">{unread}</span>}
          </button>
        </div>
      </div>
    </div>
  );
}

function RelayVideo({ url, player, hidden }) {
  const attach = el => { if (player) player.el = el; };
  return <video ref={attach} src={url} autoPlay playsInline style={hidden ? { opacity: 0 } : undefined} />;
}
