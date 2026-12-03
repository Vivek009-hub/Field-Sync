import React, { useEffect, useState } from 'react';
import { AttachmentSection } from '../attachments/AttachmentSection.jsx';

function readNoteDraft(userId, jobId) {
  if (!userId || !jobId || typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(`fieldsync_note_draft_${userId}_${jobId}`) || '';
  } catch {
    return '';
  }
}

function writeNoteDraft(userId, jobId, text) {
  if (!userId || !jobId || typeof window === 'undefined') return;
  try {
    const key = `fieldsync_note_draft_${userId}_${jobId}`;
    if (text) {
      window.sessionStorage.setItem(key, text);
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage restriction in private windows
  }
}

const QUEUE_BADGE = {
  PENDING: 'bg-amber-200 text-amber-950',
  IN_FLIGHT: 'bg-sky-200 text-sky-950',
  RETRY_WAIT: 'bg-orange-200 text-orange-950',
  ACKNOWLEDGED: 'bg-emerald-200 text-emerald-950',
  CONFLICT: 'bg-red-200 text-red-950',
  FAILED: 'bg-rose-200 text-rose-950',
  BLOCKED: 'bg-slate-300 text-slate-900',
};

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

export function JobDetail({
  job,
  operations,
  localAttachments = [],
  user,
  localEditService,
  queueRepo,
  onCaptureAttachment,
  onRetryAttachment,
  onDiscardAttachment,
  onBackToList = null,
}) {
  const [noteBody, setNoteBody] = useState('');
  const [saveFeedback, setSaveFeedback] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setNoteBody(readNoteDraft(user?.id, job?.id));
    setSaveFeedback(null);
    setSaveError(null);
  }, [user?.id, job?.id]);

  if (!job) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">
        Select a job from the list to inspect equipment details, checklist items, and notes offline.
      </div>
    );
  }

  const nextStatuses = getAllowedNextStatuses(job.status, user.role);
  const canEditPriority = user.role === 'ADMIN' || user.role === 'SUPERVISOR';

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
      `Status updated locally to ${nextStatus} and queued as PENDING.`
    );
  }

  async function handlePriorityChange(nextPriority) {
    if (nextPriority === job.priority) return;
    await runAtomicEdit(
      () => localEditService.updateJobPriority(user, job.id, nextPriority),
      `Priority updated locally to ${nextPriority} and queued as PENDING.`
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
      writeNoteDraft(user?.id, job.id, '');
    }, 'Inspection note saved locally and queued as PENDING.');
  }

  async function handleManualRetry(operationId) {
    if (!queueRepo) return;
    await runAtomicEdit(
      () => queueRepo.retryOperation(operationId),
      `Operation ${operationId.slice(0, 8)} re-queued as PENDING.`
    );
  }

  async function handleDiscardOp(operationId) {
    if (!queueRepo) return;
    await runAtomicEdit(
      () => queueRepo.discardOperation(operationId),
      `Operation ${operationId.slice(0, 8)} discarded from local queue.`
    );
  }

  return (
    <section
      aria-labelledby="detail-job-title-heading"
      className="space-y-6 rounded-xl border border-slate-200 bg-white p-5"
    >
      {onBackToList && (
        <div className="lg:hidden">
          <button
            type="button"
            onClick={onBackToList}
            className="min-h-10 rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            &larr; Back to Jobs List
          </button>
        </div>
      )}
      <div className="border-b border-slate-200 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2
              id="detail-job-title-heading"
              data-testid="detail-job-title"
              className="text-xl font-bold text-slate-900"
            >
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
                job.syncStatus === 'CONFLICT_DETECTED'
                  ? 'bg-red-100 text-red-900'
                  : job.syncStatus === 'SYNC_FAILED'
                    ? 'bg-rose-100 text-rose-900'
                    : job.syncStatus === 'PENDING_SYNC' || job.syncStatus === 'SYNCING'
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

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-slate-900">Status &amp; Metadata Controls</h3>
        <div className="flex flex-wrap items-center gap-2">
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

          {canEditPriority && (
            <div className="ml-auto flex items-center gap-2">
              <label htmlFor="job-priority-select" className="text-xs font-medium text-slate-700">
                Priority:
              </label>
              <select
                id="job-priority-select"
                value={job.priority}
                disabled={saving}
                onChange={(e) => handlePriorityChange(e.target.value)}
                className="min-h-10 rounded-md border border-slate-400 px-2 py-1 text-xs text-slate-900"
              >
                <option value="LOW">LOW</option>
                <option value="MEDIUM">MEDIUM</option>
                <option value="HIGH">HIGH</option>
                <option value="CRITICAL">CRITICAL</option>
              </select>
            </div>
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
            onChange={(e) => {
              const val = e.target.value;
              setNoteBody(val);
              writeNoteDraft(user?.id, job.id, val);
            }}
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

      <AttachmentSection
        jobId={job.id}
        localAttachments={localAttachments}
        serverAttachments={job.attachments || []}
        onCaptureFile={onCaptureAttachment}
        onRetryAttachment={onRetryAttachment}
        onDiscardAttachment={onDiscardAttachment}
      />

      <div className="border-t border-slate-200 pt-4">
        <h3 className="text-sm font-semibold text-slate-900">
          Operation Queue Inspector ({operations.length})
        </h3>
        {operations.length ? (
          <ul data-testid="operation-queue-list" className="mt-2 space-y-2 text-xs">
            {operations.map((op) => {
              const blockerOp = op.blockedByOperationId
                ? operations.find((candidate) => candidate.operationId === op.blockedByOperationId)
                : null;
              const blockerActive =
                blockerOp &&
                blockerOp.syncStatus !== 'ACKNOWLEDGED';
              const canRetry =
                op.syncStatus === 'FAILED' ||
                op.syncStatus === 'RETRY_WAIT' ||
                (op.syncStatus === 'BLOCKED' && !blockerActive);
              const canDiscard =
                op.syncStatus === 'CONFLICT' ||
                op.syncStatus === 'FAILED' ||
                op.syncStatus === 'BLOCKED';
              return (
                <li
                  key={op.operationId}
                  data-testid={`queue-op-${op.operationId}`}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-slate-700"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900">
                      #{op.localSeq} {op.operationType} [{op.operationId.slice(0, 8)}]
                    </span>
                    <div className="flex items-center gap-2">
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                          QUEUE_BADGE[op.syncStatus] || 'bg-slate-200 text-slate-900'
                        }`}
                      >
                        {op.syncStatus}
                      </span>
                      {canRetry && (
                        <button
                          type="button"
                          onClick={() => handleManualRetry(op.operationId)}
                          className="rounded bg-sky-700 px-2 py-0.5 text-[11px] font-sans font-semibold text-white hover:bg-sky-600"
                        >
                          {op.syncStatus === 'BLOCKED' ? 'Review & Retry' : 'Retry'}
                        </button>
                      )}
                      {canDiscard && (
                        <button
                          type="button"
                          onClick={() => handleDiscardOp(op.operationId)}
                          className="rounded bg-rose-700 px-2 py-0.5 text-[11px] font-sans font-semibold text-white hover:bg-rose-600"
                        >
                          Discard
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600">
                    <span>
                      Base:{' '}
                      {op.baseVersion !== null && op.baseVersion !== undefined
                        ? `v${op.baseVersion}`
                        : 'Pending predecessor ack'}
                    </span>
                    <span>Attempts: {op.attemptCount ?? 0}</span>
                    {op.payloadLocked && <span>Payload Locked</span>}
                    {op.predecessorOperationId && (
                      <span>After: {op.predecessorOperationId.slice(0, 8)}</span>
                    )}
                    {op.nextAttemptAt && (
                      <span>Next retry: {new Date(op.nextAttemptAt).toLocaleTimeString()}</span>
                    )}
                  </div>
                  {op.lastError && (
                    <p className="mt-1 font-sans text-[11px] text-rose-700">{op.lastError}</p>
                  )}
                </li>
              );
            })}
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
