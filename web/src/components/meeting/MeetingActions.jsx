import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api.js';
import { useIsAdmin } from '../../AuthContext.jsx';
import { Icon } from '../ui.jsx';
import { fmtDateShort, fmtTime, meetingTitle } from '../../lib/format.js';
import { useDismissable } from '../../hooks/useDismissable.js';
import { useSingleFlight } from '../../hooks/useSingleFlight.js';

const MERGED_SUMMARY_FAILED = 'The meetings were merged, but the new summary failed — use Regenerate summary.';
const MERGE_UNKNOWN = 'The server did not answer in time, so the meetings may or may not have been merged. Check the transcript here, and again in a few minutes, before you retry.';

// No answer from Parley itself: the connection broke, or a proxy in front of it
// gave up waiting (the summary of a merge can take minutes).
const isUnanswered = (e) => !e?.status || e.status === 502 || e.status === 504;

const CANDIDATE_PAGE = 100; // the most the server sends at once
const NOT_LOADED = { rows: null, error: null, cursor: null, busy: false };

// Merge candidates: other meetings from this meeting's own server (never the
// server-switcher's selection), loaded only when the merge picker opens and
// again whenever `version` changes (after a failed merge). Newest first, a page
// at a time; `cursor` is the meeting id the next page starts before.
function useMergeCandidates(meeting, active, version) {
  const [state, setState] = useState(NOT_LOADED);
  const seq = useRef(0);
  const load = useCallback(async (before) => {
    const mine = ++seq.current;
    setState((s) => ({ ...(before ? s : NOT_LOADED), error: null, busy: true }));
    try {
      const reply = await api.meetings(meeting.guild_id, { limit: CANDIDATE_PAGE, before });
      if (mine !== seq.current) return;
      const page = Array.isArray(reply) ? reply : [];
      const list = page.filter((m) => m.id !== meeting.id && ((m.utterance_count ?? 1) > 0 || m.failed));
      const cursor = page.length === CANDIDATE_PAGE ? page[page.length - 1].id : null;
      setState((s) => ({ rows: [...(s.rows ?? []), ...list], error: null, cursor, busy: false }));
    } catch (e) {
      if (mine !== seq.current) return;
      setState((s) => ({ ...s, rows: s.rows ?? [], error: e?.message || 'Could not load meetings.', busy: false }));
    }
  }, [meeting.id, meeting.guild_id]);
  useEffect(() => {
    if (!active) return undefined;
    load();
    return () => { seq.current += 1; };
  }, [load, active, version]);
  return { ...state, loadMore: () => load(state.cursor) };
}

function MenuItem({ onClick, disabled, danger = false, title, icon: IconC, children }) {
  const tone = danger ? 'text-error hover:bg-error-soft' : 'text-ink hover:bg-surface-2';
  return (
    <button role="menuitem" onClick={onClick} disabled={disabled} title={title}
      className={`w-full flex items-center gap-2.5 text-left px-3 py-2 text-sm ${tone} disabled:opacity-40`}>
      <IconC width={15} height={15} /> {children}
    </button>
  );
}

function MergePicker({ candidates, sources, busy, err, onToggle, onCancel, onMerge }) {
  const others = candidates.rows ?? [];
  return (
    <div className="absolute right-0 mt-1.5 w-80 card shadow-lg p-3 z-20">
      <p className="text-sm font-semibold text-ink mb-2">Merge into this note</p>
      <div className="max-h-64 overflow-y-auto -mx-1 px-1 space-y-0.5">
        {candidates.rows === null && <p className="text-xs text-muted px-2 py-1.5">Loading meetings…</p>}
        {candidates.rows?.length === 0 && !candidates.error && !candidates.cursor && <p className="text-xs text-muted px-2 py-1.5">No other meetings to merge.</p>}
        {others.map((m) => (
          <label key={m.id} className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-surface-2 cursor-pointer text-sm">
            <input type="checkbox" className="pcheck h-4 w-4" checked={sources.has(m.id)} onChange={() => onToggle(m.id)} disabled={busy} />
            <span className="text-ink truncate">{meetingTitle(m)}</span>
            <span className="text-muted text-xs ml-auto shrink-0">{m.title ? fmtDateShort(m.started_at) : fmtTime(m.started_at)}</span>
          </label>
        ))}
        {candidates.error && <p className="text-xs text-error px-2 py-1.5">{candidates.error}</p>}
        {candidates.cursor && (
          <button onClick={candidates.loadMore} disabled={busy || candidates.busy} className="btn btn-ghost !py-1.5 w-full">
            {candidates.busy ? 'Loading…' : 'Load older meetings'}
          </button>
        )}
      </div>
      {err && <p className="text-xs text-error mt-2" role="alert">{err}</p>}
      <div className="flex items-center justify-end gap-2 mt-3">
        <button onClick={onCancel} disabled={busy} className="btn btn-ghost !py-1.5">Cancel</button>
        <button onClick={onMerge} disabled={sources.size === 0 || busy} className="btn btn-primary !py-1.5">
          {busy ? 'Merging…' : `Merge ${sources.size || ''}`.trim()}
        </button>
      </div>
    </div>
  );
}

