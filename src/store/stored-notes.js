/** SQL for the title in a summaries row `s`; NULL when its JSON is damaged. */
export const NOTES_TITLE = `CASE WHEN json_valid(s.notes_json) THEN json_extract(s.notes_json, '$.title') END`;

/**
 * The notes in a summaries row, or null (logged) when the row is damaged, so
 * one unreadable row never takes the rest of Parley down with it.
 */
export function parseNotesRow({ meeting_id: meetingId, notes_json: json }) {
  try {
    const notes = JSON.parse(json);
    if (notes && typeof notes === 'object') return notes;
  } catch { /* reported below */ }
  console.warn(`[db] the stored notes of meeting ${meetingId} are damaged; skipping them. Regenerate its summary to replace them.`);
  return null;
}
