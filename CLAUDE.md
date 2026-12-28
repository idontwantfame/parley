# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

- `npm start` — run the bot (src/index.js). Requires the STT sidecar running too.
- `npm test` — run all Node tests. `test/setup.mjs` is loaded before every test file: it keeps tests away from the real `.env`, data folder and network.
- `npm run sidecar` — start the Python faster-whisper STT sidecar (stt_sidecar/server.py).
- Sidecar tests: `cd stt_sidecar && .venv/bin/python -m pytest -q` (all test files; whisperx/torch are faked, so the default requirements suffice) (create the venv first: `python3 -m venv stt_sidecar/.venv && stt_sidecar/.venv/bin/pip install -r stt_sidecar/requirements-dev.txt`).
- Dashboard tests: `cd web && npm ci && npm test` (vitest); `npm run web:build` builds it.
- If npm refuses install scripts (strict allow-scripts), `npm ci --ignore-scripts` is enough for the tests; `postinstall` applies scripts/patch-discord-voice.mjs.
- Run a single Node test file: `node --import ./test/setup.mjs --test test/<name>.test.js`.
- Requires Node >= 22.20 (built-in `node:sqlite` with full-text search).

## Architecture (big picture)

Two processes: a Node (discord.js, ESM) bot + a persistent Python FastAPI sidecar running faster-whisper with the model loaded once (warm).

Per-user Discord audio streams give free speaker attribution (no ML diarization): each speaker's track is transcribed separately and tagged with their display name, then merged by timestamp.

Flow: capture per-speaker PCM → on meeting end, orchestrator (src/pipeline/orchestrator.js) transcribes each track via the sidecar → stores utterances in SQLite → summarizes via a pluggable adapter → saves summary → delivers a structured notes thread to Discord. What happens after the capture ended is in src/pipeline/finalize.js; merging meetings is in src/pipeline/merge.js. Turns that could not be recorded or transcribed are counted (meetings.lost_turns, transcription_failures) and shown with the notes: silence and a failure must never look the same.

Concurrency: at most ONE active meeting per guild — Discord allows a bot in one voice channel per guild and @discordjs/voice keeps one connection per guild, so joining a second channel would silently move the bot. src/voice/guild-voice-gate.js + meeting-manager.js enforce this (/join elsewhere is refused; auto-join skips busy guilds). Different guilds record concurrently. Auto-leave waits a grace period (AUTO_LEAVE_GRACE_MS) so brief reconnects don't split a meeting. A dropped bot voice connection is rejoined with backoff and no attempt limit (keepConnected in src/voice/reconnect.js, watchConnection in src/bot.js); only /leave, auto-leave, shutdown, the channel disappearing or the bot losing Connect/Speak there ends a meeting. Opus decoding skips undecodable packets (src/voice/opus-decoder.js) — DAVE re-keying passes some undecrypted frames through.

Pluggable summarizer (src/adapters/summarizer/): gemini (default), ollama, openai, opencode, openrouter — all return the same StructuredNotes shape. Chosen per-guild via /setup.

Storage: src/store/db.js (node:sqlite, FTS5 for /search). Schema changes go through src/store/migrations.js: add the column to `ADDED_COLUMNS` and raise `SCHEMA_VERSION`; a database of a newer version is refused. Per-guild runtime config in src/store/config.js.

