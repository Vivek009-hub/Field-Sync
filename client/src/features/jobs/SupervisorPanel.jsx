import React, { useEffect, useMemo, useState } from 'react';

export function SupervisorPanel({
  user,
  jobs = [],
  selectedJob = null,
  workers = [],
  serverReachable,
  onCreateJob,
  onAssignWorkers,
}) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [title, setTitle] = useState('');
  const [equipmentId, setEquipmentId] = useState('');
  const [location, setLocation] = useState('');
  const [priority, setPriority] = useState('MEDIUM');
  const [description, setDescription] = useState('');
  const [initialAssigneeId, setInitialAssigneeId] = useState('');
  const [selectedAssigneeIds, setSelectedAssigneeIds] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const isSupervisor = user?.role === 'SUPERVISOR' || user?.role === 'ADMIN';

  useEffect(() => {
    if (selectedJob) {
      setSelectedAssigneeIds((selectedJob.assignees || []).map((a) => a.userId));
    } else {
      setSelectedAssigneeIds([]);
    }
  }, [selectedJob?.id, selectedJob?.serverVersion]);

  const statusCounts = useMemo(() => {
    return {
      total: jobs.length,
      created: jobs.filter((j) => j.status === 'CREATED').length,
      assigned: jobs.filter((j) => j.status === 'ASSIGNED').length,
      inProgress: jobs.filter((j) => j.status === 'IN_PROGRESS').length,
      completed: jobs.filter((j) => j.status === 'COMPLETED').length,
    };
  }, [jobs]);

  if (!isSupervisor) return null;

  async function handleCreateSubmit(e) {
    e.preventDefault();
    if (!onCreateJob) return;
    setError(null);
    setFeedback(null);
    setSubmitting(true);
    try {
      const created = await onCreateJob({
        title: title.trim(),
        equipmentId: equipmentId.trim(),
        location: location.trim(),
        priority,
        description: description.trim(),
        initialAssigneeIds: initialAssigneeId ? [initialAssigneeId] : [],
      });
      setTitle('');
      setEquipmentId('');
      setLocation('');
      setDescription('');
      setPriority('MEDIUM');
      setInitialAssigneeId('');
      setShowCreateForm(false);
      setFeedback(`Job "${created?.title || 'New Job'}" created on server and synced locally.`);
    } catch (err) {
      setError(err?.message || 'Failed to create job.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAssignSubmit(e) {
    e.preventDefault();
    if (!selectedJob || !onAssignWorkers) return;
    setError(null);
    setFeedback(null);
    setSubmitting(true);
    try {
      await onAssignWorkers(selectedJob.id, selectedJob.serverVersion, selectedAssigneeIds);
      setFeedback(`Updated server worker assignments for "${selectedJob.title}".`);
    } catch (err) {
      setError(err?.message || 'Failed to update assignments.');
    } finally {
      setSubmitting(false);
    }
  }

  function toggleAssignee(workerId) {
    setSelectedAssigneeIds((prev) =>
      prev.includes(workerId) ? prev.filter((id) => id !== workerId) : [...prev, workerId]
    );
  }

  return (
    <section
      data-testid="supervisor-workspace-panel"
      aria-labelledby="supervisor-panel-heading"
      className="mb-6 rounded-xl border border-slate-300 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h2 id="supervisor-panel-heading" className="text-base font-bold text-slate-900">
            Supervisor Dispatch &amp; Server Progress
          </h2>
          <p className="mt-0.5 text-xs text-slate-600">
            Counts below reflect synced server job snapshots only — unsent offline edits on worker devices are not visible here until synced.
          </p>
        </div>
        <button
          type="button"
          data-testid="toggle-create-job-btn"
          disabled={!serverReachable}
          onClick={() => setShowCreateForm((prev) => !prev)}
          className="min-h-10 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {showCreateForm ? 'Cancel New Job' : '+ Create Job'}
        </button>
      </div>

      {!serverReachable && (
        <p className="mt-3 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          Job creation and server worker assignment require an active online connection.
        </p>
      )}

      <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
        <div className="rounded border border-slate-200 bg-slate-50 p-2.5">
          <dt className="text-[11px] text-slate-600">Visible Jobs</dt>
          <dd className="text-base font-bold text-slate-900">{statusCounts.total}</dd>
        </div>
        <div className="rounded border border-slate-200 bg-slate-50 p-2.5">
          <dt className="text-[11px] text-slate-600">CREATED</dt>
          <dd className="text-base font-bold text-slate-900">{statusCounts.created}</dd>
        </div>
        <div className="rounded border border-indigo-200 bg-indigo-50 p-2.5">
          <dt className="text-[11px] text-indigo-800">ASSIGNED</dt>
          <dd className="text-base font-bold text-indigo-950">{statusCounts.assigned}</dd>
        </div>
        <div className="rounded border border-sky-200 bg-sky-50 p-2.5">
          <dt className="text-[11px] text-sky-800">IN_PROGRESS</dt>
          <dd className="text-base font-bold text-sky-950">{statusCounts.inProgress}</dd>
        </div>
        <div className="rounded border border-emerald-200 bg-emerald-50 p-2.5">
          <dt className="text-[11px] text-emerald-800">COMPLETED</dt>
          <dd className="text-base font-bold text-emerald-950">{statusCounts.completed}</dd>
        </div>
      </dl>

      {error && (
        <div role="alert" className="mt-3 rounded-lg border border-red-300 bg-red-50 p-2.5 text-xs text-red-900">
          {error}
        </div>
      )}

      {feedback && !error && (
        <div role="status" className="mt-3 rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-900">
          {feedback}
        </div>
      )}

      {showCreateForm && (
        <form
          data-testid="create-job-form"
          onSubmit={handleCreateSubmit}
          className="mt-4 grid gap-3 rounded-lg border border-slate-200 bg-slate-50 p-4 sm:grid-cols-2"
        >
          <div>
            <label htmlFor="new-job-title" className="block text-xs font-medium text-slate-800">
              Job Title
            </label>
            <input
              id="new-job-title"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1 min-h-10 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            />
          </div>
          <div>
            <label htmlFor="new-job-equipment" className="block text-xs font-medium text-slate-800">
              Equipment ID
            </label>
            <input
              id="new-job-equipment"
              required
              value={equipmentId}
              onChange={(e) => setEquipmentId(e.target.value)}
              className="mt-1 min-h-10 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            />
          </div>
          <div>
            <label htmlFor="new-job-location" className="block text-xs font-medium text-slate-800">
              Location
            </label>
            <input
              id="new-job-location"
              required
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              className="mt-1 min-h-10 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            />
          </div>
          <div>
            <label htmlFor="new-job-priority" className="block text-xs font-medium text-slate-800">
              Priority
            </label>
            <select
              id="new-job-priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              className="mt-1 min-h-10 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="LOW">LOW</option>
              <option value="MEDIUM">MEDIUM</option>
              <option value="HIGH">HIGH</option>
              <option value="CRITICAL">CRITICAL</option>
            </select>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="new-job-desc" className="block text-xs font-medium text-slate-800">
              Description
            </label>
            <textarea
              id="new-job-desc"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="new-job-worker" className="block text-xs font-medium text-slate-800">
              Initial Field Worker Assignment (Optional)
            </label>
            <select
              id="new-job-worker"
              value={initialAssigneeId}
              onChange={(e) => setInitialAssigneeId(e.target.value)}
              className="mt-1 min-h-10 w-full rounded border border-slate-400 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Leave Unassigned (CREATED)</option>
              {workers.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.email})
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={submitting || !serverReachable}
              className="min-h-10 rounded-lg bg-sky-700 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-600 disabled:opacity-50"
            >
              {submitting ? 'Creating...' : 'Create Job on Server'}
            </button>
          </div>
        </form>
      )}

      {selectedJob && workers.length > 0 && (
        <form
          data-testid="assign-workers-form"
          onSubmit={handleAssignSubmit}
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-semibold text-slate-800">
              Assign Workers ({selectedJob.title}):
            </span>
            {workers.map((w) => (
              <label key={w.id} className="inline-flex cursor-pointer items-center gap-1.5 text-slate-800">
                <input
                  type="checkbox"
                  checked={selectedAssigneeIds.includes(w.id)}
                  onChange={() => toggleAssignee(w.id)}
                  disabled={!serverReachable || submitting}
                  className="h-4 w-4 rounded border-slate-400"
                />
                <span>{w.name}</span>
              </label>
            ))}
          </div>
          <button
            type="submit"
            disabled={!serverReachable || submitting}
            className="min-h-9 rounded bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            Save Assignments
          </button>
        </form>
      )}
    </section>
  );
}
