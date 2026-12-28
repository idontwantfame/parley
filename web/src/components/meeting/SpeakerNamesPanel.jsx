import { useState } from 'react';
import { api } from '../../api.js';
import { Avatar, Icon } from '../ui.jsx';

const voiceList = (numbers) => numbers.map((n) => `voice ${n}`).join(', ');

/* ── speakers of an imported recording ──────────────────────────────── */
// Imported recordings label voices "Speaker 1", "Speaker 2"…; naming them here
// applies to this recording only. Regenerating the summary puts the names
// into the notes too (`saved`: names were stored since the last summary).
export default function SpeakerNamesPanel({ meeting, attendees, saved, onSaved, canRegenerate, onRegenerate, onReload }) {
  // Only what was typed, by voice: the rest follows the names on the server.
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null); // { message, saved, unsaved } (voice numbers)

  // Names are stored one request at a time. Stops at the first failure.
  async function saveInOrder(changed) {
    const done = [];
    for (const { id, number, name } of changed) {
      try {
        await api.setSpeakerName(meeting.guild_id, id, name);
      } catch (e) {
        const unsaved = changed.slice(done.length).map((c) => c.number);
        setErr({ message: e?.message || 'Could not save the names.', saved: done.map((c) => c.number), unsaved });
        break;
      }
      done.push({ id, number });
    }
    return done;
  }

  async function save(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setErr(null);
    const changed = attendees
      .map((a, i) => ({ id: a.user_id, number: i + 1, name: drafts[a.user_id]?.trim(), current: a.display_name }))
      .filter((c) => c.name !== undefined && c.name !== c.current);
    const done = await saveInOrder(changed);
    if (done.length) {
      onSaved();
      await onReload?.();
      const stored = new Set(done.map((c) => c.id));
      setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([id]) => !stored.has(id))));
    }
    setBusy(false);
  }

  return (
    <section className="mt-8 card p-5" aria-label="Speakers">
      <h2 className="flex items-center gap-2 text-sm font-bold text-ink mb-1"><Icon.Users width={16} height={16} />Speakers</h2>
      <p className="text-xs text-muted mb-4">Detected automatically. Name them to make the transcript readable; clear a name to go back to the label.</p>
      <form onSubmit={save} className="space-y-2.5">
        {attendees.map((a, i) => (
          <label key={a.user_id} className="flex items-center gap-3">
            <Avatar name={a.display_name} size={24} />
            <span className="text-xs text-muted w-20 shrink-0">Voice {i + 1}</span>
            <input className="input flex-1 !py-1.5" value={drafts[a.user_id] ?? a.display_name} disabled={busy}
              onChange={(e) => setDrafts((d) => ({ ...d, [a.user_id]: e.target.value }))} aria-label={`Name for voice ${i + 1}`} />
          </label>
        ))}
        <div className="flex items-center gap-2 pt-1">
          <button type="submit" className="btn btn-primary !py-1.5" disabled={busy}>{busy ? 'Saving…' : 'Save names'}</button>
          {saved && canRegenerate && (
            <button type="button" className="btn btn-ghost !py-1.5" onClick={onRegenerate}>
              <Icon.Refresh width={14} height={14} />Regenerate notes with these names
            </button>
          )}
        </div>
        {err && (
          <div className="text-xs text-error" role="alert">
            <p>{err.message}</p>
            <p>{err.saved.length > 0 && `Saved: ${voiceList(err.saved)}. `}Not saved: {voiceList(err.unsaved)}.</p>
          </div>
        )}
      </form>
    </section>
  );
}