/* ── meeting actions (export / regenerate / merge / delete) ────────────── */
export default function MeetingActions({ meeting, regenerate, regenerating, onRegenerate, hasAudio, onReload }) {
  const isAdmin = useIsAdmin();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState(false); // false | 'pick' | 'busy'
  const [sources, setSources] = useState(() => new Set());
  const [err, setErr] = useState(null);
  const [candidatesVersion, setCandidatesVersion] = useState(0);
  const candidates = useMergeCandidates(meeting, !!mode, candidatesVersion);
  // Deletes run one at a time: a second click can't fire a second request.
  const [deleting, runDelete] = useSingleFlight();
  // Close the menu/merge popover on outside click or Escape (a11y).
  const ref = useDismissable(open || !!mode, () => { setOpen(false); if (mode !== 'busy') setMode(false); });

  function deleteMeeting() {
    setOpen(false);
    return runDelete(async () => {
      if (!window.confirm('Delete this meeting, its transcript, summary and action items? This cannot be undone.')) return;
      try { await api.deleteMeeting(meeting.id); navigate('/meetings'); }
      catch (e) { setErr(e?.message || 'Delete failed'); }
    });
  }
  function deleteRecording() {
    setOpen(false);
    return runDelete(async () => {
      if (!window.confirm('Delete this recording? The transcript and notes will stay.')) return;
      try { await api.deleteMeetingAudio(meeting.id); onReload?.(); }
      catch (e) { setErr(e?.message || 'Could not delete the recording.'); }
    });
  }
  function toggle(id) { setSources((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; }); }
  async function merge() {
    if (sources.size === 0 || mode === 'busy') return;
    setMode('busy'); setErr(null);
    try {
      await api.mergeMeetings(meeting.id, [...sources]);
      setMode(false); setSources(new Set()); onReload?.();
    } catch (e) {
      // Whatever failed, the note and the candidate list may be stale now (the
      // merge itself may have gone through): start over from fresh data.
      setSources(new Set());
      onReload?.();
      if (e?.merged || isUnanswered(e)) {
        setMode(false);
        setErr(e?.merged ? MERGED_SUMMARY_FAILED : MERGE_UNKNOWN);
      } else {
        setMode('pick');
        setCandidatesVersion((v) => v + 1);
        setErr(e?.message || 'Merge failed');
      }
    }
  }

  return (
    <div className="relative shrink-0" ref={ref}>
      <button onClick={() => { setOpen((v) => !v); setMode(false); setErr(null); }} aria-label="Meeting actions"
        aria-haspopup="menu" aria-expanded={open || !!mode}
        className="h-9 w-9 grid place-items-center rounded-sm border border-border text-muted hover:text-ink hover:bg-surface-2 transition-colors">
        <Icon.Dots width={18} height={18} />
      </button>
      {open && !mode && (
        <div role="menu" className="absolute right-0 mt-1.5 w-52 card shadow-lg py-1 z-20">
          <a href={api.exportMeetingUrl(meeting.id, 'md')} role="menuitem" onClick={() => setOpen(false)}
            className="w-full flex items-center gap-2.5 text-left px-3 py-2 text-sm text-ink hover:bg-surface-2 no-underline">
            <Icon.Download width={15} height={15} /> Export (markdown)
          </a>
          {hasAudio && (
            <a href={api.meetingAudioUrl(meeting.id)} role="menuitem" onClick={() => setOpen(false)}
              className="w-full flex items-center gap-2.5 text-left px-3 py-2 text-sm text-ink hover:bg-surface-2 no-underline">
              <Icon.Download width={15} height={15} /> Download recording
            </a>
          )}
          {/* The server deletes the recording of a finished meeting only. */}
          {hasAudio && isAdmin && meeting.status === 'done' && (
            <MenuItem onClick={deleteRecording} disabled={deleting} danger icon={Icon.Trash}>Delete recording</MenuItem>
          )}
          {isAdmin && (
            <>
              <MenuItem onClick={() => { setOpen(false); onRegenerate?.(); }} icon={Icon.Refresh}
                disabled={!regenerate?.eligible || regenerating}
                title={!regenerate?.eligible && regenerate?.reason ? regenerate.reason : 'Re-run the summary with the current summarizer settings'}>
                Regenerate summary
              </MenuItem>
              <MenuItem onClick={() => { setErr(null); setMode('pick'); setOpen(false); }} icon={Icon.Merge}>
                Merge another meeting
              </MenuItem>
              <MenuItem onClick={deleteMeeting} disabled={deleting} danger icon={Icon.Trash}>Delete meeting</MenuItem>
            </>
          )}
        </div>
      )}
      {mode && (
        <MergePicker candidates={candidates} sources={sources} busy={mode === 'busy'} err={err}
          onToggle={toggle} onMerge={merge}
          onCancel={() => { setMode(false); setSources(new Set()); setErr(null); }} />
      )}
      {err && !mode && <p className="text-xs text-error mt-1 absolute right-0 w-72 text-right z-10" role="alert">{err}</p>}
    </div>
  );
}
