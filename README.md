# Watch Together

A desktop app (Windows & macOS) built so you can **download movies & shows locally** from Jellyfin and **watch them in sync together** using **mpv (libmpv)** — no streaming lag on slow hostel Wi-Fi, no separate Syncplay app to juggle.

- **One login** (your Jellyfin username & password) signs you into both **Jellyfin** (library + SyncPlay) and **Seerr** (discover & request). Passwords are never saved; tokens/cookies are encrypted with OS keychain (`safeStorage`).
- **One-click downloads** with queue, speed, ETA, HTTP `Range` pause/resume, automatic resume after Wi-Fi drops or app restarts, external subtitles fetched alongside, and quality choices:
  - **1080p Smaller** (~4.5–6 Mbps via NVENC companion transcoder)
  - **720p Compact** (~2.2–3 Mbps via NVENC companion transcoder)
  - **Original** (direct Jellyfin source file)
- **Bundled mpv (libmpv)** hardware-accelerated playback (`--hwdec=auto-safe`) with full codec & styled ASS/SRT subtitle support, track switching, and automatic Jellyfin watched/resume sync.
- **Native Jellyfin SyncPlay**: plays your local copy in mpv while staying tightly in sync (NTP server clock sync + smooth speed-nudge drift correction + seek for large jumps) with anyone watching from **Watch Together**, **Jellyfin Web**, **Jellyfin Mobile/TV**, or **PC Control**.

---

## Amrita's 3-Step Setup (Windows)

1. **Make sure Tailscale is logged in and connected** on your laptop.
2. **Download and run `Watch-Together-Setup-<version>.exe`** from [GitHub Releases](https://github.com/ayushneekhar/watch-together/releases/latest) (mpv is already bundled — nothing else to install).
3. **Open Watch Together and sign in** with your Jellyfin username (`amrita`) and password. The server URL is already filled in.

### Watching a movie or episode
1. Browse **Library** (or request something new in **Discover**).
2. Open a movie or episode, pick **1080p Smaller** or **720p Compact** (great for slow Wi-Fi), and click **Download**.
3. **Already have it downloaded?** Click **I Already Have This File** on any movie/episode — or open **Downloads → Link Existing Folder** to scan an entire folder of movies/episodes and auto-match them to Jellyfin in one click (your files stay untouched and are never deleted if you unlink).
4. Once downloaded or linked, click **Watch with Ayush** — it plays your local copy in mpv and automatically creates or joins the shared Watch Together room.

---

## How Ayush Joins

You can join from **anywhere** — every client shares the exact same Jellyfin SyncPlay room:

- **Watch Together app (macOS or Windows)**: Install the `.dmg` (Apple Silicon or Intel, mpv bundled) or Windows `.exe` from [GitHub Releases](https://github.com/ayushneekhar/watch-together/releases/latest), sign in as `ayush`, and click **Join Room** in the top banner (or **Watch with Ayush** on the same title).
  - **macOS first-launch note** (unsigned build): after dragging `Watch Together.app` into `/Applications`, run once in Terminal:
    ```bash
    xattr -cr "/Applications/Watch Together.app"
    ```
- **Stock Jellyfin Web / Mobile / Android TV**: Open Jellyfin, click the **SyncPlay (group)** icon in the top bar, and join the open **"Watch Together"** group — Jellyfin streams normally to you while Amrita plays her local file in sync.
- **PC Control**: Join the same Jellyfin SyncPlay group directly.

---

## Companion NVENC Transcoder Service (`server/`)

The `server/` directory contains a lightweight Node.js service running on the Linux media server (`systemd` user unit) that transcodes items on demand with `jellyfin-ffmpeg` + NVIDIA NVENC (`h264_nvenc`, automatic `libx264` fallback), preserving **all audio tracks** and **all text subtitles** (plus ASS font attachments) in MKV, capped by an LRU disk cache (`MAX_CACHE_BYTES`, default 20 GiB).

- **Auth**: Every API & file request validates the caller's Jellyfin token against `GET /Users/Me` (no shared admin keys).
- **Network**: Bound to `127.0.0.1:8925` and exposed privately to the tailnet via `tailscale serve --bg --https=8925 http://127.0.0.1:8925`.
- **Service**: [`server/watch-together-transcoder.service`](server/watch-together-transcoder.service).

```bash
npm run build:server
cp server/watch-together-transcoder.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now watch-together-transcoder.service
tailscale serve --bg --https=8925 http://127.0.0.1:8925
```

---

## Development

```bash
npm install
npm run typecheck
npm run lint
npm test
npm run build
```

Releases are built automatically via [`.github/workflows/release.yml`](.github/workflows/release.yml) on `v*` tags or `workflow_dispatch`, publishing Windows NSIS (`.exe` + `latest.yml`) and macOS Apple Silicon & Intel (`.dmg` / `.zip` + `latest-mac.yml`) with auto-updates via `electron-updater`.
