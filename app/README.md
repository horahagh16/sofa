# Sofa — watch a movie together

This is the working version of the `Watch Together v3` design in `../project/`. Each room has its own link. In the room, the host pastes a direct video URL and everyone's player stays in sync. People can chat, send emoji reactions and see each other on camera. Nothing is stored anywhere: a room and its chat exist only in the server's memory and disappear when the last person leaves.

## How it works

- **Front end** (`src/`): React and Vite. It covers the four screens from the design: Home, Join, Room and Left.
- **Room server** (`server/index.js`): a single Node process. It serves the built front end and runs a WebSocket at `/ws`. The WebSocket passes along chat, reactions, play/pause/seek, control handovers, join and leave events, and WebRTC signalling. The first person into a room becomes the host. If the host leaves, the next person in the room takes over. A room holds at most 4 people.
- **Cameras and mics**: peer-to-peer WebRTC, with every person connected directly to every other person. Video and audio go straight between browsers and never reach the server.
- **Movie source**: the host can do one of three things.
  - **Paste a direct link.**
  - **Share a file from their computer.** The file is uploaded in 8 MB chunks to a temporary file on the server. Everyone streams it from there (with seeking), while the host plays their own local copy. The file is deleted when the host replaces the movie, cancels the upload, or the room empties. It is also wiped when the server restarts. The limit is `MAX_UPLOAD_GB` (4 GB by default), and the server's free disk space is checked first.
  - **Have everyone open their own copy.** Only the file name is shared.

  Anyone can also switch to their own file or link at any time.
- **Subtitles**: anyone can add an `.srt` or `.vtt` file from the subtitles button in the player. It is shared with everyone in the room and kept in memory until the movie changes or the room closes. Files saved as Windows-1256, as many Persian and Arabic subtitles are, are decoded automatically. Each person can hide the subtitles or shift them by 0.5 s steps for themselves. The app times the lines against the video itself, so changing the delay never changes the file. Subtitles built into `.mkv` files can't be read by browsers.
- **Camera fallback through the server**: if two browsers can't connect directly within 8 seconds, each one records its camera and mic in small WebM pieces (about 280 kbit/s). It sends them over the room's WebSocket, and the server forwards them only to whoever asked. The tile then shows "Via server". This works wherever the site itself loads, with no TURN server needed. It does use the server's bandwidth: about 125 MB per person, per viewer, per hour. Add `?relay=1` to the page address to force it.
- **Speed**: whoever is in control can set the speed (0.5×–2×) for everyone. It is part of the shared playback state, so people joining late get it too.
- **Playback**: each browser loads the movie URL itself. Only the person in control sends play, pause and seek, plus a sync heartbeat every 4 seconds. The other players correct themselves when they drift more than 0.75 seconds. If a browser blocks autoplay, the viewer sees a "Tap to catch up" button.

## Run locally

```bash
npm install
npm run build && npm start       # http://localhost:8787
# or, while developing:
npm run dev                      # Vite on :5173, proxies /ws to the server on :8787
```

## Deploy

The app is one Node process that needs WebSocket support. It runs on any host that can run Node or a Docker container, such as Render, Fly.io or Railway. Serverless hosts like Vercel can't keep the WebSocket open, so they won't work.

- **Render**: create a new Web Service from this repo, set *Root Directory* to `app`, use the build command `npm install && npm run build` and the start command `npm start`.
- **Fly.io**: run `cd app && fly launch`. It uses the included `Dockerfile` and listens on `PORT` (8787 by default).

Run a **single instance**, because rooms live in that process's memory.

Browsers only allow camera access on HTTPS or `localhost`. The hosts above provide HTTPS automatically.

### TURN server (needed for cameras across most networks)

If each person sees only their own camera, the browsers couldn't connect directly, and the tile shows "Can't connect video". A TURN relay fixes this.

STUN alone (Cloudflare and Google STUN are built in) connects some home networks. Some people sit behind strict firewalls or mobile carrier networks, and their cameras will only connect through a TURN relay. For example, create a free account at metered.ca, open its TURN server page, and copy the URLs, username and credential it shows. Then set them in Render under **Environment**:

```
TURN_URL=turn:turn.example.com:3478,turns:turn.example.com:5349
TURN_USERNAME=...
TURN_CREDENTIAL=...
```

## Known limits

- The movie link must point directly to a video file the browser can play: `.mp4`, `.webm`, `.mkv`, or `.m3u8` in Safari. YouTube pages, links from sites that block other sites from using them, and DRM-protected streams won't play.
- `.mkv` is a container, so whether a file plays depends on what's inside it:
  - **Plays in Chrome and Edge:** H.264, VP9 or AV1 video with AAC, Opus or MP3 audio. Safari can't open `.mkv` at all.
  - **HEVC (H.265) video:** most browsers play the sound with a black picture. The app detects this and says so.
  - **AC3 or DTS audio** (common in movie rips): the video plays silently. The app shows a "No sound?" notice.
  - To fix a file, convert it once with `ffmpeg -i in.mkv -c:v copy -c:a aac out.mp4`. If the video is HEVC, use `-c:v libx264` instead of `-c:v copy`.
- The full-mesh video setup works well for 2–4 people, which is why rooms are capped at 4.
