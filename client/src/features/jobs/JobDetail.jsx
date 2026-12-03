import React, { useState } from 'react';

function getAllowedNextStatuses(currentStatus, role) {
  const options = [];
  if (currentStatus === 'ASSIGNED') {
    options.push({ status: 'IN_PROGRESS', label: 'Start Inspection (IN_PROGRESS)' });
  } else if (currentStatus === 'IN_PROGRESS') {
    options.push({ status: 'COMPLETED', label: 'Complete Inspection (COMPLETED)' });
  } else if (currentStatus === 'COMPLETED' && (role === 'ADMIN' || role === 'SUPERVISOR')) {
    options.push({ status: 'IN_PROGRESS', label: 'Reopen Job (IN_PROGRESS)' });
  }
  return options;
}

export function JobDetail({ job, pendingOperations, user, localEditService }) {
  const [noteBody, setNoteBody] = useState('');
  const [saveFeedback, setSaveFeedback] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [saving, setSaving] = useState(false);

  if (!job) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">
        Select a job from the list to inspect equipment details, checklist items, and notes offline.
      </div>
    );
  }

  const nextStatuses = getAllowedNextStatuses(job.status, user.role);

  async function runAtomicEdit(actionFn, successMessage) {
    setSaveError(null);
    setSaveFeedback(null);
    setSaving(true);
    try {
      await actionFn();
      setSaveFeedback(successMessage);
    } catch (err) {
      setSaveError(err?.message || 'Failed to save edit locally. Change was NOT persisted.');
    } finally {
      setSaving(false);
    }
  }

  async function handleStatusChange(nextStatus) {
    await runAtomicEdit(
      () => localEditService.updateJobStatus(user, job.id, nextStatus),
      `Status updated locally to ${nextStatus} and queued as PENDING_SYNC.`
    );
  }

  async function handleToggleChecklist(item) {
    const nextCompleted = !item.isCompleted;
    await runAtomicEdit(
      () => localEditService.toggleChecklistItem(user, job.id, item.id, nextCompleted),
      `Checklist item "${item.description}" saved locally.`
    );
  }

  async function handleAddNote(e) {
    e.preventDefault();
    const trimmed = noteBody.trim();
    if (!trimmed) return;
    await runAtomicEdit(async () => {
      await localEditService.addNote(user, job.id, trimmed);
      setNoteBody('');
    }, 'Inspection note saved locally and queued as PENDING_SYNC.');
  }

  return (
    <section className="space-y-6 rounded-xl border border-slate-200 bg-white p-5">
      <div className="border-b border-slate-200 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 data-testid="detail-job-title" className="text-xl font-bold text-slate-900">
              {job.title}
            </h2>
            <p className="mt-1 text-sm text-slate-600">{job.description || 'No description'}</p>
          </div>
          <div className="flex flex-col items-end gap-1 text-xs">
            <span
              data-testid="detail-business-status"
              className="rounded-full bg-slate-900 px-3 py-1 font-semibold text-white"
            >
              Business Status: {job.status}
            </span>
            <span
              data-testid="detail-sync-status"
              className={`rounded-full px-3 py-1 font-semibold ${
                job.syncStatus === 'PENDING_SYNC'
                  ? 'bg-amber-100 text-amber-900'
                  : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              Sync State: {job.syncStatus} ({job.pendingOpCount} pending)
            </span>
          </div>
        </div>

        <dl className="mt-4 grid grid-cols-2 gap-3 text-xs text-slate-700 sm:grid-cols-4">
          <div>
            <dt className="font-medium text-slate-500">Equipment ID</dt>
            <dd className="font-semibold">{job.equipmentId}</dd>
          </div>
          <div>
            <dt className="font-medium text-slate-500">Location</dt>
            <dd className="font-semibold">{job.location}</dd>
          </div>
          <div>
            <dt className="font-medium text-slate-500">Priority</dt>
            <dd className="font-semibold">{job.priority}</dd>
          </div>
          <div>
            <dt className="font-medium text-slate-500">Canonical Server Version</dt>
            <dd data-testid="detail-server-version" className="font-semibold">
              v{job.serverVersion}
            </dd>
          </div>
        </dl>
      </div>

      {saveError && (
        <div
          role="alert"
          data-testid="persistence-error-banner"
          className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm font-medium text-red-900"
        >
          {saveError}
        </div>
      )}

      {saveFeedback && !saveError && (
        <div
          role="status"
          aria-live="polite"
          data-testid="persistence-success-banner"
          className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900"
        >
          {saveFeedback}
        </div>
      )}

      <div>
        <h3 className="text-sm font-semibold text-slate-900">Status Controls</h3>
        <div className="mt-2 flex flex-wrap gap-2">
          {nextStatuses.length > 0 ? (
            nextStatuses.map((opt) => (
              <button
                key={opt.status}
                type="button"
                disabled={saving}
                onClick={() => handleStatusChange(opt.status)}
                className="min-h-12 rounded-lg bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-600 disabled:opacity-50"
              >
                {opt.label}
              </button>
            ))
          ) : (
            <p className="text-xs text-slate-500">
              No further status transitions permitted for your role in state {job.status}.
            </p>
          )}
        </div>
      </div>

      <div>
        <h3 className="text-sm font-semibold text-slate-900">Inspection Checklist</h3>
        {job.checklistItems?.length ? (
          <ul className="mt-2 space-y-2">
            {job.checklistItems.map((item) => (
              <li
                key={item.id}
                className="flex items-center gap-3 rounded-lg border border-slate-200 px-3 py-2"
              >
                <input
                  id={`chk-${item.id}`}
                  type="checkbox"
                  checked={Boolean(item.isCompleted)}
                  disabled={saving}
                  onChange={() => handleToggleChecklist(item)}
                  className="h-5 w-5 accent-sky-700"
                />
                <label
                  htmlFor={`chk-${item.id}`}
                  className="flex flex-1 cursor-pointer items-center justify-between text-sm text-slate-800"
                >
                  <span className={item.isCompleted ? 'line-through text-slate-500' : ''}>
                    {item.description}
                  </span>
                  <span className="ml-2 text-xs text-slate-500">
                    v{item.serverVersion ?? item.version}
                    {item.hasPendingChange ? ' (local edit)' : ''}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-xs text-slate-500">No checklist items on this job.</p>
        )}
      </div>

      <div>
        <h3 className="text-sm font-semibold text-slate-900">Inspection Notes (Append-Only)</h3>
        {job.notes?.length ? (
          <ul className="mt-2 space-y-2">
            {job.notes.map((note) => (
              <li
                key={note.id}
                className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-800"
              >
                <p>{note.body}</p>
                <p className="mt-1 text-xs text-slate-500">
                  {new Date(note.createdAt).toLocaleString()}
                  {note.isPending ? ' • Pending local operation' : ' • Confirmed on server'}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-xs text-slate-500">No inspection notes yet.</p>
        )}

        <form onSubmit={handleAddNote} className="mt-3 space-y-2">
          <label htmlFor="note-body" className="block text-xs font-medium text-slate-700">
            Add inspection note
          </label>
          <textarea
            id="note-body"
            name="noteBody"
            rows={3}
            required
            value={noteBody}
            onChange={(e) => setNoteBody(e.target.value)}
            placeholder="Record equipment observations or measurements..."
            className="block w-full rounded-lg border border-slate-400 p-3 text-sm text-slate-900"
          />
          <button
            type="submit"
            disabled={saving || !noteBody.trim()}
            className="min-h-12 rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Save Note Locally
          </button>
        </form>
      </div>

      <div className="border-t border-slate-200 pt-4">
        <h3 className="text-sm font-semibold text-slate-900">
          Local Draft Operation Queue ({pendingOperations.length})
        </h3>
        {pendingOperations.length ? (
          <ul data-testid="operation-queue-list" className="mt-2 space-y-1.5 text-xs">
            {pendingOperations.map((op) => (
              <li
                key={op.operationId}
                className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-100 px-3 py-2 font-mono text-slate-700"
              >
                <span>
                  #{op.localSeq} {op.operationType} (base v{op.baseVersion})
                </span>
                <span className="rounded bg-amber-200 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                  {op.syncStatus}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-xs text-slate-500">
            All local changes for this job match the canonical server snapshot.
          </p>
        )}
      </div>
    </section>
  );
}