Campaigns (src/campaign/): cross-session memory. A campaign groups meetings (meetings.campaign_id); voice channels link to one via campaign_channels, so createMeeting files new recordings automatically. After a campaign session is summarized, the orchestrator folds its transcript (over 6,500 characters: its structured notes) into the campaign journal (one LLM-rewritten Markdown doc of world state, via the adapter's ask(); meetings.journaled_at marks folded sessions; per-campaign lock + shrinkage guard in journal.js; longest journal: 24,000 characters, 8,500 when Ollama is the provider or the fallback). The journal is passed to summarize() as meta.campaignContext (appended in notes.js summaryPrompt). /ask and /recap (ask.js) build context from journal + numbered session notes + FTS5-matched transcript excerpts — never whole transcripts.

Imports (src/pipeline/import.js, src/web/import-routes.js): admins upload a recording made outside Discord (raw request body, streamed to DATA_DIR/imports); ffmpeg converts it to the meeting's mixed.mp3 (+ mixed.json origin) and the sidecar transcribes it. Speaker detection is optional: the sidecar's `-full` image (WITH_DIARIZATION=1) runs WhisperX alignment + pyannote community-1 when HF_TOKEN is set (stt_sidecar/whisperx_backend.py, diarize.py); otherwise every line is "Speaker 1". Speakers get per-meeting ids `import-<meetingId>-<n>`, renamed via speaker_names. Transcript lines are sentence-level with epoch start_ms; the meeting page player seeks to start_ms - audioOriginMs.

Shared microphones (src/pipeline/transcribe.js): guild config `sharedMicUserIds` marks Discord accounts several people talk through. Their turns are joined without the silence between them (concatTracksToWav in src/voice/mix.js) and diarized by the sidecar in one job; times map back to the meeting timeline. Voices get per-meeting ids `shared-<meetingId>-<userId>-<n>` (`-0` = unattributed speech). The meeting then waits in status `speaker_review` (audio kept, Discord notice posted) until an admin names the voices (POST /meetings/:id/speaker-review), then it is summarized. Turning a shared mic on is refused unless the sidecar reports speaker detection.

Dashboard SSO (OIDC, off by default): src/web/oidc*.js + auth-settings-routes.js, settings in src/config/auth-settings.js / src/store/oidc-settings.js (env OIDC_*, PUBLIC_URL, PASSWORD_LOGIN; dashboard writes .env via persistEnv). Uses openid-client v6 (code flow + PKCE); identity = users.(oidc_issuer, oidc_subject); link by verified email only; optional admin-group sync never demotes the last admin; password login can't be turned off unless the acting admin is SSO-linked, and only takes effect once an admin SSO sign-in has verified the current settings fingerprint (OIDC_VERIFIED in .env; any provider/URL/group change clears it). Recovery: PASSWORD_LOGIN=true + restart; set in the environment or .env it wins over the dashboard. SSO sessions last 24 h and end when the provider settings change. Password checks are limited per address and run two at a time (src/web/sign-in-limits.js).

Security/ops conventions: the server sends a strict Content-Security-Policy (src/web/security-headers.js) — any new external script, style, font, image or API origin used by the UI must be added there. Requests get a 5-minute deadline (src/web/request-deadline.js); only admin import uploads get 2 h. The first-run admin password is random and printed once to the log. Parley↔sidecar auth: optional shared STT_API_KEY (Bearer), see src/adapters/stt-access.js and stt_sidecar/request_guard.py; the sidecar returns 503 busy + Retry-After when its queue is full, which the client waits on. Imports run one at a time (createSerialQueue in src/pipeline/import.js), at most three wait, and an upload must leave 500 MB of disk space. Questions to the model are limited per person (src/campaign/question-limit.js, used by the commands and src/web/question-desk.js). `GET /healthz` needs no sign-in. Audio of failed or unreviewed meetings is deleted after FAILED_AUDIO_RETENTION_DAYS (src/store/failed-audio.js).

Slash commands: /join /leave /summary /post /history /status /raw /search /ask /recap /journal /campaign /setup (definitions.js and handlers.js in src/commands/; every new one also goes into README.md and this list). They show every meeting of the server to every member, whoever could enter the voice channel. Auto-join when >1 human, auto-leave when ≤1 (src/voice/decisions.js).

## Key conventions / gotchas

- `DATA_DIR` resolved once in src/config/env.js (`DATA_DIR` env → `/data` if present → cwd). SQLite db + audio/ live under it.
- Secrets (DISCORD_TOKEN, GEMINI_API_KEY, OPENAI_API_KEY, OPENCODE_API_KEY, OPENROUTER_API_KEY, OLLAMA_URL) live in .env ONLY — /setup never accepts API keys (Discord retains message content). /setup picks provider/model/behavior and validates the needed key exists in env.
- Summarizer adapters return StructuredNotes { title, tldr, topics[], decisions[], openQuestions[], actionItems[{assignee,task}] }; action items are rendered grouped per person. `title` may be '' (custom prompts): show the date instead.
- Action items (todos, src/store/todo-queries.js) are editable: assignee names link to attendees in todo_assignees (src/store/people.js), deletes are soft (deleted_at), and any edit sets `touched`. A re-summarize goes through replaceAutoTodos (replaceSummary does this), which replaces only untouched items — never delete or re-seed a meeting's todos directly.
- Bot uses minimal gateway intents [Guilds, GuildVoiceStates] — do NOT add MessageContent (privileged; would fail login).
- PCM filenames are `audio/<meetingId>/<userId>_<startMs>.pcm` (avoids the v1 underscore-in-name parsing bug).
