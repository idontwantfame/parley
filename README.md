<p align="center">
  <img src="./assets/banner.png" width="820" alt="Parley — self-hosted Discord meeting notes" />
</p>

<p align="center">
  <b>Parley</b> records your Discord voice meetings, transcribes them per-speaker on your own machine,
  and posts structured AI meeting notes straight into a thread.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D22.20-339933?logo=node.js&logoColor=white" alt="Node >= 22.20" />
  <img src="https://img.shields.io/badge/python-3.10%2B-3776AB?logo=python&logoColor=white" alt="Python 3.10+" />
  <img src="https://img.shields.io/badge/license-ISC-5865F2" alt="License: ISC" />
  <img src="https://img.shields.io/badge/PRs-welcome-23A559" alt="PRs welcome" />
  <img src="https://img.shields.io/badge/self--hosted-100%25-0A0B0F" alt="Self-hosted" />
</p>

<p align="center">
  <a href="https://sakethkanchi.github.io/parley-landing/"><b>🌐 Website</b></a> ·
  <a href="#-demo"><b>🎬 Demo</b></a> ·
  <a href="#-the-web-dashboard"><b>🖥️ Dashboard</b></a> ·
  <a href="#-quick-start-docker"><b>🐳 Quick start</b></a> ·
  <a href="#-installation"><b>🚀 Install</b></a> ·
  <a href="#-commands"><b>💬 Commands</b></a> ·
  <a href="#-privacy--consent"><b>🔒 Privacy</b></a>
</p>

---

## 🎬 Demo

<p align="center">
  <a href="https://streamable.com/joqv9e">
    <img src="./assets/parley-demo-poster.png" width="820" alt="Watch the Parley demo — a live meeting becomes structured notes" />
  </a>
</p>

<p align="center">
  <a href="https://streamable.com/joqv9e"><b>▶ Watch the 20s demo</b></a>
</p>

<p align="center">
  <i>A live voice meeting becomes a per-speaker transcript, then structured notes — TL;DR, decisions, action items, talk-time — posted to a thread. All transcribed locally.</i>
</p>

---

## 🖥️ The web dashboard

Notes land in Discord, but the **self-hosted web admin** is where you live with them: browse every meeting, read full notes, work the action-item list, watch talk-time analytics, search transcripts, and configure the bot from the browser. Dark by default, light when you want it.

<p align="center">
  <img src="./assets/screenshots/dashboard-dark.webp" width="820" alt="Parley dashboard — meeting counts, activity chart, top speakers, recent meetings" />
</p>

<table>
  <tr>
    <td width="50%"><img src="./assets/screenshots/meetings-dark.webp" alt="Meetings browser — a card per meeting with a TL;DR and talk-time split" /></td>
    <td width="50%"><img src="./assets/screenshots/reading-dark.webp" alt="A single meeting — TL;DR, topics, decisions, open questions, action items" /></td>
  </tr>
  <tr>
    <td align="center"><b>Meetings</b> — every recording, with a TL;DR and talk-time split per card</td>
    <td align="center"><b>Notes</b> — topics, decisions, open questions, and action items per meeting</td>
  </tr>
  <tr>
    <td width="50%"><img src="./assets/screenshots/analytics-dark.webp" alt="Analytics — meetings per day, talk-time and words-spoken leaderboards" /></td>
    <td width="50%"><img src="./assets/screenshots/search-dark.webp" alt="Full-text search — matched phrase highlighted, linking to each meeting" /></td>
  </tr>
  <tr>
    <td align="center"><b>Analytics</b> — meetings per day, talk-time and word leaderboards</td>
    <td align="center"><b>Search</b> — full-text across every transcript, jump to the moment</td>
  </tr>
  <tr>
    <td width="50%"><img src="./assets/screenshots/actions-dark.webp" alt="Action items — open tasks across meetings, filterable by person" /></td>
    <td width="50%"><img src="./assets/screenshots/dashboard-light.webp" alt="The dashboard in light mode" /></td>
  </tr>
  <tr>
    <td align="center"><b>Action items</b> — a live to-do list from every meeting, filterable by person</td>
    <td align="center"><b>Light mode</b> — an equally polished alternative</td>
  </tr>
</table>

