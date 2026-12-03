import React from 'react';

const STATUS_BADGE = {
  CREATED: 'bg-slate-100 text-slate-700',
  ASSIGNED: 'bg-indigo-100 text-indigo-800',
  IN_PROGRESS: 'bg-sky-100 text-sky-800',
  COMPLETED: 'bg-emerald-100 text-emerald-800',
};

const PRIORITY_BADGE = {
  LOW: 'text-slate-600',
  MEDIUM: 'text-amber-700',
  HIGH: 'text-orange-700',
  CRITICAL: 'text-red-700 font-semibold',
};

export function JobList({ jobs, selectedJobId, onSelectJob }) {
  if (!jobs.length) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-600">
        No assigned jobs cached locally yet. Refresh Snapshot while online to fetch authorized jobs.
      </div>
    );
  }

  return (
    <ul className="space-y-3" aria-label="Inspection Jobs">
      {jobs.map((job) => {
        const isSelected = job.id === selectedJobId;
        return (
          <li key={job.id}>
            <button
              type="button"
              data-testid={`job-card-${job.id}`}
              aria-current={isSelected ? 'true' : undefined}
              onClick={() => onSelectJob(job.id)}
              className={`min-h-12 w-full rounded-xl border p-4 text-left transition ${
                isSelected
                  ? 'border-sky-600 bg-sky-50/70 ring-1 ring-sky-600'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h2 className="text-base font-semibold text-slate-900">{job.title}</h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      STATUS_BADGE[job.status] || 'bg-slate-100 text-slate-800'
                    }`}
                  >
                    {job.status}
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      job.syncStatus === 'CONFLICT_DETECTED'
                        ? 'bg-red-100 text-red-900'
                        : job.syncStatus === 'SYNC_FAILED'
                          ? 'bg-rose-100 text-rose-900'
                          : job.syncStatus === 'PENDING_SYNC' || job.syncStatus === 'SYNCING'
                            ? 'bg-amber-100 text-amber-900'
                            : 'bg-emerald-50 text-emerald-700'
                    }`}
                  >
                    {job.pendingOpCount > 0
                      ? `${job.syncStatus} (${job.pendingOpCount})`
                      : 'SYNCED'}
                  </span>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                <span>Equipment: {job.equipmentId}</span>
                <span>Location: {job.location}</span>
                <span className={PRIORITY_BADGE[job.priority] || ''}>
                  Priority: {job.priority}
                </span>
                <span>Server v{job.serverVersion}</span>
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
