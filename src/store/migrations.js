// Brings a database file up to the current schema. Every start runs all steps:
// each one only adds what is missing, so a repeated run changes nothing.
import { migrateEditableTodos } from './todo-queries.js';

// Raise this with every change to the schema. A database with a higher number
// was written by a newer Parley and is refused instead of being used half-known.
export const SCHEMA_VERSION = 1;

// Columns added after a table was first released: table -> column -> type.
const ADDED_COLUMNS = {
  meetings: {
    delivery_status: 'TEXT',
    delivery_error: 'TEXT',
    delivery_summary_at: 'TEXT',
    // 'import' for a recording uploaded from the dashboard, NULL for a Discord
    // capture; import_error is why an import failed.
    source: 'TEXT',
    import_error: 'TEXT',
    // Whether every submitted track was transcribed. NULL for meetings from
    // before this column: their completeness is unknown.
    transcription_complete: 'INTEGER',
    // What is missing from a transcript. lost_turns could not be recorded, so no
    // retry brings them back; transcription_failures were recorded (NULL for
    // meetings from before this column).
    lost_turns: 'INTEGER NOT NULL DEFAULT 0',
    transcription_failures: 'INTEGER',
    // Set once other meetings were merged into this one. Its audio then covers
    // only a part of its transcript, so it must not be transcribed again.
    merged_at: 'TEXT',
    // The campaign a session belongs to, and when it was folded into its journal.
    campaign_id: 'INTEGER',
    journaled_at: 'TEXT',
    audio_retained: 'INTEGER NOT NULL DEFAULT 0',
    // When the status was last set (NULL for meetings from before this column).
    status_at: 'TEXT',
  },
  guild_config: {
    keep_audio: 'INTEGER',
    bot_nickname: 'TEXT',
    summary_language: 'TEXT',
    summary_prompt: 'TEXT',
    overview_prompt: 'TEXT',
    ollama_think: 'INTEGER',
    auto_join_min_people: 'INTEGER',
    auto_join_channel_ids: 'TEXT',
    shared_mic_user_ids: 'TEXT',
    stt_provider: 'TEXT',
    stt_model: 'TEXT',
    summarizer_fallback_provider: 'TEXT', // NULL: no fallback
    summarizer_fallback_model: 'TEXT',
  },
  summaries: { timings_json: 'TEXT' },
};

function addMissingColumns(sql) {
  for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
    const present = new Set(sql.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [column, type] of Object.entries(columns)) {
      if (!present.has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
}

/**
 * Run `upgrade` as one transaction that holds the write lock from the start, so
 * two processes that open an old database upgrade it one after the other, and a
 * failed upgrade leaves nothing half done.
 */
export function withUpgradeLock(sql, upgrade) {
  sql.exec('BEGIN IMMEDIATE');
  try {
    upgrade();
    sql.exec('COMMIT');
  } catch (e) {
    try { sql.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
    throw e;
  }
}

/** `schema`: the CREATE … IF NOT EXISTS statements of the current version. */
export function migrate(sql, schema) {
  withUpgradeLock(sql, () => {
    const stored = sql.prepare('PRAGMA user_version').get().user_version;
    if (stored > SCHEMA_VERSION) {
      throw new Error(`This database was written by a newer version of Parley (schema ${stored}, this version knows ${SCHEMA_VERSION}). `
        + 'Start the newer version again, or restore the backup from before the upgrade.');
    }
    sql.exec(schema);
    addMissingColumns(sql);
    sql.exec('CREATE INDEX IF NOT EXISTS meetings_campaign ON meetings(campaign_id)');
    migrateEditableTodos(sql);
    if (stored !== SCHEMA_VERSION) sql.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}
