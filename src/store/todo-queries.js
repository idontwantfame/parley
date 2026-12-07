// src/store/todo-queries.js
// Action items ("todos"): seeding them from summaries, editing them, and the
// links from the summarizer's assignee names to people (todo_assignees, see
// people.js). Mixed into the object returned by openDb (src/store/db.js).
import { resolveAssignees } from './people.js';

// Upper bound for a guild's todo list (newest first), so one request can
// never load an entire guild's history.
const TODO_LIST_LIMIT = 1000;

// Todo rows plus the title of the meeting they came from.
const TODO_SELECT = `SELECT t.*, json_extract(s.notes_json, '$.title') AS meeting_title
  FROM todos t LEFT JOIN summaries s ON s.meeting_id = t.meeting_id`;

const normTask = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const todoError = (message, code) => Object.assign(new Error(message), { code });
const assigneeKey = (a) => a.userId ?? `name:${a.name.toLowerCase()}`;

// Migration: make todos editable and link assignees to people. Adds the
// edit-tracking columns to older dbs (items already checked done count as
// touched, so a re-summarize keeps them), then links every todo that has an
// assignee string but no assignee rows yet. One transaction, and the linking
// step only picks up unlinked todos, so an interrupted run finishes on the
// next boot and a completed one is a no-op.
export function migrateEditableTodos(sql) {
  const cols = sql.prepare(`PRAGMA table_info(todos)`).all().map((c) => c.name);
  const unlinked = sql.prepare(
    `SELECT id, meeting_id, assignee FROM todos
      WHERE assignee IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM todo_assignees ta WHERE ta.todo_id = todos.id)`
  );
  const attendeesOf = sql.prepare(`SELECT user_id, display_name FROM attendees WHERE meeting_id = ?`);
  const insert = sql.prepare(`INSERT INTO todo_assignees (todo_id, user_id, display_name) VALUES (?, ?, ?)`);
  sql.exec('BEGIN');
  try {
    if (!cols.includes('source_task')) {
      sql.exec(`ALTER TABLE todos ADD COLUMN source_task TEXT`);
      sql.exec(`UPDATE todos SET source_task = task`);
    }
    if (!cols.includes('touched')) {
      sql.exec(`ALTER TABLE todos ADD COLUMN touched INTEGER NOT NULL DEFAULT 0`);
      sql.exec(`UPDATE todos SET touched = 1 WHERE done = 1`);
    }
    if (!cols.includes('deleted_at')) sql.exec(`ALTER TABLE todos ADD COLUMN deleted_at TEXT`);
    const cache = new Map();
    for (const t of unlinked.all()) {
      if (!cache.has(t.meeting_id)) cache.set(t.meeting_id, attendeesOf.all(t.meeting_id));
      for (const a of resolveAssignees(t.assignee, cache.get(t.meeting_id))) insert.run(t.id, a.userId, a.displayName);
    }
    sql.exec('COMMIT');
  } catch (e) {
    try { sql.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
    throw e;
  }
}

/**
 * @param {import('node:sqlite').DatabaseSync} sql
 * @param {object} deps
 * @param {(fn: () => any) => any} deps.tx nest-safe transaction runner
 * @param {(meetingId: number) => Array<{ user_id: string, display_name: string }>} deps.attendees
 *   a meeting's attendees, speaker renames applied
 * @param {(guildId: string) => Array<{ user_id: string, display_name: string|null, override: string|null }>} deps.speakers
 *   the guild's Discord speakers (no imported or shared-mic voices)
 */
export function todoQueries(sql, { tx, attendees, speakers }) {
  // Every user id in the guild → its current name: a member's rename or
  // latest display name, and renames of imported or shared-mic voices.
  function currentNames(guildId) {
    const names = new Map(queries.listPeople(guildId).map((p) => [p.userId, p.name]));
    for (const r of sql.prepare(`SELECT user_id, display_name FROM speaker_names WHERE guild_id = ?`).all(guildId)) {
      if (!names.has(r.user_id)) names.set(r.user_id, r.display_name);
    }
    return names;
  }

  // Assignees of the given todo ids, keyed by todo id, under current names.
  function assigneesByTodo(todoIds, names) {
    const by = new Map(todoIds.map((id) => [id, []]));
    if (todoIds.length === 0) return by;
    const rows = sql.prepare(
      `SELECT todo_id, user_id, display_name FROM todo_assignees
        WHERE todo_id IN (${todoIds.map(() => '?').join(',')}) ORDER BY rowid`
    ).all(...todoIds);
    for (const r of rows) {
      by.get(r.todo_id)?.push({ userId: r.user_id, name: (r.user_id && names.get(r.user_id)) || r.display_name });
    }
    return by;
  }

  function withAssignees(rows, guildId) {
    if (rows.length === 0) return [];
    const by = assigneesByTodo(rows.map((r) => r.id), currentNames(guildId));
    return rows.map((r) => ({ ...r, assignees: by.get(r.id) }));
  }

  function insertAssignees(todoId, assignees) {
    const stmt = sql.prepare(`INSERT INTO todo_assignees (todo_id, user_id, display_name) VALUES (?, ?, ?)`);
    for (const a of assignees) stmt.run(todoId, a.userId ?? null, a.displayName);
  }

  // A patch's assignees ([{ userId }] for a known person, [{ name }] for free
  // text) as { userId, displayName } rows; unnamed entries and repeats of the
  // same person are dropped.
  function resolvePatchAssignees(guildId, assignees) {
    const names = currentNames(guildId);
    const rows = (assignees || [])
      .map((a) => (a?.userId
        ? { userId: String(a.userId), displayName: names.get(String(a.userId)) || a.name || String(a.userId) }
        : { userId: null, displayName: String(a?.name ?? '').trim() }))
      .filter((a) => a.displayName);
    const key = (a) => assigneeKey({ userId: a.userId, name: a.displayName });
    return rows.filter((a, i) => rows.findIndex((b) => key(b) === key(a)) === i);
  }

  // The SET clause and arguments of an updateTodo patch, and the task and
  // assignee text the todo will have after it.
  function updateSets(todo, { done, task, resolved }) {
    const sets = ['touched = 1'];
    const args = [];
    const next = { task: todo.task, assignee: todo.assignee };
    if (done !== undefined) { sets.push('done = ?'); args.push(done ? 1 : 0); }
    if (task !== undefined) {
      next.task = String(task).trim();
      if (!next.task) throw todoError('Task text cannot be empty.', 'INVALID');
      sets.push('task = ?');
      args.push(next.task);
    }
    if (resolved) {
      next.assignee = resolved.length ? resolved.map((a) => a.displayName).join(', ') : null;
      sets.push('assignee = ?');
      args.push(next.assignee);
    }
    return { sets, args, next };
  }

  // Another todo of the meeting that already has this task and assignee text
  // (the unique todos_dedup index allows only one). A live one blocks the
  // edit; a deleted one, which nobody can see, gives way to it.
  function clearClash(todo, id, next) {
    const clash = sql.prepare(
      `SELECT id, deleted_at FROM todos
        WHERE meeting_id = ? AND id != ? AND task = ? AND COALESCE(assignee, '') = COALESCE(?, '')`
    ).get(todo.meeting_id, id, next.task, next.assignee);
    if (!clash) return;
    if (!clash.deleted_at) throw todoError('Another action item in this meeting already says that.', 'DUPLICATE');
    sql.prepare(`DELETE FROM todo_assignees WHERE todo_id = ?`).run(clash.id);
    sql.prepare(`DELETE FROM todos WHERE id = ?`).run(clash.id);
  }

  const queries = {
    // Insert the summarizer's action items and link each assignee name to a
    // meeting attendee. Skips an item whose (assignee, task) already exists.
    seedTodos(meetingId, guildId, actionItems, createdAt = new Date().toISOString()) {
      const stmt = sql.prepare(
        `INSERT OR IGNORE INTO todos (guild_id, meeting_id, assignee, task, source_task, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      const people = attendees(meetingId);
      return tx(() => {
        let n = 0;
        for (const a of actionItems || []) {
          if (!a || !a.task) continue;
          const r = stmt.run(guildId, meetingId, a.assignee ?? null, a.task, a.task, createdAt);
          if (r.changes === 0) continue;
          insertAssignees(Number(r.lastInsertRowid), resolveAssignees(a.assignee, people));
          n += 1;
        }
        return n;
      });
    },
    // Swap a meeting's auto-generated todos for a new summary's. Todos a person
    // touched (checked, edited, reassigned, deleted, merged) stay as they are,
    // and a new item whose task matches a kept todo's current or original text
    // is skipped, so a re-summarize never undoes a person's work.
    replaceAutoTodos(meetingId, guildId, actionItems, createdAt) {
      return tx(() => {
        sql.prepare(`DELETE FROM todo_assignees WHERE todo_id IN (SELECT id FROM todos WHERE meeting_id = ? AND touched = 0)`).run(meetingId);
        sql.prepare(`DELETE FROM todos WHERE meeting_id = ? AND touched = 0`).run(meetingId);
        return queries.seedMissingTodos(meetingId, guildId, actionItems, createdAt);
      });
    },
    // Seed only the items no existing todo of the meeting covers, comparing
    // against every todo's current and original text, deleted ones included.
    seedMissingTodos(meetingId, guildId, actionItems, createdAt) {
      const kept = new Set();
      for (const t of sql.prepare(`SELECT task, source_task FROM todos WHERE meeting_id = ?`).all(meetingId)) {
        kept.add(normTask(t.task));
        if (t.source_task) kept.add(normTask(t.source_task));
      }
      const fresh = (actionItems || []).filter((a) => a?.task && !kept.has(normTask(a.task)));
      return queries.seedTodos(meetingId, guildId, fresh, createdAt);
    },
    // A guild's todos, newest first, each with `assignees: [{ userId, name }]`.
    // Deleted todos are left out unless `includeDeleted`.
    listTodos(guildId, { open = false, assignee, includeDeleted = false, limit = TODO_LIST_LIMIT } = {}) {
      const where = ['t.guild_id = ?'];
      const args = [guildId];
      if (!includeDeleted) where.push('t.deleted_at IS NULL');
      if (open) where.push('t.done = 0');
      if (assignee !== undefined) {
        if (assignee === null) where.push('t.assignee IS NULL');
        else { where.push('t.assignee = ?'); args.push(assignee); }
      }
      const rows = sql.prepare(`${TODO_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT ?`)
        .all(...args, limit);
      return withAssignees(rows, guildId);
    },
    // One meeting's live todos, newest first, with assignees.
    listMeetingTodos(meetingId) {
      const rows = sql.prepare(`${TODO_SELECT} WHERE t.meeting_id = ? AND t.deleted_at IS NULL ORDER BY t.id DESC`)
        .all(meetingId);
      return withAssignees(rows, rows[0]?.guild_id);
    },
    getTodo(id) {
      const row = sql.prepare(`${TODO_SELECT} WHERE t.id = ?`).get(id);
      return row ? withAssignees([row], row.guild_id)[0] : null;
    },
    listAssignees(guildId) {
      // NULL sorts first (SQLite), then alphabetical — the dropdown renders NULL as "Unassigned".
      return sql.prepare(
        `SELECT DISTINCT assignee FROM todos WHERE guild_id = ? AND deleted_at IS NULL ORDER BY assignee IS NOT NULL, assignee`
      ).all(guildId);
    },
    // The guild's Discord members who attended a meeting, by user id, under
    // their rename or latest display name, sorted by name. Imported and
    // shared-mic voices are per-meeting, so they are not listed.
    listPeople(guildId) {
      return speakers(guildId)
        .map((s) => ({ userId: s.user_id, name: s.override || s.display_name }))
        .filter((p) => p.name)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    setTodoDone(id, done) {
      sql.prepare(`UPDATE todos SET done = ?, touched = 1 WHERE id = ?`).run(done ? 1 : 0, id);
    },
    // Edit a todo. `patch` may carry `done`, `task`, and `assignees`
    // ([{ userId }] for a known person or [{ name }] for free text; [] means
    // unassigned). Throws err.code 'INVALID' for empty text and 'DUPLICATE'
    // when the edit would make the todo identical to another one in the same
    // meeting. Returns the updated todo, or null when there is none.
    updateTodo(id, { done, task, assignees } = {}) {
      const todo = sql.prepare(`SELECT guild_id, meeting_id, task, assignee FROM todos WHERE id = ?`).get(id);
      if (!todo) return null;
      const resolved = assignees === undefined ? null : resolvePatchAssignees(todo.guild_id, assignees);
      const { sets, args, next } = updateSets(todo, { done, task, resolved });
      tx(() => {
        clearClash(todo, id, next);
        sql.prepare(`UPDATE todos SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
        if (resolved) {
          sql.prepare(`DELETE FROM todo_assignees WHERE todo_id = ?`).run(id);
          insertAssignees(id, resolved);
        }
      });
      return queries.getTodo(id);
    },
    // Soft delete, so a re-summarize or backfill never brings the item back.
    deleteTodo(id) {
      return sql.prepare(`UPDATE todos SET deleted_at = ?, touched = 1 WHERE id = ? AND deleted_at IS NULL`)
        .run(new Date().toISOString(), id).changes > 0;
    },
    restoreTodo(id) {
      return sql.prepare(`UPDATE todos SET deleted_at = NULL WHERE id = ?`).run(id).changes > 0;
    },
    // Fold duplicate todos into the oldest one: it gains every assignee, stays
    // open unless all were done, and the others are deleted. All ids must be
    // live todos of one guild. Returns the kept todo.
    mergeTodos(ids) {
      const uniq = [...new Set((Array.isArray(ids) ? ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
      if (uniq.length < 2) throw todoError('Pick at least two action items to merge.', 'INVALID');
      const rows = sql.prepare(
        `SELECT * FROM todos WHERE deleted_at IS NULL AND id IN (${uniq.map(() => '?').join(',')}) ORDER BY id`
      ).all(...uniq);
      if (rows.length !== uniq.length) throw todoError('Some action items no longer exist.', 'NOT_FOUND');
      if (new Set(rows.map((r) => r.guild_id)).size > 1) {
        throw todoError('Action items belong to different servers.', 'INVALID');
      }
      const [keep, ...rest] = rows;
      const by = assigneesByTodo(rows.map((r) => r.id), currentNames(keep.guild_id));
      const all = rows.flatMap((r) => by.get(r.id));
      const merged = all.filter((a, i) => all.findIndex((b) => assigneeKey(b) === assigneeKey(a)) === i);
      return tx(() => {
        for (const r of rest) queries.deleteTodo(r.id);
        return queries.updateTodo(keep.id, {
          done: rows.every((r) => r.done),
          assignees: merged.map((a) => (a.userId ? { userId: a.userId, name: a.name } : { name: a.name })),
        });
      });
    },
    backfillTodos() {
      // Seed any todos missing from summaries. Use each summary's own created_at
      // (falling back to the meeting's start) so backfilled todos carry the real
      // meeting date — not the time the backfill happened to run. Otherwise every
      // backfilled item collapses onto one day in the Action items view.
      // seedMissingTodos matches original text too, so an item a person edited
      // or deleted never comes back on the next boot.
      const rows = sql.prepare(
        `SELECT s.meeting_id, m.guild_id, s.notes_json,
                COALESCE(s.created_at, m.started_at) AS created_at
           FROM summaries s JOIN meetings m ON m.id = s.meeting_id`
      ).all();
      let n = 0;
      for (const row of rows) {
        const notes = JSON.parse(row.notes_json);
        n += queries.seedMissingTodos(row.meeting_id, row.guild_id, notes.actionItems || [], row.created_at);
      }
      // Repair pass: realign any existing todo whose created_at drifted from its
      // summary date (e.g. seeded by an older backfill that used now()).
      queries.realignTodoDates();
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
  };
  return queries;
}
