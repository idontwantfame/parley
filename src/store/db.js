import { DatabaseSync } from 'node:sqlite';
import { dashboardQueries } from './dashboard-queries.js';

// Upper bounds for dashboard lists (newest first), so one request can never
// load an entire guild's history.
const TODO_LIST_LIMIT = 1000;
// Utterance rows with per-guild speaker renames applied (append WHERE/ORDER).
const GUILD_SPEAKER = (column) => `${column} NOT LIKE 'import-%' AND ${column} NOT LIKE 'shared-%'`;
const NAMED_UTTERANCES = `SELECT u.id, u.meeting_id, u.user_id, COALESCE(n.display_name, u.display_name) AS display_name,
    u.start_ms, u.end_ms, u.text
  FROM utterances u JOIN meetings m ON m.id = u.meeting_id
  LEFT JOIN speaker_names n ON n.guild_id = m.guild_id AND n.user_id = u.user_id`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT, channel_id TEXT, channel_name TEXT,
  started_at TEXT, ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'recording',
  transcription_complete INTEGER, audio_retained INTEGER NOT NULL DEFAULT 0,
  delivery_status TEXT, delivery_error TEXT, delivery_summary_at TEXT
);
CREATE TABLE IF NOT EXISTS attendees (
  meeting_id INTEGER, user_id TEXT, display_name TEXT,
  UNIQUE(meeting_id, user_id)
);
CREATE TABLE IF NOT EXISTS utterances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER, user_id TEXT, display_name TEXT,
  start_ms INTEGER, end_ms INTEGER, text TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS utterances_fts USING fts5(
  text, meeting_id UNINDEXED, content='utterances', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS utterances_ai AFTER INSERT ON utterances BEGIN
  INSERT INTO utterances_fts(rowid, text, meeting_id) VALUES (new.id, new.text, new.meeting_id);
END;
CREATE TRIGGER IF NOT EXISTS utterances_ad AFTER DELETE ON utterances BEGIN
  INSERT INTO utterances_fts(utterances_fts, rowid, text, meeting_id) VALUES ('delete', old.id, old.text, old.meeting_id);
END;
CREATE TABLE IF NOT EXISTS summaries (
  meeting_id INTEGER PRIMARY KEY,
  notes_json TEXT, talktime_json TEXT, model_used TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS guild_config (
  guild_id TEXT PRIMARY KEY,
  summarizer_provider TEXT, summarizer_model TEXT,
  summarizer_fallback_provider TEXT, summarizer_fallback_model TEXT,
  stt_provider TEXT, stt_model TEXT,
  whisper_model TEXT, notes_channel_id TEXT,
  use_thread INTEGER, auto_join INTEGER, auto_join_min_people INTEGER, auto_join_channel_ids TEXT,
  language TEXT, summary_language TEXT,
  summary_prompt TEXT, overview_prompt TEXT, keep_audio INTEGER,
  bot_nickname TEXT
);
CREATE TABLE IF NOT EXISTS guilds (
  guild_id TEXT PRIMARY KEY,
  name TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS speaker_names (
  guild_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  meeting_id INTEGER,
  assignee TEXT,
  task TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- seedTodos requires a meeting ID. SQLite intentionally treats NULL meeting IDs
-- as distinct, so this only deduplicates tasks that belong to a meeting.
CREATE UNIQUE INDEX IF NOT EXISTS todos_dedup ON todos(meeting_id, COALESCE(assignee, ''), task);
CREATE INDEX IF NOT EXISTS utterances_meeting ON utterances(meeting_id);
CREATE INDEX IF NOT EXISTS todos_meeting ON todos(meeting_id);
CREATE INDEX IF NOT EXISTS todos_guild ON todos(guild_id);
CREATE INDEX IF NOT EXISTS meetings_guild ON meetings(guild_id);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  journal TEXT,
  journal_updated_at TEXT,
  journal_status TEXT NOT NULL DEFAULT 'idle',
  journal_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS campaigns_guild ON campaigns(guild_id);
CREATE TABLE IF NOT EXISTS campaign_channels (
  channel_id TEXT PRIMARY KEY,
  campaign_id INTEGER NOT NULL,
  guild_id TEXT NOT NULL,
  channel_name TEXT
);
`;

export function openDb(path) {
  const sql = new DatabaseSync(path);
  sql.exec('PRAGMA journal_mode = WAL');
  // Wait up to 5s for a held write lock instead of failing instantly with
  // SQLITE_BUSY ("database is locked"). WAL gives many readers + one writer;
  // this covers brief writer/writer or writer/checkpoint overlap (e.g. the web
  // UI reading while the bot writes on meeting-end). ponytail: 5s ceiling, not a
  // fix for two concurrent bot instances — run one.
  sql.exec('PRAGMA busy_timeout = 5000');
  sql.exec(SCHEMA);

  // Migration: track whether every submitted audio track transcribed. NULL is
  // intentionally preserved for legacy meetings whose completeness is unknown.
  const meetingCols = sql.prepare(`PRAGMA table_info(meetings)`).all();
  // source: 'import' for a recording uploaded from the dashboard, NULL for a
  // Discord capture. import_error: why an import failed, for the dashboard.
  for (const column of ['delivery_status', 'delivery_error', 'delivery_summary_at', 'source', 'import_error']) {
    if (!meetingCols.some((c) => c.name === column)) sql.exec(`ALTER TABLE meetings ADD COLUMN ${column} TEXT`);
  }
  if (!meetingCols.some((c) => c.name === 'transcription_complete')) {
    sql.exec(`ALTER TABLE meetings ADD COLUMN transcription_complete INTEGER`);
  }
  // Migration: campaign memory. campaign_id groups sessions into a campaign;
  // journaled_at marks a session already folded into its campaign journal.
  if (!meetingCols.some((c) => c.name === 'campaign_id')) {
    sql.exec(`ALTER TABLE meetings ADD COLUMN campaign_id INTEGER`);
  }
  if (!meetingCols.some((c) => c.name === 'journaled_at')) {
    sql.exec(`ALTER TABLE meetings ADD COLUMN journaled_at TEXT`);
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS meetings_campaign ON meetings(campaign_id)`);
  // Interrupted journal updates are reset by resetInterruptedJournals() at boot
  // (reconcileOnBoot), not here: CLI scripts open the same db beside the bot.

  // Migration: add summary_language to dbs created before the column existed.
  const cols = sql.prepare(`PRAGMA table_info(guild_config)`).all();
  if (!cols.some((c) => c.name === 'keep_audio')) {
    sql.exec('ALTER TABLE guild_config ADD COLUMN keep_audio INTEGER');
  }
  if (!sql.prepare('PRAGMA table_info(meetings)').all().some((c) => c.name === 'audio_retained')) {
    sql.exec('ALTER TABLE meetings ADD COLUMN audio_retained INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.some((c) => c.name === 'bot_nickname')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN bot_nickname TEXT`);
  }
  if (!cols.some((c) => c.name === 'summary_language')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN summary_language TEXT`);
  }
  if (!cols.some((c) => c.name === 'summary_prompt')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN summary_prompt TEXT`);
  }
  if (!cols.some((c) => c.name === 'overview_prompt')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN overview_prompt TEXT`);
  }
  if (!cols.some((c) => c.name === 'ollama_think')) {
    sql.exec('ALTER TABLE guild_config ADD COLUMN ollama_think INTEGER');
  }
  if (!cols.some((c) => c.name === 'auto_join_min_people')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN auto_join_min_people INTEGER`);
  }
  if (!cols.some((c) => c.name === 'auto_join_channel_ids')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN auto_join_channel_ids TEXT`);
  }
  if (!cols.some((c) => c.name === 'shared_mic_user_ids')) {
    sql.exec('ALTER TABLE guild_config ADD COLUMN shared_mic_user_ids TEXT');
  }
  // Migration: add cloud STT columns to dbs created before they existed.
  if (!cols.some((c) => c.name === 'stt_provider')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN stt_provider TEXT`);
  }
  if (!cols.some((c) => c.name === 'stt_model')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN stt_model TEXT`);
  }
  // Migration: add summarizer fallback columns to dbs created before they
  // existed. NULL means "no fallback", preserving single-provider behaviour.
  if (!cols.some((c) => c.name === 'summarizer_fallback_provider')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN summarizer_fallback_provider TEXT`);
  }
  if (!cols.some((c) => c.name === 'summarizer_fallback_model')) {
    sql.exec(`ALTER TABLE guild_config ADD COLUMN summarizer_fallback_model TEXT`);
  }
  // Migration: add per-stage timing metrics to dbs created before this column
  // existed (Measurement section of the speed plan).
  const summaryCols = sql.prepare(`PRAGMA table_info(summaries)`).all();
  if (!summaryCols.some((c) => c.name === 'timings_json')) {
    sql.exec(`ALTER TABLE summaries ADD COLUMN timings_json TEXT`);
  }

  return {
    sql,
    createMeeting({ guildId, channelId, channelName, startedAt }) {
      // A voice channel linked to a campaign files every recording there into it.
      const link = channelId
        ? sql.prepare(`SELECT campaign_id FROM campaign_channels WHERE channel_id = ?`).get(channelId)
        : null;
      const r = sql.prepare(
        `INSERT INTO meetings (guild_id, channel_id, channel_name, started_at, status, campaign_id)
         VALUES (?, ?, ?, ?, 'recording', ?)`
      ).run(guildId, channelId, channelName, startedAt, link?.campaign_id ?? null);
      return r.lastInsertRowid;
    },
    // A recording uploaded from the dashboard: no voice channel, no campaign
    // link, and straight into 'processing' (there is nothing to capture).
    createImportedMeeting({ guildId, title, startedAt }) {
      const r = sql.prepare(
        `INSERT INTO meetings (guild_id, channel_id, channel_name, started_at, status, source)
         VALUES (?, 'import', ?, ?, 'processing', 'import')`
      ).run(guildId, title, startedAt);
      return Number(r.lastInsertRowid);
    },
    setImportError(id, message) {
      sql.prepare(`UPDATE meetings SET import_error = ? WHERE id = ?`).run(message ?? null, id);
    },
    setMeetingEndedAt(id, endedAt) {
      sql.prepare(`UPDATE meetings SET ended_at = ? WHERE id = ?`).run(endedAt, id);
    },
    getMeeting(id) { return sql.prepare(`SELECT * FROM meetings WHERE id = ?`).get(id); },
    // Finished meetings (completed, failed or empty) outside campaigns that
    // ended before the cutoff. Never recording/processing ones.
    expiredMeetings(cutoff) {
      return sql.prepare(`SELECT * FROM meetings
        WHERE status IN ('done', 'transcription_failed', 'summary_failed', 'empty') AND campaign_id IS NULL
        AND delivery_status IS NOT 'sending' AND julianday(COALESCE(ended_at, started_at)) < julianday(?)
        ORDER BY id`).all(cutoff);
    },
    // A journal update can't survive a restart; don't leave the UI showing a
    // spinner forever. Boot-time only (see reconcileOnBoot).
    resetInterruptedJournals() {
      return Number(sql.prepare(`UPDATE campaigns SET journal_status = 'idle' WHERE journal_status = 'updating'`).run().changes);
    },
    beginDelivery(id, summaryAt) {
      return sql.prepare(`UPDATE meetings SET delivery_status = 'sending', delivery_error = NULL,
          delivery_summary_at = ? WHERE id = ? AND delivery_status IS NOT 'sending'`).run(summaryAt, id).changes > 0;
    },
    finishDelivery(id, status, error = null) {
      sql.prepare(`UPDATE meetings SET delivery_status = ?, delivery_error = ?
        WHERE id = ? AND delivery_status = 'sending'`).run(status, error, id);
    },
    interruptDeliveries() {
      sql.prepare(`UPDATE meetings SET delivery_status = 'unknown',
        delivery_error = 'Parley restarted during delivery. Check Discord before posting again.'
        WHERE delivery_status = 'sending'`).run();
    },
    // Remove a meeting and everything attached to it. The AFTER DELETE trigger
    // on utterances keeps the FTS index in sync. Audio files are removed by the
    // caller (db layer has no fs). Wrapped in a transaction — all or nothing.
    deleteMeeting(id) {
      sql.exec('BEGIN');
      try {
        sql.prepare(`DELETE FROM utterances WHERE meeting_id = ?`).run(id);
        sql.prepare(`DELETE FROM attendees WHERE meeting_id = ?`).run(id);
        sql.prepare(`DELETE FROM summaries WHERE meeting_id = ?`).run(id);
        sql.prepare(`DELETE FROM todos WHERE meeting_id = ?`).run(id);
        // An import's speakers exist only in that recording; drop their renames.
        sql.prepare(`DELETE FROM speaker_names WHERE user_id LIKE ?`).run(`import-${Number(id)}-%`);
        sql.prepare(`DELETE FROM meetings WHERE id = ?`).run(id);
        sql.exec('COMMIT');
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
    // Move all utterances + attendees from sourceIds into targetId, then delete
    // the source meetings (and their summaries/todos). Re-summarizing the merged
    // transcript is the caller's job. Returns the ids actually merged.
    mergeMeetings(targetId, sourceIds) {
      const sources = (sourceIds || []).map(Number).filter((s) => s && s !== targetId);
      if (sources.length === 0) return [];
      const placeholders = sources.map(() => '?').join(',');
      sql.exec('BEGIN');
      try {
        // If any merged piece was already folded into a campaign journal, its
        // content is there; don't fold the combined session in a second time.
        sql.prepare(
          `UPDATE meetings SET journaled_at = COALESCE(journaled_at,
             (SELECT MAX(journaled_at) FROM meetings WHERE id IN (${placeholders})))
           WHERE id = ?`
        ).run(...sources, targetId);
        sql.prepare(`UPDATE utterances SET meeting_id = ? WHERE meeting_id IN (${placeholders})`).run(targetId, ...sources);
        // Carry over attendees not already on the target.
        sql.prepare(
          `INSERT OR IGNORE INTO attendees (meeting_id, user_id, display_name)
           SELECT ?, user_id, display_name FROM attendees WHERE meeting_id IN (${placeholders})`
        ).run(targetId, ...sources);
        sql.prepare(`DELETE FROM attendees WHERE meeting_id IN (${placeholders})`).run(...sources);
        sql.prepare(`DELETE FROM summaries WHERE meeting_id IN (${placeholders})`).run(...sources);
        sql.prepare(`DELETE FROM todos WHERE meeting_id IN (${placeholders})`).run(...sources);
        sql.prepare(`DELETE FROM meetings WHERE id IN (${placeholders})`).run(...sources);
        sql.exec('COMMIT');
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
      return sources;
    },
    // Drop a meeting's existing summary + auto-seeded todos (before re-summarizing on merge).
    clearSummary(meetingId) {
      sql.prepare(`DELETE FROM summaries WHERE meeting_id = ?`).run(meetingId);
      sql.prepare(`DELETE FROM todos WHERE meeting_id = ?`).run(meetingId);
    },
    // Atomically swap a meeting's summary + seeded todos for a freshly generated
    // one. Action items that survive the regeneration (same assignee + task)
    // keep their done state, so re-running the summary doesn't silently re-open
    // work people already ticked off. Returns the number of todos seeded.
    // `timings` (optional) is stored like saveSummary's per-stage timings.
    replaceSummary(meetingId, guildId, notes, talktime, modelUsed, todoCreatedAt, timings = null) {
      const key = (assignee, task) => `${assignee ?? ''}\u0000${task}`;
      sql.exec('BEGIN');
      try {
        const doneKeys = new Set(
          sql.prepare(`SELECT assignee, task FROM todos WHERE meeting_id = ? AND done = 1`).all(meetingId)
            .map((t) => key(t.assignee, t.task))
        );
        this.clearSummary(meetingId);
        this.saveSummary(meetingId, notes, talktime, modelUsed, new Date().toISOString(), timings);
        const n = this.seedTodos(meetingId, guildId, notes.actionItems || [], todoCreatedAt);
        if (doneKeys.size) {
          const mark = sql.prepare(`UPDATE todos SET done = 1 WHERE id = ?`);
          for (const t of sql.prepare(`SELECT id, assignee, task FROM todos WHERE meeting_id = ?`).all(meetingId)) {
            if (doneKeys.has(key(t.assignee, t.task))) mark.run(t.id);
          }
        }
        sql.exec('COMMIT');
        return n;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
    setMeetingStatus(id, status, endedAt = null) {
      // ended_at only fills in when still null: the recording-stop timestamp
      // (stamped at 'processing') must win over the pipeline-finish timestamp
      // passed at 'done', so durations reflect recording time, not pipeline time.
      sql.prepare(`UPDATE meetings SET status = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?`)
        .run(status, endedAt, id);
    },
    listRecent(guildId, limit = 10) {
      return sql.prepare(
        `SELECT m.*, (SELECT COUNT(*) FROM utterances u WHERE u.meeting_id = m.id) AS utterance_count
         FROM meetings m WHERE m.guild_id = ? ORDER BY m.id DESC LIMIT ?`
      ).all(guildId, limit);
    },
    findOrphanedMeetings() {
      return sql.prepare(`SELECT * FROM meetings WHERE status IN ('recording','processing') ORDER BY id`).all();
    },
    addAttendee(meetingId, userId, displayName) {
      sql.prepare(`INSERT OR IGNORE INTO attendees (meeting_id, user_id, display_name) VALUES (?, ?, ?)`)
        .run(meetingId, userId, displayName);
    },
    setAudioRetained(meetingId, retained) {
      sql.prepare('UPDATE meetings SET audio_retained = ? WHERE id = ?').run(retained ? 1 : 0, meetingId);
    },
    listAttendees(meetingId) {
      return sql.prepare(`
        SELECT a.meeting_id, a.user_id, COALESCE(n.display_name, a.display_name) AS display_name
        FROM attendees a JOIN meetings m ON m.id = a.meeting_id
        LEFT JOIN speaker_names n ON n.guild_id = m.guild_id AND n.user_id = a.user_id
        WHERE a.meeting_id = ?`).all(meetingId);
    },
    listGuildSpeakers(guildId) {
      return sql.prepare(`
        WITH recent AS (
          SELECT a.user_id, a.display_name,
            ROW_NUMBER() OVER (PARTITION BY a.user_id ORDER BY m.id DESC) AS position
          FROM attendees a JOIN meetings m ON m.id = a.meeting_id
          WHERE m.guild_id = ? AND ${GUILD_SPEAKER('a.user_id')}
        ), known AS (
          SELECT user_id FROM recent
          UNION SELECT user_id FROM speaker_names WHERE guild_id = ? AND ${GUILD_SPEAKER('user_id')}
        )
        SELECT k.user_id, r.display_name, n.display_name AS override
        FROM known k
        LEFT JOIN recent r ON r.user_id = k.user_id AND r.position = 1
        LEFT JOIN speaker_names n ON n.guild_id = ? AND n.user_id = k.user_id
        ORDER BY COALESCE(r.display_name, n.display_name, k.user_id) COLLATE NOCASE
      `).all(guildId, guildId, guildId);
    },
    setSpeakerName(guildId, userId, name) {
      if (name === null) {
        sql.prepare('DELETE FROM speaker_names WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
      } else {
        sql.prepare(`INSERT INTO speaker_names (guild_id, user_id, display_name) VALUES (?, ?, ?)
          ON CONFLICT(guild_id, user_id) DO UPDATE SET display_name = excluded.display_name`).run(guildId, userId, name);
      }
    },
    addUtterance({ meetingId, userId, displayName, startMs, endMs, text }) {
      sql.prepare(`INSERT INTO utterances (meeting_id, user_id, display_name, start_ms, end_ms, text)
                   VALUES (?, ?, ?, ?, ?, ?)`).run(meetingId, userId, displayName, startMs, endMs, text);
    },
    setTranscriptionComplete(meetingId, complete) {
      sql.prepare(`UPDATE meetings SET transcription_complete = ? WHERE id = ?`)
        .run(complete == null ? null : (complete ? 1 : 0), meetingId);
    },
    replaceUtterances(meetingId, utterances, { complete, sharedSpeakers }) {
      const insert = sql.prepare(
        `INSERT INTO utterances (meeting_id, user_id, display_name, start_ms, end_ms, text)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      sql.exec('BEGIN');
      try {
        sql.prepare(`DELETE FROM utterances WHERE meeting_id = ?`).run(meetingId);
        if (sharedSpeakers) {
          sql.prepare(`DELETE FROM attendees WHERE meeting_id = ? AND user_id LIKE ?`).run(meetingId, `shared-${meetingId}-%`);
          for (const [userId, name] of sharedSpeakers) this.addAttendee(meetingId, userId, name);
        }
        for (const u of utterances) {
          insert.run(meetingId, u.userId, u.displayName, u.startMs, u.endMs, u.text);
        }
        sql.prepare(`UPDATE meetings SET transcription_complete = ? WHERE id = ?`)
          .run(complete ? 1 : 0, meetingId);
        if (sharedSpeakers?.size) {
          sql.prepare(`UPDATE meetings SET status = 'speaker_review' WHERE id = ?`).run(meetingId);
        }
        sql.exec('COMMIT');
      } catch (err) {
        try { sql.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
        throw err;
      }
    },
    listUtterances(meetingId) {
      return sql.prepare(`${NAMED_UTTERANCES} WHERE u.meeting_id = ? ORDER BY u.start_ms`).all(meetingId);
    },
    approveSpeakerReview(meetingId, names) {
      sql.exec('BEGIN IMMEDIATE');
      try {
        const claim = sql.prepare(`UPDATE meetings SET status = 'processing' WHERE id = ? AND status = 'speaker_review'`).run(meetingId);
        if (claim.changes) {
          const renameUtterances = sql.prepare('UPDATE utterances SET display_name = ? WHERE meeting_id = ? AND user_id = ?');
          const renameAttendee = sql.prepare('UPDATE attendees SET display_name = ? WHERE meeting_id = ? AND user_id = ?');
          for (const [userId, name] of names) {
            renameUtterances.run(name, meetingId, userId);
            renameAttendee.run(name, meetingId, userId);
          }
        }
        sql.exec('COMMIT');
        return !!claim.changes;
      } catch (error) {
        try { sql.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
        throw error;
      }
    },
    // Does the meeting have any transcript line? (Existence only — cheap.)
    hasUtterances(meetingId) {
      return !!sql.prepare(`SELECT EXISTS (SELECT 1 FROM utterances WHERE meeting_id = ?) AS found`).get(meetingId).found;
    },
    // The last `n` utterances of a meeting, oldest first (speaker renames applied).
    listLastUtterances(meetingId, n) {
      return sql.prepare(
        `SELECT * FROM (${NAMED_UTTERANCES} WHERE u.meeting_id = ? ORDER BY u.start_ms DESC, u.id DESC LIMIT ?)
          ORDER BY start_ms, id`
      ).all(meetingId, n);
    },
    searchUtterances(guildId, keyword) {
      // Bind user input as a quoted FTS5 phrase literal so operator chars never
      // throw. NUL would end the C string early ("unterminated string").
      const safe = `"${String(keyword).replace(/\u0000/g, ' ').replace(/"/g, '""')}"`;
      // Two phases: rank the guild's matches on (meeting, utterance) ids only,
      // then load text and speaker names for the 50 winners — the sort no
      // longer carries every matching row's text and name lookup.
      return sql.prepare(
        `WITH hits AS (
           SELECT u.id, u.meeting_id FROM utterances_fts f
           JOIN utterances u ON u.id = f.rowid
           JOIN meetings m ON m.id = u.meeting_id
           WHERE m.guild_id = ? AND utterances_fts MATCH ?
           ORDER BY u.meeting_id DESC, u.id LIMIT 50)
         SELECT u.id, u.meeting_id, u.user_id, COALESCE(n.display_name, u.display_name) AS display_name,
           u.start_ms, u.end_ms, u.text FROM hits h
         JOIN utterances u ON u.id = h.id
         LEFT JOIN speaker_names n ON n.guild_id = ? AND n.user_id = u.user_id
         ORDER BY h.meeting_id DESC, h.id`
      ).all(guildId, safe, guildId);
    },
    // `createdAt` and `timings` are both optional and backward-compatible:
    // existing callers (retry.js/api.js pass 4 args; a couple of scripts/tests
    // pass a 5th createdAt override for backfilled data) keep working
    // unchanged. `timings` (transcribeMs/summarizeMs/tracks/audioMs) is a new,
    // purely additive 6th arg from the orchestrator's per-stage measurement.
    saveSummary(meetingId, notes, talktime, modelUsed, createdAt = new Date().toISOString(), timings = null) {
      sql.prepare(
        `INSERT OR REPLACE INTO summaries (meeting_id, notes_json, talktime_json, model_used, timings_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(meetingId, JSON.stringify(notes), JSON.stringify(talktime), modelUsed, timings ? JSON.stringify(timings) : null, createdAt);
    },
    getSummary(meetingId) {
      const row = sql.prepare(`SELECT * FROM summaries WHERE meeting_id = ?`).get(meetingId);
      if (!row) return null;
      const { notes_json, talktime_json, timings_json, ...rest } = row;
      let timings = null;
      try { if (timings_json) timings = JSON.parse(timings_json); } catch { /* null-safe */ }
      return { ...rest, notes: JSON.parse(notes_json), talktime: JSON.parse(talktime_json), timings };
    },
    seedTodos(meetingId, guildId, actionItems, createdAt = new Date().toISOString()) {
      const stmt = sql.prepare(
        `INSERT OR IGNORE INTO todos (guild_id, meeting_id, assignee, task, created_at)
         VALUES (?, ?, ?, ?, ?)`
      );
      let n = 0;
      for (const a of actionItems || []) {
        if (!a || !a.task) continue;
        const r = stmt.run(guildId, meetingId, a.assignee ?? null, a.task, createdAt);
        n += r.changes;
      }
      return n;
    },
    listTodos(guildId, { open = false, assignee, limit = TODO_LIST_LIMIT } = {}) {
      const where = ['guild_id = ?'];
      const args = [guildId];
      if (open) where.push('done = 0');
      if (assignee !== undefined) {
        if (assignee === null) where.push('assignee IS NULL');
        else { where.push('assignee = ?'); args.push(assignee); }
      }
      return sql.prepare(`SELECT * FROM todos WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, limit);
    },
    listMeetingTodos(meetingId) {
      return sql.prepare(`SELECT * FROM todos WHERE meeting_id = ? ORDER BY id DESC`).all(meetingId);
    },
    listAssignees(guildId) {
      // NULL sorts first (SQLite), then alphabetical — the dropdown renders NULL as "Unassigned".
      return sql.prepare(
        `SELECT DISTINCT assignee FROM todos WHERE guild_id = ? ORDER BY assignee IS NOT NULL, assignee`
      ).all(guildId);
    },
    setTodoDone(id, done) {
      sql.prepare(`UPDATE todos SET done = ? WHERE id = ?`).run(done ? 1 : 0, id);
    },
    listGuilds() {
      return sql.prepare(
        `SELECT guild_id FROM meetings WHERE guild_id IS NOT NULL
         UNION SELECT guild_id FROM guild_config WHERE guild_id IS NOT NULL
         UNION SELECT guild_id FROM guilds WHERE guild_id IS NOT NULL`
      ).all();
    },
    // Has this guild ever been seen (meetings, settings or the bot's guild list)?
    isKnownGuild(guildId) {
      return !!sql.prepare(
        `SELECT 1 FROM meetings WHERE guild_id = ?1
         UNION ALL SELECT 1 FROM guild_config WHERE guild_id = ?1
         UNION ALL SELECT 1 FROM guilds WHERE guild_id = ?1 LIMIT 1`
      ).get(guildId);
    },
    // Persist a guild's human name so the web UI can label it without a live
    // Discord client (e.g. the standalone API server). Called on bot ready /
    // guildCreate. Idempotent; updates the name if it changed.
    upsertGuild(guildId, name) {
      if (!guildId) return;
      sql.prepare(
        `INSERT INTO guilds (guild_id, name, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`
      ).run(guildId, name ?? null, new Date().toISOString());
    },
    // Map of guild_id -> name for every guild we've seen a name for.
    getGuildNames() {
      const rows = sql.prepare(`SELECT guild_id, name FROM guilds WHERE name IS NOT NULL`).all();
      return Object.fromEntries(rows.map((r) => [r.guild_id, r.name]));
    },
    backfillTodos() {
      // Seed any todos missing from summaries. Use each summary's own created_at
      // (falling back to the meeting's start) so backfilled todos carry the real
      // meeting date — not the time the backfill happened to run. Otherwise every
      // backfilled item collapses onto one day in the Action items view.
      const rows = sql.prepare(
        `SELECT s.meeting_id, m.guild_id, s.notes_json,
                COALESCE(s.created_at, m.started_at) AS created_at
           FROM summaries s JOIN meetings m ON m.id = s.meeting_id`
      ).all();
      let n = 0;
      for (const row of rows) {
        const notes = JSON.parse(row.notes_json);
        n += this.seedTodos(row.meeting_id, row.guild_id, notes.actionItems || [], row.created_at);
      }
      // Repair pass: realign any existing todo whose created_at drifted from its
      // summary date (e.g. seeded by an older backfill that used now()).
      this.realignTodoDates();
      return n;
    },

    // Re-stamp every todo's created_at to its summary's created_at (or the
    // meeting's started_at). Fixes historical rows that were all seeded with the
    // backfill run time. Returns the number of rows changed.
    realignTodoDates() {
      const r = sql.prepare(
        `UPDATE todos
            SET created_at = COALESCE(
              (SELECT s.created_at FROM summaries s WHERE s.meeting_id = todos.meeting_id),
              (SELECT m.started_at FROM meetings m WHERE m.id = todos.meeting_id),
              created_at
            )
          WHERE meeting_id IS NOT NULL
            AND created_at IS NOT (
              SELECT COALESCE(s.created_at, m.started_at)
                FROM meetings m LEFT JOIN summaries s ON s.meeting_id = m.id
               WHERE m.id = todos.meeting_id
            )`
      ).run();
      return r.changes;
    },

    // ── Campaigns ───────────────────────────────────────────────────────────
    // A campaign groups many meetings ("sessions") and owns a living journal
    // the LLM updates after each one. Voice channels link to a campaign so new
    // recordings there join it automatically (see createMeeting).
    createCampaign({ guildId, name }) {
      const r = sql.prepare(
        `INSERT INTO campaigns (guild_id, name, created_at) VALUES (?, ?, ?)`
      ).run(guildId, name, new Date().toISOString());
      return Number(r.lastInsertRowid);
    },
    getCampaign(id) {
      return sql.prepare(`SELECT * FROM campaigns WHERE id = ?`).get(id) ?? null;
    },
    // `limit` (newest activity first) bounds dashboard lists; -1 = all.
    listCampaigns(guildId, { limit = -1 } = {}) {
      const rows = sql.prepare(
        `SELECT c.*,
            (SELECT COUNT(*) FROM meetings m WHERE m.campaign_id = c.id AND m.status != 'empty') AS session_count,
            (SELECT COUNT(*) FROM meetings m WHERE m.campaign_id = c.id AND m.status = 'done' AND m.journaled_at IS NULL) AS pending_count,
            (SELECT MAX(m.started_at) FROM meetings m WHERE m.campaign_id = c.id) AS last_session_at
         FROM campaigns c WHERE c.guild_id = ?
         ORDER BY COALESCE(last_session_at, c.created_at) DESC LIMIT ?`
      ).all(guildId, limit);
      return rows.map((c) => ({ ...c, channels: this.listCampaignChannels(c.id) }));
    },
    renameCampaign(id, name) {
      sql.prepare(`UPDATE campaigns SET name = ? WHERE id = ?`).run(name, id);
    },
    // Sessions stay in the archive; they just stop belonging to a campaign.
    deleteCampaign(id) {
      sql.exec('BEGIN');
      try {
        sql.prepare(`UPDATE meetings SET campaign_id = NULL, journaled_at = NULL WHERE campaign_id = ?`).run(id);
        sql.prepare(`DELETE FROM campaign_channels WHERE campaign_id = ?`).run(id);
        sql.prepare(`DELETE FROM campaigns WHERE id = ?`).run(id);
        sql.exec('COMMIT');
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
    // Link a voice channel (a channel belongs to at most one campaign). With
    // includePast, earlier recordings from that channel that aren't in another
    // campaign join this one too. Returns how many past sessions were attached.
    linkCampaignChannel(campaignId, { guildId, channelId, channelName = null, includePast = false }) {
      sql.prepare(
        `INSERT INTO campaign_channels (channel_id, campaign_id, guild_id, channel_name) VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET campaign_id = excluded.campaign_id,
           channel_name = COALESCE(excluded.channel_name, campaign_channels.channel_name)`
      ).run(channelId, campaignId, guildId, channelName);
      if (!includePast) return 0;
      return Number(sql.prepare(
        `UPDATE meetings SET campaign_id = ? WHERE channel_id = ? AND guild_id = ? AND campaign_id IS NULL`
      ).run(campaignId, channelId, guildId).changes);
    },
    // Only removes the link when the channel belongs to this campaign.
    unlinkCampaignChannel(campaignId, channelId) {
      return sql.prepare(`DELETE FROM campaign_channels WHERE campaign_id = ? AND channel_id = ?`)
        .run(campaignId, channelId).changes > 0;
    },
    listCampaignChannels(campaignId) {
      return sql.prepare(
        `SELECT channel_id, channel_name FROM campaign_channels WHERE campaign_id = ? ORDER BY channel_name`
      ).all(campaignId);
    },
    campaignForChannel(channelId) {
      const row = sql.prepare(`SELECT campaign_id FROM campaign_channels WHERE channel_id = ?`).get(channelId);
      return row ? this.getCampaign(row.campaign_id) : null;
    },
    // Moving a session to a different campaign clears its journaled mark: the
    // new campaign's journal has never seen it.
    setMeetingCampaign(meetingId, campaignId) {
      sql.prepare(
        `UPDATE meetings SET journaled_at = CASE WHEN campaign_id IS ? THEN journaled_at ELSE NULL END,
                             campaign_id = ? WHERE id = ?`
      ).run(campaignId ?? null, campaignId ?? null, meetingId);
    },
    // Every session in a campaign, oldest first, numbered 1..n, with its notes.
    listCampaignSessions(campaignId) {
      const rows = sql.prepare(
        `SELECT m.*, s.notes_json,
            (SELECT COUNT(*) FROM utterances u WHERE u.meeting_id = m.id) AS utterance_count
           FROM meetings m LEFT JOIN summaries s ON s.meeting_id = m.id
          WHERE m.campaign_id = ? AND m.status != 'empty'
          ORDER BY m.started_at, m.id`
      ).all(campaignId);
      return rows.map(({ notes_json, ...m }, i) => {
        let notes = null;
        try { if (notes_json) notes = JSON.parse(notes_json); } catch { /* unreadable → null */ }
        return { ...m, number: i + 1, notes };
      });
    },
    setCampaignJournal(campaignId, journal) {
      sql.prepare(`UPDATE campaigns SET journal = ?, journal_updated_at = ? WHERE id = ?`)
        .run(journal, new Date().toISOString(), campaignId);
    },
    setJournalStatus(campaignId, status, error = null) {
      sql.prepare(`UPDATE campaigns SET journal_status = ?, journal_error = ? WHERE id = ?`)
        .run(status, error, campaignId);
    },
    markJournaled(meetingId, at = new Date().toISOString()) {
      sql.prepare(`UPDATE meetings SET journaled_at = ? WHERE id = ?`).run(at, meetingId);
    },
    clearJournaled(campaignId) {
      sql.prepare(`UPDATE meetings SET journaled_at = NULL WHERE campaign_id = ?`).run(campaignId);
    },
    // Best-matching utterances across a campaign for an FTS5 query string
    // (built by the caller from escaped terms), best match first.
    // NUL would cut the query short inside a quoted term; treat it as a space.
    searchCampaignUtterances(campaignId, ftsQuery, limit = 15) {
      return sql.prepare(
        `SELECT u.* FROM utterances_fts f
           JOIN utterances u ON u.id = f.rowid
           JOIN meetings m ON m.id = u.meeting_id
          WHERE m.campaign_id = ? AND utterances_fts MATCH ?
          ORDER BY bm25(utterances_fts) LIMIT ?`
      ).all(campaignId, String(ftsQuery).replace(/\u0000/g, ' '), limit);
    },
    firstUtteranceMs(meetingId) {
      return sql.prepare(`SELECT MIN(start_ms) AS t FROM utterances WHERE meeting_id = ?`).get(meetingId)?.t ?? null;
    },
    utterancesBetween(meetingId, fromMs, toMs) {
      return sql.prepare(
        `${NAMED_UTTERANCES} WHERE u.meeting_id = ? AND u.start_ms BETWEEN ? AND ? ORDER BY u.start_ms`
      ).all(meetingId, fromMs, toMs);
    },

    // Dashboard aggregates (meeting list, neighbours, stats): dashboard-queries.js.
    ...dashboardQueries(sql),
  };
}