> Screenshots use a demo server with fictional data. The dashboard ships with the bot — `npm run web:build` once, then `npm start` (see [Running](#-running)). With Docker it's already running.

---

A fully self-hosted alternative to Otter/Fathom/Fireflies, built for Discord. Audio is transcribed locally — only the final transcript text ever leaves your machine (to the summarizer you choose, or nowhere at all if you run a local model). No SaaS account, no per-seat pricing, no cloud recording.

## Table of contents

- [Demo](#-demo)
- [The web dashboard](#-the-web-dashboard)
- [Features](#-features)
- [How it works](#-how-it-works)
- [Quick start (Docker)](#-quick-start-docker)
- [Where to host it](#-where-to-host-it)
- [Prerequisites](#-prerequisites)
- [Installation](#-installation)
- [Running](#-running)
- [Commands](#-commands)
- [Configuration](#-configuration)
- [Supported summarizers](#-supported-summarizers)
- [Importing recordings](#-importing-recordings)
- [Privacy & consent](#-privacy--consent)
- [Single sign-on (OIDC)](#-single-sign-on-oidc)
- [Development](#-development)
- [Contributing](#-contributing)
- [License](#-license)

## ✨ Features

- **Per-speaker transcripts, no ML diarization.** Discord delivers a separate audio stream per user, so every utterance is attributed to the right person exactly — not guessed.
- **Structured AI notes.** A short title naming what the meeting was about, TL;DR, topic sections, decisions, open questions, and **action items grouped by the person responsible**, plus per-speaker talk-time stats. The title heads the Discord post, the thread name and the dashboard cards; an untitled meeting shows its date.
- **Full web dashboard.** A local control panel to browse meetings, read notes, work the action-item list, see talk-time analytics, search transcripts, and configure everything. Connect your Discord bot and edit settings right from the browser — no editing files.
- **Live view.** Watch in-progress recordings from the dashboard — who's in the room, elapsed time, one-click stop — and see the meeting move to a **Processing** state while it's transcribed and summarized, until the notes land.
- **Pluggable summarizer.** Google Gemini (default, free tier), any OpenAI-compatible endpoint, or fully-offline Ollama — switch per-server with `/setup`, no restart.
- **Local or cloud speech-to-text.** Run a warm [faster-whisper](https://github.com/SYSTRAN/faster-whisper) sidecar (fully offline, free — **uses your NVIDIA GPU automatically** when available, with CPU fallback, and **batched inference** for 1.7–2.6x throughput), or point transcription at a cloud Whisper API like [OpenAI](https://platform.openai.com/docs/guides/speech-to-text). Switch per-server in Settings, no sidecar required.
- **Self-host in one command.** `docker compose up -d` runs the bot, the whisper sidecar, and the dashboard together. No public IP or port forwarding needed.
- **Searchable history.** `/history`, `/summary`, `/raw`, and full-text `/search` over every past meeting, backed by SQLite FTS5.
- **Campaign memory.** Group recurring calls (a D&D campaign, a long-running project) into a campaign by linking its voice channel. Parley keeps a living journal (party, NPCs, places, quests, loot, lore) that updates after every session and is fed back into the next session's summary, answers questions across every session with `/ask`, and writes a read-aloud "Previously on…" `/recap`.
- **Resilient.** A failed track doesn't sink the meeting (per-track error tolerance), the bot rejoins the channel after any voice disconnect so a meeting stays one recording until it is ended, undecodable audio packets are skipped instead of cutting a speaker's turn short, and failed transcriptions or summaries are retryable with one click from the dashboard (or the CLI).
- **Auto join/leave.** Joins when 2+ people are talking, leaves when the room empties. By default the nickname shows `[REC]` while recording.
- **Concurrent meetings.** Records multiple channels/servers at once — no global single-recording limit.

## ⚙️ How it works

```
┌─────────────────────────── Node bot (discord.js) ───────────────────────┐
│  Gateway events ─→ MeetingManager (per guild+channel, concurrent)        │
│      │                    │                                              │
│  per-user PCM capture   pipeline orchestrator                            │
│      │                    ├─→ STT client ──HTTP──┐                       │
│  [REC] nickname           ├─→ summarizer adapter │  (gemini|ollama|...)  │
│                           └─→ SQLite store        │                      │
└────────────────────────────────────────────────────┼───────────────────┘
                                                       │ localhost
                          ┌────────────────────────────▼─────────────┐
                          │  Python sidecar (FastAPI)                 │
                          │  faster-whisper, model loaded once (warm) │
                          └───────────────────────────────────────────┘
```

1. The bot joins a voice channel (via `/join` or automatically when 2+ humans are present) and writes each speaker's audio to its own track.
2. When the meeting ends, the bot leaves immediately and processes in the background (the dashboard shows a **Processing** card): the orchestrator transcribes the tracks concurrently through the local sidecar, merges utterances into one timestamp-ordered, speaker-labeled transcript, and stores it in SQLite.
3. The transcript goes to your chosen summarizer and the structured notes are posted to Discord. The notes remain in the dashboard if Discord delivery fails. After a successful run, Parley deletes audio unless **Keep recordings** is enabled for that Discord server.

## 🐳 Quick start (Docker)

The fastest way to self-host. You need [Docker](https://docs.docker.com/get-docker/) (Compose v2) and a Discord bot token. Everything else — Node, Python, ffmpeg, the whisper model — is handled for you.

```bash
git clone https://github.com/idontwantfame/parley.git
cd parley
cp .env.example .env          # you can leave it empty and configure in the browser
docker compose pull
docker compose up -d
```

Then open **<http://127.0.0.1:3000>** and follow the first-run wizard:

1. Paste your **Discord bot token** and **Application (client) ID** (the dashboard links you to the right pages).
2. Parley connects instantly and registers its slash commands — no restart, no editing files.
3. Add your summarizer key (Gemini's free tier works great) on the Settings page, or pick **Ollama** for a fully offline setup.

That's it. The bot, the local whisper sidecar, and the dashboard all run as containers and restart with your machine. Your data (SQLite db + credentials) lives in a Docker volume and survives upgrades.

```mermaid
flowchart LR
  D[Discord voice] -->|per-speaker audio| BOT[bot + web UI<br/>container]
  BOT -->|HTTP localhost net| STT[whisper sidecar<br/>container]
  BOT --> V[(parley-data<br/>volume)]
  STT --> M[(whisper-models<br/>volume)]
  YOU[you] -->|127.0.0.1:3000| BOT
```

> **Updating:** [back up the database](#backup-and-restore), then `git pull && docker compose pull && docker compose up -d`. The volume keeps meetings and settings.

The **Publish container images** workflow pushes both images to GitHub Container Registry with `latest` and `sha-<commit>` tags, for 64-bit x86 (`amd64`) and ARM (`arm64`). `latest` changes with every commit to `master`. For an installation others rely on, set `PARLEY_BOT_IMAGE` and `PARLEY_SIDECAR_IMAGE` in `.env` to the `sha-` tags of one commit, and change both together when you update. The same settings also select local builds.

`docker compose ps` shows whether both services are healthy. The bot is *unhealthy* when its dashboard doesn't answer, the database can't be read or the data folder isn't writable; `docker compose logs bot` has the reason.

### Backup and restore

The database `meetings.db` holds the meetings, transcripts, notes, users and settings. Make a copy regularly and **before every update**, because a new version may change the database when it starts. This works while Parley is running:

```bash
docker compose exec bot node scripts/backup-db.mjs   # writes /data/backups/meetings-<date>-<time>.db
docker compose cp bot:/data/backups/. ./backups      # copy all backups out of the volume
```

Without Docker, run `node scripts/backup-db.mjs [file]`; the default folder is `backups/` in `DATA_DIR`. Don't copy `meetings.db` by hand while Parley runs: the latest changes may still be in `meetings.db-wal`. In an image without the script (the first update to a version that has it), use:

```bash
docker compose exec bot node -e "new (require('node:sqlite').DatabaseSync)('/data/meetings.db').exec(\"VACUUM INTO '/data/before-update.db'\")"
docker compose cp bot:/data/before-update.db .
```

To restore a copy, stop the bot, replace the database **and delete its two side files**, then start again:

```bash
docker compose stop bot
docker compose run --rm --no-deps -T bot sh -c \
  'rm -f /data/meetings.db-wal /data/meetings.db-shm && cat > /data/meetings.db' < backups/meetings-<date>-<time>.db
docker compose up -d
```

Without Docker: stop Parley, delete `meetings.db-wal` and `meetings.db-shm` in `DATA_DIR`, copy the file over `meetings.db`, and start Parley. A copy holds complete transcripts and password hashes, so keep it private. It does not include recordings (`audio/`), exported files (`exports/`) or keys saved from the dashboard (`.env`); all of them are in `DATA_DIR`, which is `/data` in Docker.

## 🌍 Where to host it

Parley's bot connects **out** to Discord over a websocket, so it needs **no public IP, no open ports, and no port forwarding**. That makes it happy almost anywhere that stays on:

| Option | Good for | Notes |
|--------|----------|-------|
| **Mini PC / NUC / old laptop** | Most people | Cheapest long-term. Leave it on, `docker compose up -d`, done. |
| **Raspberry Pi 4/5 (4 GB+)** | Low-power home use | Needs a 64-bit system. Works great with the `tiny`–`small` whisper models; larger models are slow on a Pi. |
| **Home server / NAS** (Synology, Unraid, Proxmox) | Already-on hardware | Run the Compose stack as a normal container app. |
| **A small VPS** (Hetzner, Fly, DigitalOcean, etc.) | No always-on box at home | A 2 vCPU / 4 GB instance handles `small`/`medium` fine. Pick one near your Discord voice region. |

**Sizing the transcription:** whisper runs on your **GPU automatically** when an NVIDIA card + CUDA libs are available (5–15x faster), and falls back to CPU otherwise — the dashboard shows a **GPU / CPU badge** on the sidecar so you can tell at a glance (and warns when it's on the slow CPU path). On CPU, `tiny`/`base` are realtime-ish anywhere; `small` is the sweet spot on a 4-core box; `medium`/`large-v3` want a beefier CPU or the GPU. Batched inference is on by default (tune with `STT_BATCH_SIZE`, `0` disables). In Docker, GPU is opt-in — uncomment the `deploy` block in `docker-compose.yml` (needs the NVIDIA Container Toolkit). You can change the model per-server in Settings without redeploying.

**Two ways to point at the summarizer:**

- **Cloud LLM (default):** only the final transcript *text* is sent to Gemini/OpenAI. Easiest, cheapest, great quality.
- **Fully offline:** run [Ollama](https://ollama.com) (on the host or another box) and select it in Settings. Nothing ever leaves your network.

> **Security:** the dashboard requires a **login**. On first run Parley creates an `admin` account with a **random password printed once in the server log** (`docker compose logs bot | grep -A4 "First run"`, or the terminal running `npm start`) — sign in with it, and Parley **requires you to set a new password before the dashboard unlocks** (the rest of the API is gated until you do). Installs created before this change keep their `admin` / `admin` login until it's changed. Admins can add more users (username + optional email + password) and reset passwords; any user can change their own. Sensitive operations are **admin-only**: API keys, Discord credentials, bot/sidecar control, stopping a live recording, deleting or merging meetings, imports, the summarizer/fallback/notes-channel and transcription settings, prompts and retention. Parley is built for **one team**: every dashboard user can read every server's meetings, so only give accounts to people who should see them all. Login and password changes are rate-limited against brute force, responses carry a Content-Security-Policy and anti-framing headers, requests are same-origin-checked (CSRF), sessions are httpOnly cookies (marked `Secure` over https) that are revoked when a password changes, and passwords are scrypt-hashed (8-char minimum) in the same SQLite db. The server binds `127.0.0.1` by default (and, in Docker, only the host's localhost). To reach it from another machine, tunnel over SSH (`ssh -L 3000:127.0.0.1:3000 user@host`) or front it with a reverse proxy + TLS. Do **not** expose port 3000 to the internet directly.

## 📦 Prerequisites

- **Node.js >= 22.20** — uses the built-in `node:sqlite` module (no native database build); older versions lack its full-text search or fail on some queries.
- **Python 3.10+** — for the speech-to-text sidecar.
- A **Discord application + bot token** ([Discord Developer Portal](https://discord.com/developers/applications)).
- An **API key for at least one summarizer** — Gemini is the default and has a free tier; or run Ollama locally for zero cloud dependency.
- *(Optional)* an **NVIDIA GPU** — the sidecar detects it and transcribes 5–15x faster; CPU works fine without one.

## 🚀 Installation

> Prefer containers? Skip this and use the [Docker quick start](#-quick-start-docker) above — it bundles Node, Python, ffmpeg, and the sidecar, and you configure Discord from the browser. The steps below are for running Parley directly on the host (development, or if you don't want Docker).

### 1. Clone and install Node dependencies

```bash
git clone https://github.com/idontwantfame/parley.git
cd parley
npm install
```

### 2. Set up the Python STT sidecar

```bash
cd stt_sidecar
python -m venv .venv
.venv/bin/pip install -r requirements.txt
cd ..
```

### 3. Configure environment variables

```bash
cp .env.example .env
```

Fill in `.env`:

```env
# Required
DISCORD_TOKEN=your_discord_bot_token
DISCORD_CLIENT_ID=your_discord_application_id

# STT sidecar URL (default is fine when running locally)
STT_URL=http://127.0.0.1:8000

# Summarizer — set the key for whichever provider you use
GEMINI_API_KEY=your_gemini_api_key      # gemini (default, free tier)
OPENAI_API_KEY=your_openai_api_key      # openai-compatible providers
OPENCODE_API_KEY=your_opencode_api_key  # opencode zen gateway
OPENROUTER_API_KEY=your_openrouter_key  # openrouter gateway (many vendors, one key)
OLLAMA_URL=http://127.0.0.1:11434       # ollama (offline, no key needed)

# Optional: persistent data dir (defaults to /data if present, else cwd)
DATA_DIR=
```

> **Keys live in `.env` only.** `/setup` never accepts an API key — Discord retains message content, so a key typed into chat is a leak.
>
> **Or skip this file.** You can leave `.env` empty and set the Discord token, client ID, summarizer keys, and STT URL from the **web dashboard's first-run wizard** instead (see [Web dashboard](#web-dashboard-local)). Whatever you save there is written back to `.env` for you.

### 4. Invite the bot

In the Developer Portal → **OAuth2 → URL Generator**, select scopes `bot` and `applications.commands`. Under **Bot Permissions** select: Connect, Speak, Use Voice Activity, Send Messages, Create Public Threads, Embed Links, Change Nickname (for the `[REC]` sign while recording). Open the generated URL to invite the bot.

> **No privileged intents required.** The bot runs on the standard `Guilds` and `GuildVoiceStates` intents only — you do **not** need to enable Server Members or Message Content.

## ▶️ Running

The bot needs **two processes** running together, plus a one-time build of the dashboard UI.

**Build the dashboard once** (the bot serves the built UI from `web/dist`):

```bash
npm run web:build
```

**Terminal 1 — STT sidecar** (first transcription downloads the whisper model, one-time):

```bash
npm run sidecar
```

> The sidecar runs inside its own Python virtualenv at `stt_sidecar/.venv`. The `npm run sidecar` script uses that interpreter automatically.

**Terminal 2 — Discord bot + dashboard:**

```bash
npm start
```

> `npm start` loads `.env` automatically via Node's `--env-file` flag (Node 20+). If your shell already has empty `DISCORD_TOKEN=` etc., the `.env` values win.

The bot connects to Discord **and** the web dashboard comes up at **<http://127.0.0.1:3000>** (first login: `admin` with the first-run password printed in the server log; you'll be required to set a new password before the dashboard unlocks). Haven't set a Discord token yet? Open the dashboard and paste it into the first-run wizard — Parley connects and registers its slash commands live, no restart. Run headless (no dashboard) with `WEB_UI=0 npm start`.

For production, keep both processes alive with a process manager:

```bash
pm2 start "npm run sidecar" --name meeting-sidecar
pm2 start "npm start"       --name meeting-bot
pm2 save
```

> For most self-hosters, the [Docker quick start](#-quick-start-docker) is simpler and more robust than pm2 — it builds the UI, supervises both processes, and restarts them with the host.

## 💬 Commands

| Command | Description |
|---------|-------------|
| `/join` | Join your current voice channel and start recording |
| `/leave` | Stop recording, post notes, and leave |
| `/status` | Check if the bot is recording, plus recent meetings |
| `/summary [meeting]` | Show you the notes for a meeting (default: most recent) |
| `/post [meeting]` | Post the notes of a meeting in the current channel, for everyone |
| `/history` | List recent meetings with status |
| `/raw [meeting]` | Dump raw meeting data: metadata, attendees, utterances, summary |
| `/search <keyword>` | Full-text search across all meeting transcripts |
| `/ask <question> [campaign]` | Ask a question across every session of a campaign |
| `/recap [campaign] [sessions]` | "Previously on…" recap of the last session(s), to read at the table |
| `/journal [campaign]` | Show the campaign journal (party, NPCs, places, quests, loot) |
| `/campaign create\|link\|list` | Create campaigns and link voice channels to them (admin only) |
| `/setup` | Configure the bot for this server (admin only) |

Each person can ask 5 questions per minute (`/ask`, `/recap` and the dashboard's question boxes), one at a time, because every question is a request to your summarizer.

**Auto join/leave:** the bot joins automatically when a voice channel reaches its minimum number of people (default: two). Change it with `/setup autojoin_min_people:3` or in **Settings → Behavior**. Use `/setup autojoin` to toggle automatic recording. The bot leaves when one or zero people remain, or when the channel empties if you set the minimum to one and enable auto-join.

Use **Settings → Behavior → Auto-join channels** to limit automatic recording to selected voice channels. Existing servers start with **All voice channels**. An empty selection under **Only selected voice channels** disables automatic starts. Manual `/join` remains available.

Use **Settings → Transcription vocabulary** to import a UTF-8 text or Markdown file with one literal term per line. The shared list helps new transcriptions and retries recognize recurring names and terms.

Enable **Settings → Behavior → Keep recordings** for future meetings. Parley transcribes the original audio, then archives retained recordings as 48 kbps mono MP3s. Download the recording from a completed meeting’s action menu, or play it right on the meeting page: transcript lines are sentence-sized, and clicking one jumps the recording to that moment (the line being played is highlighted). Older meetings keep one line per speaking turn. A sidecar from before this change still works; it just splits lines by pauses and punctuation instead of the engine's own segments. Recordings expire after 30 days by default. Set `AUDIO_RETENTION_DAYS` to configure that period.

The audio of a meeting that failed, or that waits for speaker names, is kept for 30 days from then on so that you can retry it; the meeting page shows the date. Set `FAILED_AUDIO_RETENTION_DAYS` to change this (`0` keeps it). A kept recording stays at least as long as `AUDIO_RETENTION_DAYS` says.

**Live** shows processed audio tracks, an estimate when there is enough data, and the current summarization stage. The meeting action menu can also delete a retained recording while keeping the transcript and notes.

Discord delivery uses the summary language for its headings. Set **`WEB_PUBLIC_URL`** to a dashboard URL reachable by recipients to post a recap with a link to the full meeting.

Completed meetings show their Discord delivery status. An admin can choose **Post to Discord** to send the saved notes to the configured destination.

Set `MEETING_RETENTION_DAYS` to a positive whole number to remove old meetings outside campaigns in the daily sweep: completed meetings, plus failed and empty ones (with their retained audio and exported files). Meetings that are still recording or processing are never removed. The default is zero. An admin can preview the cleanup with `POST /api/system/prune` and a JSON body with `days`. Add `"confirm": true` to apply it.

Edit speaker labels in **Settings → Speaker display names**. Overrides apply by Discord user ID to transcripts and new summaries. Use **Regenerate summary** in a completed meeting’s action menu to apply new names or prompt/model settings to existing notes. The background job uses the saved transcript, and regenerated notes stay in Parley.

## 🎛️ Configuration

In **Settings → Summarizer**, the **Summary prompt** instructs the model to extract structured JSON notes from the transcript. For long Ollama summaries, the **Overview prompt** controls the final recap from the chunk overviews. Ask for plain text in that field. The prompts are saved per server, and **Restore default** restores the built-in wording. Ollama's context window is small: with it, a summary prompt can have about 13,000 characters (5,000 in Chinese or Japanese), and shorter prompts leave more room for the transcript.

Small local models sometimes slip into another language in a long session. With Ollama, Parley repeats the **Summary language** at the end of every request and has parts of the notes translated that come back in another alphabet (Russian instead of Polish, for example). A wrong language in the same alphabet is not noticed. A campaign journal tends to stay in the language it was started in: after a change of the language, rebuild it on the Campaigns page. Avoid examples in other languages in your own prompt.

On breathing and noise, Whisper likes to write phrases from the end of videos ("Thanks for watching!", subtitle credits). Lines with nothing else stay in the transcript, but are left out of what the summarizer gets.

With Ollama, **Let the model think first** (admins only, off by default) lets a model that can reason before answering — such as Qwen 3.5 or gpt-oss — do so. The reasoning is never shown, and in testing it made the same summary several times slower (16 s off, 68 s on), so leave it off unless your model writes noticeably better notes with it. When it is on, Parley gives the model room for about 4,000 tokens of reasoning on top of the notes.

To rename the bot in a server, set **Settings → Behavior → Bot name** (admins only). It becomes the bot's nickname there right away, and shows as `[REC] <name>` while recording; names can be up to 26 characters, and the bot needs Discord's **Change Nickname** permission. Leave it empty to keep the Discord account name.

Without a bot name, set `DISCORD_RECORDING_NICKNAME` in your environment to customize the bot's nickname while recording. The default is `[REC] Meeting Bot`, and custom nicknames can be up to 32 characters. For example, use `DISCORD_RECORDING_NICKNAME="[REC] Notes Bot"` to keep the recording indicator with a different name.

`/setup` (requires the **Manage Server** permission) writes per-guild config, applied without a restart.

| Option | Description |
|--------|-------------|
| `provider` | Summarizer: `gemini` (default), `openai`, `ollama`, `opencode`, `openrouter` |
| `model` | Model for the chosen provider — type to search the provider's live catalog (autocomplete) |
| `stt_provider` | Speech-to-text backend: `sidecar` (local faster-whisper, default), `openai` |
| `stt_model` | Cloud STT model when using `openai` (e.g. `whisper-1`, `gpt-transcribe`) |
| `whisper_model` | Local sidecar size: `tiny`, `base`, `small`, `medium`, `large-v3`, `large-v3-turbo` |
| `notes_channel` | Text channel where notes are posted (defaults to the meeting's channel) |
| `thread` | Post notes in a thread (default: on) |
| `autojoin` | Enable automatic voice recording |
| `autojoin_min_people` | Minimum people in voice to start recording automatically (default: 2) |
| `language` | Spoken language (German, English, …) or `auto`-detect |
| `summary_language` | Language for the notes/summary (default English), or `Match transcription` |

> **Mixed-language meetings:** if you speak one language with words from another mixed in (e.g. German with English terms), pick that base language explicitly (e.g. `German`) instead of `auto` — auto-detect can flip per audio chunk and garble the transcript. `summary_language` controls the notes language independently.

## 🧠 Supported summarizers

- **gemini** *(default)* — Gemini 2.5 Flash, free tier available. Set `GEMINI_API_KEY`.
- **openai** — any OpenAI-compatible endpoint. Set `OPENAI_API_KEY` (and `OPENAI_BASE_URL` for third-party gateways).
- **opencode** — [OpenCode Zen Go](https://opencode.ai/zen/go/v1/models) gateway (OpenAI-compatible). Set `OPENCODE_API_KEY`. Defaults to `glm-5.3` if no model is set. Use the **bare** model id (no `opencode/` prefix) — e.g. `glm-5.3`, `minimax-m3`, `kimi-k3`, `qwen3.8-max`. Override the endpoint with `OPENCODE_BASE_URL` (default `https://opencode.ai/zen/go/v1`).
- **openrouter** — [OpenRouter](https://openrouter.ai/models) gateway (OpenAI-compatible): one key for models from many vendors. Set `OPENROUTER_API_KEY`. Defaults to `openai/gpt-4o-mini` if no model is set. Model ids are **vendor-namespaced** — e.g. `openai/gpt-4o-mini`, `anthropic/claude-sonnet-4`, `google/gemini-2.5-flash`. Override the endpoint with `OPENROUTER_BASE_URL` (default `https://openrouter.ai/api/v1`).
- **ollama** — fully offline, no key. Set the reachable base address in **Settings → Summarizer → Ollama URL**, or with `OLLAMA_URL`. Dashboard edits apply immediately. Replies are streamed, so a slow machine is never cut off mid-reply: Parley waits up to 15 minutes for the first word (loading the model, reading the transcript, or queued behind other requests) and then gives up only if Ollama goes silent for 3 minutes.

All providers return the same structured-notes shape, so output is consistent regardless of which you pick.

**Model lists are live.** Every provider is queried for the models it actually serves — Gemini's `ListModels`, the OpenAI-compatible `/models` endpoints (OpenAI, OpenCode Zen, OpenRouter), Ollama's installed tags — so `/setup model` autocompletes and the dashboard's model field searches the provider's whole catalog (400+ ids on OpenRouter) instead of a hardcoded shortlist. Catalogs are cached for 10 minutes; if a provider is unreachable or its key is missing, the picker falls back to a known-good shortlist and says so. Any id can still be typed by hand.

## 🎙️ Supported transcription

Speech-to-text is pluggable per server. The default needs no API key; the cloud options need no Python sidecar.

- **sidecar** *(default)* — local [faster-whisper](https://github.com/SYSTRAN/faster-whisper) running in its own container. Fully offline and free. Transcription runs on your **NVIDIA GPU automatically** when available (falls back to CPU; override with `STT_DEVICE=cpu|cuda` and `STT_COMPUTE`), and uses **batched inference** for 1.7–2.6x throughput (`STT_BATCH_SIZE` tunes the batch, `0` disables). Pick a model size from `tiny` to `large-v3-turbo`.
- **openai** — OpenAI or any OpenAI-compatible `/audio/transcriptions` endpoint. Models: `whisper-1` (default), `gpt-transcribe`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`. OpenAI retires all but `gpt-transcribe` on 26 February 2027, so switch to it before then. Set `OPENAI_API_KEY` (and `OPENAI_BASE_URL`). Lets you skip running the sidecar entirely. Speaking turns over 20 MB (about 11 minutes without a pause) are sent in parts.

**Sidecar access key.** The sidecar has no login of its own. If it's reachable by other devices — e.g. it runs on another PC on your network — set the same `STT_API_KEY` for Parley and the sidecar (in the project `.env`, which Docker Compose passes to both). All sidecar settings listed in `.env.example` reach the sidecar this way; run `docker compose up -d` after changing one. The sidecar then refuses requests without it; Parley's **Settings → Transcription** shows whether a key is set. A key saved from the dashboard only reaches Parley, so set it on the sidecar's environment too. The sidecar also answers *busy* when its queue is full (`STT_MAX_QUEUE`, default 8 waiting requests) or no place was free for a minute (`STT_QUEUE_WAIT_SECONDS`); Parley waits and retries instead of failing.

Every backend returns the same `{ text, words }` shape, so per-speaker attribution and talk-time stats work the same way regardless of provider. The sidecar and `whisper-1` return timestamps, giving sentence-level transcript lines; the GPT transcription models return text only, so each speaking turn becomes one line spanning its recorded length. Switch in **Settings → Transcription** or with `/setup stt_provider:…`.

> Want to try it before wiring up a meeting? `node scripts/try-stt.mjs --provider openai` transcribes a recorded `.pcm` track (or any `--file`) and prints the text + timing.

## 📥 Importing recordings

Transcribe and summarize a meeting recorded **outside Discord** — an in-person meeting on one microphone, a phone recording, a video call file. Admins open **Meetings → Import recording**, pick an audio or video file (MP3, M4A, WAV, OGG, MP4…), and Parley converts it, transcribes it on your sidecar, and summarizes it like any other meeting: notes, action items, search, the seekable transcript and player, campaigns. Notes can optionally be posted to the server's notes channel.

**Speaker detection is optional.** Without it, an import works as-is and every line is attributed to one speaker you can rename. With it, [WhisperX](https://github.com/m-bain/whisperX) aligns the words and labels each voice (Speaker 1, Speaker 2…); name them on the meeting page and regenerate the notes to use the names. Giving the number of speakers on the import form helps it a lot.

One-time setup for speaker detection (about two minutes):

1. Create a free [Hugging Face](https://huggingface.co) account and accept the terms on [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) — the model WhisperX uses. That single page is enough.
2. Create a **read** token at [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens).
3. Run the **full** sidecar image with the token. With Docker Compose, add both to `.env` and run `docker compose up -d` (for a GPU, also uncomment the `deploy` block in `docker-compose.yml`):
   ```env
   HF_TOKEN=hf_...
   PARLEY_SIDECAR_IMAGE=ghcr.io/idontwantfame/parley-sidecar:latest-full
   ```
   Without Compose, keep `/models` on a volume, and the port on this computer:
   ```bash
   docker run -d --gpus all -p 127.0.0.1:8000:8000 -e HF_TOKEN=hf_... -v whisper-models:/models \
     ghcr.io/idontwantfame/parley-sidecar:latest-full
   ```
   If Parley runs on another computer, publish the port with a sidecar access key instead (see *Supported transcription* above): `-p 8000:8000 -e STT_API_KEY=...`. Without a key, anyone who reaches the port can use the sidecar.

   You can also build the image yourself: `docker build -f stt_sidecar/Dockerfile --build-arg WITH_DIARIZATION=1 -t parley-sidecar:full .` (amd64; several GB, because it includes PyTorch). The regular image stays small and simply reports speaker detection as off.

**Fully local.** Hugging Face is only contacted to download the models once; they're cached in the `/models` volume (alignment models download per language on first use and need no token). After the first import you can set `HF_HUB_OFFLINE=1` on the sidecar: from then on it makes no network calls and the token isn't needed. Audio never leaves the machine running the sidecar — pair it with the Ollama summarizer and nothing leaves your network.

Imports are processed one at a time (others show *Waiting for another import to finish…*), so a long import never starves live meetings' transcription. Three more can wait; further ones are refused, as are uploads that would leave less than 500 MB of free disk space. Limits: `IMPORT_MAX_BYTES` (default 2 GiB) caps the upload and `IMPORT_STT_TIMEOUT_MS` (default 3 hours) bounds transcription; on the sidecar, `STT_MAX_UPLOAD_BYTES` (default 2 GiB) caps any upload, `STT_MAX_AUDIO_SECONDS` (default 12 hours) the length of any recording (it takes about 0.75 GB of memory per hour, so set about `14400` on a 4 GB host), and `STT_MAX_DIARIZE_SECONDS` (default 6 hours) caps recordings sent for speaker detection — raise it if you import longer ones. ffmpeg must be installed where the bot runs (the Docker image has it). Behind a reverse proxy, raise its request body size and timeout to match. Imported audio follows `AUDIO_RETENTION_DAYS` like other kept recordings.

## 🔒 Privacy & consent

- By default the bot shows `[REC]` in its nickname whenever a recording is active, so every member can see it. If the bot may not change its name, it says so once per meeting in the voice channel's chat (or the notes channel).
- **Every member of a Discord server can read all its meetings.** `/summary`, `/raw`, `/search`, `/history`, `/ask`, `/recap` and `/journal` don't check who could enter the recorded voice channel. Don't record private channels in a server whose members must not read them, or hide these commands from them in **Server Settings → Integrations**.
- With the default local sidecar, audio is transcribed **on the machine running the bot** — no audio leaves your network, and with Ollama as the summarizer nothing does at all. If you choose a **cloud** transcription provider (OpenAI), meeting audio is sent to that provider for transcription; only the final transcript text is sent to your chosen summarizer.
- Recording people's voices is subject to consent laws that vary by jurisdiction (some require all-party consent). **You are responsible for obtaining consent from all participants.**

## Web dashboard (local)

Parley ships a full local web dashboard for browsing meetings, reading AI
notes, working the action-item list, searching transcripts, viewing talk-time
analytics, **connecting your Discord bot**, and editing per-guild config. With
Docker it's already running; otherwise build it once and start the bot with it
enabled:

    npm run web:build
    WEB_UI=1 npm start

Open <http://127.0.0.1:3000>.

**First-run wizard.** If no Discord credentials are set yet, the dashboard opens
on an onboarding screen instead of crashing: paste your bot token + Application
ID (and optionally the STT URL) and Parley connects and registers its slash
commands live, no restart. You can edit the connection any time from
**Settings → Connection**, which also shows the bot's live status and a
Reconnect button. Anything you save is written to `.env` (under `DATA_DIR`, so it
persists across container restarts).

The rest of the dashboard has a Dashboard overview, a **Live view** (in-progress recordings with elapsed time and a one-click stop, plus a Processing card while a stopped meeting is transcribed and summarized), a Meetings browser
(grid/list), a per-meeting reading view with collapsible transcript and an
"Ask this meeting" box, an Action items board filterable by person (admins can
edit, reassign, delete with undo, and merge duplicate items; assignee names are
linked to the meeting's attendees, so "Dana" and "Dana Reyes" are one person, and
a re-summarize never undoes an edit), an Analytics
page (meetings-per-day, talk-time and word leaderboards), full-text Search (each result opens the transcript at that line), a
Commands reference (every slash command, grouped), and Settings (summarizer
provider/model picker, in-app API-key editing, transcription provider, languages,
delivery).

**Transcription, from the browser.** Settings → Transcription lets you pick the
speech-to-text backend per server (local sidecar or OpenAI), paste the
cloud API key inline, and choose the model. The default local **sidecar** has a
live status pill with **Start / Stop / Restart** buttons (plus a **GPU / CPU
badge** showing the active compute backend, model, and batch size, and a warning
when it's on the slow CPU path), so you can run whisper locally on demand.
Switching a server to a cloud API automatically stops the sidecar to free CPU/RAM
(and starts it again when you switch back) — or toggle it yourself any time. (In
Docker the sidecar is its own container and is managed by Compose, so the
dashboard shows that instead of a Start button.)

**Recover failed meetings without the CLI.** If a meeting fails (the STT sidecar
was down, or the summarizer hit a transient error), it shows up with a clear
status and a one-click **Retry** in its reading view. Parley picks the right
recovery automatically: re-summarize when the transcript survived, or
re-transcribe from the saved audio when it didn't. Each meeting can also be
**exported** (markdown or JSON — notes plus the full transcript) from its actions
menu for backups or sharing. (The `scripts/*-meeting.mjs`
helpers still exist for the terminal.)

**Automatic Markdown + JSON archives.** Each non-empty processed meeting now
writes both formats automatically, using the same content as dashboard exports:

```text
exports/meeting-42-2026-09-30.md
exports/meeting-42-2026-09-30.json
```

The default folder is `DATA_DIR/exports`: `./exports` for a local install, or
`/data/exports` in the persistent `parley-data` Docker volume. Meeting IDs keep
same-day/concurrent recordings separate. Set `EXPORT_DIR` to use another folder,
or `AUTO_EXPORT=0` to disable automatic writes, then restart the bot. In Docker,
the configured folder must be in a volume to persist across container replacement.
To see files directly on the host, uncomment `./exports:/data/exports` under the
bot's volumes in `docker-compose.yml`. To copy existing files out of the volume:

```bash
docker compose cp bot:/data/exports ./exports
```

Markdown contains meeting metadata, available notes, and the full speaker-labelled
transcript. Capture timestamps are displayed as UTC ISO dates, including
milliseconds (for example `[2026-09-30T18:04:18.341Z] Alice:`). JSON keeps the
existing `{ meeting, summary, attendees, utterances }` structure, including each
utterance's Discord `user_id`, `display_name`, and Unix-millisecond `start_ms` /
`end_ms`. These are utterance/track timings; individual word timings are not
stored by Parley's current pipeline.

A summarisation failure still exports the saved transcript, with the failure
status shown. Partial transcription is marked as incomplete. Empty recordings
and total transcription failures produce no automatic files. Successful retries
and CLI reprocessing overwrite the same pair with updated results. Discord
posting failures do not affect the archive. Files are written via temporary
files and atomic replacement of each file; the pair is not a single transaction.
If a write fails (for example a full disk), the error is logged and the saved
meeting remains usable in SQLite and the dashboard. After fixing the folder or
disk, regenerate both files without rerunning STT or summarisation:

```bash
node scripts/export-meeting.mjs 42
# Docker:
docker compose exec bot node scripts/export-meeting.mjs 42
```

Deleting a meeting also deletes its files in this folder, and so does
`MEETING_RETENTION_DAYS`. A merge deletes the files of the merged meetings and
writes the remaining one again. Editing action items or names does not change the
files; export the meeting again if you need that. Existing meetings are not exported retroactively; use the
same command for any past meeting. Archives contain the full conversation;
include them in your backup and access policy.

**Develop the UI without the bot.** `npm run web` serves the API + built UI
against your existing `meetings.db` with no Discord token required, so you can
work on the dashboard against real data:

    npm run web:build      # build the UI once
    npm run web            # API + UI on http://127.0.0.1:3000

For hot-reload UI development, run `npm run web` (the API on :3000) in one
terminal and `npm run web:dev` (Vite on :5173, proxies `/api` to :3000) in
another.

**Security:** the UI binds to 127.0.0.1 only and requires a login (default
`admin` with the first-run password printed in the server log; you must set a new password before the dashboard unlocks).
Sessions are httpOnly cookies (`Secure` over https) that are revoked on password
change, requests are same-origin-checked (CSRF), login attempts are rate-limited,
passwords are scrypt-hashed (8-char minimum) in SQLite, and destructive/system
operations require an admin account. Still, add TLS via a reverse proxy before
exposing it beyond localhost. It never returns API keys or the Discord token to
the browser — those stay in `.env` and only their "is it set?" status is shown.

## 🔐 Single sign-on (OIDC)

The dashboard can let people sign in with your identity provider over OpenID Connect. It's **off by default** and built for [Authentik](https://goauthentik.io), but any standards-compliant provider works (Keycloak, Authelia, Pocket ID, Google…). Configure it in **Account → Single sign-on** (admins) or with the `OIDC_*` variables in `.env.example`; the dashboard writes its changes to `.env` and applies them live.

**Authentik setup**

1. In Authentik, create an **OAuth2/OpenID Provider**: client type **Confidential**, and pick a **Signing Key** (e.g. the built-in self-signed certificate). Without a signing key Authentik signs tokens with HS256, which Parley refuses.
2. Set its redirect URI (strict) to `https://<your dashboard>/api/auth/oidc/callback` — Account → Single sign-on shows the exact value to copy once the dashboard URL is set.
3. Create an **Application** for that provider and bind it to the groups that may use Parley. That's the access control: whoever Authentik lets into the application can sign in.
4. In Parley, enable single sign-on and enter the dashboard URL, the issuer `https://<authentik host>/application/o/<app slug>/` (keep the trailing slash), the client ID and the client secret. Parley checks the connection before saving.

**Who gets in, and who's an admin**

- Accounts are created on first sign-in **only when Allowed groups is set** (`OIDC_ALLOWED_GROUPS`, e.g. the group you bound the Authentik application to) — without it, only people who already have a Parley account can sign in, so a misconfigured provider can't hand out accounts. An existing Parley account is linked when the provider reports the same email as **verified**.
- **Allowed groups** also acts as a second check on top of the application binding.
- **Admin group** (optional, e.g. `parley-admins`): its members become admins and others lose admin rights, re-checked at every sign-in — the last remaining admin is never demoted automatically. Leave it empty to manage admins by hand on the Account page.
- Authentik's default `profile` scope puts a `groups` claim (group names) in the token; other providers may need a groups scope or claim mapping (**Scopes** and **Groups claim** settings).

**Password sign-in** stays on by default. You can switch it off only from an SSO-linked admin account, and it actually turns off only after an admin has signed in with single sign-on using the current settings; changing the provider, URLs or group settings puts it back on until someone confirms them again. So a typo can't lock everyone out. Switching it off ends existing password sessions (except yours). If your provider goes down later, set `PASSWORD_LOGIN=true` in `.env` and restart Parley to get password sign-in back; while it is set there, the dashboard can't switch password sign-in off. A single sign-on session lasts 24 hours, so a person removed at the provider loses access within a day, and changing the provider, its URLs or the groups ends all of these sessions at once. Signing out of Parley doesn't sign you out of your provider.

Behind a reverse proxy or Docker's port mapping, set `TRUSTED_PROXY` (see `docker-compose.yml`) so Parley sees each visitor's real address — otherwise everyone shares the limits per address: 30 wrong passwords in 15 minutes and 20 single sign-on starts in 10 minutes. After that, nobody at that address can sign in until the time is over.

An `http://` issuer is accepted for providers on your LAN, but use HTTPS whenever the provider is reachable from outside: tokens and the client secret travel over that connection.

## 🛠️ Development

```bash
npm test                                                        # all Node unit tests
node --import ./test/setup.mjs --test test/<name>.test.js       # a single test file (setup.mjs keeps tests away from your .env and data)
cd web && npm test                                              # dashboard tests (first: npm ci)
cd stt_sidecar && .venv/bin/python -m pytest -q                 # sidecar tests (first: .venv/bin/pip install -r requirements-dev.txt)
npm run make:art                                                # regenerate the README brand art (assets/)
node scripts/seed-demo-db.mjs [--force]                         # build a demo DB (fictional data) for screenshots
```

> **README screenshots** live in `assets/screenshots/` and are captured against the demo DB, not real meetings: `node scripts/seed-demo-db.mjs` seeds `demo/meetings.db`, then `node scripts/web-demo.mjs` serves it (with `web/vite.demo.config.js` for the UI) so you can screenshot the dashboard with clean data.

**Project layout:**

```
src/
  index.js                   # entrypoint: starts web UI, lazy-starts the bot
  bot.js                     # all Discord wiring (startBot)
  bot-controller.js          # bot lifecycle: start/stop/restart/status
  config/env.js              # env + DATA_DIR + persistent .env (single source of truth)
  voice/                     # capture, meeting-manager, audio, decisions
  pipeline/                  # transcribe, summarize, orchestrator
  adapters/                  # stt-client + summarizer/{gemini,ollama,openai,fake}
  store/                     # db (node:sqlite + FTS5), per-guild config, secrets/.env writer
  delivery/                  # notes rendering + Discord posting
  commands/                  # slash command definitions + /setup validation
  web/                       # express api + server (serves web/dist)
web/                         # React dashboard (Vite + Tailwind)
stt_sidecar/                 # Python FastAPI faster-whisper sidecar (+ Dockerfile)
Dockerfile                   # bot + web image (multi-stage)
docker-compose.yml           # bot + sidecar + volumes, one-command deploy
scripts/make-brand-art.mjs   # generates assets/{banner,logo,icon} from SVG
test/                        # node --test suites
docs/superpowers/            # design spec + implementation plan
```

**Tech stack:** Node 22.20+ (ESM, `node:sqlite`, native `fetch`, `node --test`), [discord.js](https://discord.js.org) v14, `@discordjs/voice`, `prism-media`, `@google/generative-ai`; Python + FastAPI + [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (CUDA when available).

The marketing site lives in a separate repo, [`parley-landing`](https://github.com/SakethKanchi/parley-landing) (Astro + Tailwind + GSAP).

## 🤝 Contributing

Contributions are welcome.

1. Fork the repo and create a feature branch.
2. Keep modules small and single-purpose; follow the existing structure.
3. Add tests for new logic — `npm test` and the sidecar `pytest` must pass.
4. Open a pull request describing the change and the reasoning.

For bugs and feature requests, please open an issue.

## 📄 License

[ISC](./LICENSE) © Saketh Kanchi
