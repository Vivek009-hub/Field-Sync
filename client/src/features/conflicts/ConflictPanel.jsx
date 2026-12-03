import React, { useRef, useState } from 'react';

function formatSnapshot(obj) {
  if (!obj) return 'Unavailable';
  try {
    return JSON.stringify(obj, null, 2);
  } catch {
    return String(obj);
  }
}

export function ConflictPanel({
  user,
  conflicts = [],
  loading = false,
  error = null,
  onRefresh,
  onResolveConflict,
}) {
  const opIdsRef = useRef({});
  const [resolvingId, setResolvingId] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [actionMessage, setActionMessage] = useState(null);
  const [overrideStatusByConflict, setOverrideStatusByConflict] = useState({});
  const [overridePriorityByConflict, setOverridePriorityByConflict] = useState({});

  if (!user || (user.role !== 'SUPERVISOR' && user.role !== 'ADMIN')) {
    return null;
  }

  function getStableResolutionOpId(conflictId) {
    if (!opIdsRef.current[conflictId]) {
      opIdsRef.current[conflictId] = crypto.randomUUID();
    }
    return opIdsRef.current[conflictId];
  }

  async function handleAction(conflict, resolutionAction, resolvedValues = null) {
    const resolutionOperationId = getStableResolutionOpId(conflict.id);
    setResolvingId(conflict.id);
    setActionError(null);
    setActionMessage(null);

    try {
      const result = await onResolveConflict(conflict.id, {
        expectedServerVersion: conflict.serverVersion,
        resolutionOperationId,
        resolutionAction,
        resolvedValues,
      });
      delete opIdsRef.current[conflict.id];
      setActionMessage(
        `Resolved conflict ${conflict.id.slice(0, 8)} via ${resolutionAction}${
          result?.entity?.version ? ` (now v${result.entity.version})` : ''
        }.`
      );
    } catch (err) {
      setActionError(err?.message || 'Failed to resolve conflict. Please refresh and try again.');
    } finally {
      setResolvingId(null);
    }
  }

  function buildManualOverrideValues(conflict) {
    const values = {};
    if (conflict.entityType === 'job') {
      const status = overrideStatusByConflict[conflict.id];
      const priority = overridePriorityByConflict[conflict.id];
      if (status) values.status = status;
      if (priority) values.priority = priority;
    } else if (conflict.entityType === 'checklist_item') {
      values.isCompleted = !(conflict.serverData?.isCompleted ?? false);
    }
    return values;
  }

  return (
    <section
      data-testid="conflict-review-panel"
      className="mb-6 rounded-xl border border-slate-300 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h2 className="text-base font-bold text-slate-900">
            Supervisor Conflict Review ({conflicts.length} Open)
          </h2>
          <p className="text-xs text-slate-600">
            Three-way inspection (Base vs Server vs Incoming). Resolutions are audited and version-guarded.
          </p>
        </div>
        <button
          type="button"
          data-testid="refresh-conflicts-btn"
          onClick={onRefresh}
          disabled={loading}
          className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
        >
          {loading ? 'Refreshing...' : 'Refresh Conflicts'}
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-medium text-red-900"
        >
          {error}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          data-testid="conflict-action-error"
          className="mt-3 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-medium text-red-900"
        >
          {actionError}
        </div>
      )}

      {actionMessage && (
        <div
          role="status"
          data-testid="conflict-action-success"
          className="mt-3 rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-xs font-medium text-emerald-900"
        >
          {actionMessage}
        </div>
      )}

      {conflicts.length === 0 ? (
        <p className="mt-3 text-xs text-slate-500">
          No open conflicts awaiting supervisor resolution.
        </p>
      ) : (
        <ul className="mt-4 space-y-4">
          {conflicts.map((conflict) => {
            const isDeleteConflict = conflict.conflictType === 'DELETE_CONFLICT';
            const isResolving = resolvingId === conflict.id;
            const overrideValues = buildManualOverrideValues(conflict);
            const canSubmitOverride = Object.keys(overrideValues).length > 0 && !isDeleteConflict;

            return (
              <li
                key={conflict.id}
                data-testid={`conflict-card-${conflict.id}`}
                data-entity-id={conflict.entityId}
                className="rounded-lg border border-amber-300 bg-amber-50/40 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <span className="inline-block rounded bg-red-100 px-2 py-0.5 text-[11px] font-bold text-red-900">
                      {conflict.conflictType}
                    </span>
                    <span className="ml-2 text-xs font-semibold text-slate-900">
                      {conflict.entityType} • field: {conflict.fieldName}
                    </span>
                  </div>
                  <span className="text-xs font-mono text-slate-600">
                    Server v{conflict.serverVersion} vs Base v{conflict.incomingVersion}
                  </span>
                </div>

                <p className="mt-2 text-xs text-slate-800">{conflict.reason}</p>

                <div className="mt-3 grid gap-3 md:grid-cols-3">
                  <div className="rounded border border-slate-200 bg-white p-2.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Base (v{conflict.incomingVersion})
                    </div>
                    <pre className="mt-1 overflow-x-auto text-[11px] text-slate-700">
                      {formatSnapshot(conflict.baseData)}
                    </pre>
                  </div>
                  <div className="rounded border border-slate-200 bg-white p-2.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Server (v{conflict.serverVersion})
                    </div>
                    <pre className="mt-1 overflow-x-auto text-[11px] text-slate-700">
                      {formatSnapshot(conflict.serverData)}
                    </pre>
                  </div>
                  <div className="rounded border border-slate-200 bg-white p-2.5">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                      Incoming Offline Edit
                    </div>
                    <pre className="mt-1 overflow-x-auto text-[11px] text-slate-700">
                      {formatSnapshot(conflict.incomingData)}
                    </pre>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-end gap-2">
                  <button
                    type="button"
                    data-testid={`resolve-accept-server-${conflict.id}`}
                    disabled={isResolving}
                    onClick={() => handleAction(conflict, 'ACCEPT_SERVER')}
                    className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    Accept Server
                  </button>

                  {!isDeleteConflict && (
                    <button
                      type="button"
                      data-testid={`resolve-accept-incoming-${conflict.id}`}
                      disabled={isResolving}
                      onClick={() => handleAction(conflict, 'ACCEPT_INCOMING')}
                      className="rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-600 disabled:opacity-50"
                    >
                      Accept Incoming
                    </button>
                  )}

                  {conflict.entityType === 'job' && !isDeleteConflict && (
                    <div className="flex flex-wrap items-center gap-2 border-l border-slate-300 pl-3">
                      <select
                        aria-label="Override Status"
                        data-testid={`override-status-${conflict.id}`}
                        value={overrideStatusByConflict[conflict.id] || ''}
                        onChange={(e) =>
                          setOverrideStatusByConflict((prev) => ({
                            ...prev,
                            [conflict.id]: e.target.value,
                          }))
                        }
                        className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                      >
                        <option value="">Status (unchanged)</option>
                        <option value="ASSIGNED">ASSIGNED</option>
                        <option value="IN_PROGRESS">IN_PROGRESS</option>
                        <option value="COMPLETED">COMPLETED</option>
                      </select>

                      <select
                        aria-label="Override Priority"
                        data-testid={`override-priority-${conflict.id}`}
                        value={overridePriorityByConflict[conflict.id] || ''}
                        onChange={(e) =>
                          setOverridePriorityByConflict((prev) => ({
                            ...prev,
                            [conflict.id]: e.target.value,
                          }))
                        }
                        className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                      >
                        <option value="">Priority (unchanged)</option>
                        <option value="LOW">LOW</option>
                        <option value="MEDIUM">MEDIUM</option>
                        <option value="HIGH">HIGH</option>
                        <option value="CRITICAL">CRITICAL</option>
                      </select>

                      <button
                        type="button"
                        data-testid={`resolve-manual-override-${conflict.id}`}
                        disabled={isResolving || !canSubmitOverride}
                        onClick={() => handleAction(conflict, 'MANUAL_OVERRIDE', overrideValues)}
                        className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
                      >
                        Manual Override
                      </button>
                    </div>
                  )}

                  {conflict.entityType === 'checklist_item' && !isDeleteConflict && (
                    <button
                      type="button"
                      data-testid={`resolve-manual-override-${conflict.id}`}
                      disabled={isResolving}
                      onClick={() => handleAction(conflict, 'MANUAL_OVERRIDE', overrideValues)}
                      className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
                    >
                      Toggle Checklist Override
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
