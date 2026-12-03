import React, { useMemo } from 'react';

export function SyncCenter({
  operations = [],
  attachments = [],
  navigatorOnline,
  serverReachable,
  isOfflineSession,
  lastSyncAt,
  lastBootstrapAt,
  storageInfo,
  isSyncing,
  syncError,
  onSyncNow,
  onRetryOperation,
  onDiscardOperation,
  onRetryAttachment,
  onDiscardAttachment,
  onSelectJob,
  onClose,
}) {
  const counts = useMemo(() => {
    const pendingOps = operations.filter((o) => o.syncStatus === 'PENDING').length;
    const inFlightOps = operations.filter((o) => o.syncStatus === 'IN_FLIGHT').length;
    const retryWaitOps = operations.filter((o) => o.syncStatus === 'RETRY_WAIT').length;
    const failedOps = operations.filter((o) => o.syncStatus === 'FAILED' || o.syncStatus === 'BLOCKED').length;
    const conflictOps = operations.filter((o) => o.syncStatus === 'CONFLICT').length;
    const acknowledgedOps = operations.filter((o) => o.syncStatus === 'ACKNOWLEDGED').length;

    const pendingAtt = attachments.filter((a) => a.uploadStatus === 'LOCAL' || a.uploadStatus === 'PENDING').length;
    const uploadingAtt = attachments.filter((a) => a.uploadStatus === 'UPLOADING').length;
    const retryWaitAtt = attachments.filter((a) => a.uploadStatus === 'RETRY_WAIT').length;
    const failedAtt = attachments.filter((a) => a.uploadStatus === 'FAILED').length;
    const uploadedAtt = attachments.filter((a) => a.uploadStatus === 'UPLOADED').length;

    return {
      pending: pendingOps + pendingAtt,
      inFlight: inFlightOps + uploadingAtt,
      retryable: retryWaitOps + retryWaitAtt,
      permanent: failedOps + failedAtt,
      conflicts: conflictOps,
      acknowledged: acknowledgedOps + uploadedAtt,
    };
  }, [operations, attachments]);

  const attentionOps = useMemo(
    () => operations.filter((o) => o.syncStatus !== 'ACKNOWLEDGED'),
    [operations]
  );

  const attentionAtts = useMemo(
    () => attachments.filter((a) => a.uploadStatus !== 'UPLOADED'),
    [attachments]
  );

  async function handleRetryAllRetryable() {
    for (const op of operations) {
      if (op.syncStatus === 'RETRY_WAIT' && onRetryOperation) {
        await onRetryOperation(op.operationId);
      }
    }
    for (const att of attachments) {
      if (att.uploadStatus === 'RETRY_WAIT' && onRetryAttachment) {
        await onRetryAttachment(att.id);
      }
    }
    if (serverReachable && onSyncNow) {
      onSyncNow();
    }
  }

  return (
    <section
      data-testid="sync-center-panel"
      aria-labelledby="sync-center-heading"
      className="mb-6 rounded-xl border border-slate-300 bg-white p-5 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h2 id="sync-center-heading" className="text-base font-bold text-slate-900">
            Synchronization Center (This Device Only)
          </h2>
          <p className="mt-0.5 text-xs text-slate-600">
            Exact IndexedDB queue state on this browser profile. Unsent edits on other worker devices are never visible here until synced to the server.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {counts.retryable > 0 && (
            <button
              type="button"
              data-testid="sync-center-retry-all"
              onClick={handleRetryAllRetryable}
              className="min-h-10 rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-600"
            >
              Retry All Retryable ({counts.retryable})
            </button>
          )}
          <button
            type="button"
            onClick={onSyncNow}
            disabled={isSyncing || !serverReachable}
            className="min-h-10 rounded-lg border border-slate-300 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSyncing ? 'Syncing...' : 'Sync Now'}
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-10 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Hide
            </button>
          )}
        </div>
      </div>

      <div className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
          <div className="font-semibold text-slate-700">Browser Network Hint</div>
          <div className="mt-0.5 font-medium text-slate-900">
            {navigatorOnline ? 'Browser reports online' : 'Browser reports offline'}
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
          <div className="font-semibold text-slate-700">API Reachability</div>
          <div className="mt-0.5 font-medium text-slate-900">
            {serverReachable
              ? 'Server API Verified'
              : isOfflineSession
                ? 'Offline Session (Re-verify online to sync)'
                : 'Server API Unreachable'}
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5">
          <div className="font-semibold text-slate-700">Last Successful Sync</div>
          <div className="mt-0.5 font-medium text-slate-900">
            {lastSyncAt
              ? new Date(lastSyncAt).toLocaleString()
              : lastBootstrapAt
                ? `Bootstrapped ${new Date(lastBootstrapAt).toLocaleString()}`
                : 'Not yet synced'}
          </div>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-6">
        <div data-testid="sync-count-pending" className="rounded-lg border border-amber-200 bg-amber-50 p-2.5">
          <div className="text-[11px] font-medium text-amber-900">Local Pending</div>
          <div className="mt-0.5 text-lg font-bold text-amber-950">{counts.pending}</div>
        </div>
        <div data-testid="sync-count-inflight" className="rounded-lg border border-sky-200 bg-sky-50 p-2.5">
          <div className="text-[11px] font-medium text-sky-900">Syncing Now</div>
          <div className="mt-0.5 text-lg font-bold text-sky-950">{counts.inFlight}</div>
        </div>
        <div data-testid="sync-count-retryable" className="rounded-lg border border-orange-200 bg-orange-50 p-2.5">
          <div className="text-[11px] font-medium text-orange-900">Retryable Fail</div>
          <div className="mt-0.5 text-lg font-bold text-orange-950">{counts.retryable}</div>
        </div>
        <div data-testid="sync-count-permanent" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5">
          <div className="text-[11px] font-medium text-rose-900">Permanent / Blocked</div>
          <div className="mt-0.5 text-lg font-bold text-rose-950">{counts.permanent}</div>
        </div>
        <div data-testid="sync-count-conflicts" className="rounded-lg border border-red-200 bg-red-50 p-2.5">
          <div className="text-[11px] font-medium text-red-900">Conflicts</div>
          <div className="mt-0.5 text-lg font-bold text-red-950">{counts.conflicts}</div>
        </div>
        <div data-testid="sync-count-acknowledged" className="rounded-lg border border-emerald-200 bg-emerald-50 p-2.5">
          <div className="text-[11px] font-medium text-emerald-900">Server Confirmed</div>
          <div className="mt-0.5 text-lg font-bold text-emerald-950">{counts.acknowledged}</div>
        </div>
      </div>

      {syncError && (
        <div role="alert" className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
          Sync notice: {syncError}
        </div>
      )}

      {storageInfo && !storageInfo.persisted && (
        <p className="mt-3 text-[11px] text-slate-600">
          Browser storage policy: <span className="font-semibold">Best-Effort</span> — keep this tab open until pending changes drop to 0, as background sync does not run when closed and the OS may evict unpersisted storage under pressure.
        </p>
      )}

      {(attentionOps.length > 0 || attentionAtts.length > 0) ? (
        <div className="mt-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
            Queued &amp; Attention Items ({attentionOps.length + attentionAtts.length})
          </h3>
          <ul className="space-y-2 text-xs">
            {attentionOps.map((op) => {
              const canRetry =
                op.syncStatus === 'RETRY_WAIT' ||
                op.syncStatus === 'FAILED' ||
                op.syncStatus === 'BLOCKED';
              const canDiscard =
                op.syncStatus === 'CONFLICT' ||
                op.syncStatus === 'FAILED' ||
                op.syncStatus === 'BLOCKED' ||
                op.syncStatus === 'RETRY_WAIT';
              return (
                <li
                  key={op.operationId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5"
                >
                  <div>
                    <span className="font-mono font-semibold text-slate-900">
                      #{op.localSeq} {op.operationType}
                    </span>{' '}
                    <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] font-semibold text-slate-900">
                      {op.syncStatus}
                    </span>
                    {op.lastError && <p className="mt-1 text-[11px] text-rose-700">{op.lastError}</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onSelectJob && op.jobId && (
                      <button
                        type="button"
                        onClick={() => onSelectJob(op.jobId)}
                        className="rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-100"
                      >
                        Open Job
                      </button>
                    )}
                    {canRetry && onRetryOperation && (
                      <button
                        type="button"
                        onClick={() => onRetryOperation(op.operationId)}
                        className="rounded bg-sky-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-sky-600"
                      >
                        Retry
                      </button>
                    )}
                    {canDiscard && onDiscardOperation && (
                      <button
                        type="button"
                        onClick={() => onDiscardOperation(op.operationId)}
                        className="rounded bg-rose-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-600"
                      >
                        Discard
                      </button>
                    )}
                  </div>
                </li>
              );
            })}

            {attentionAtts.map((att) => (
              <li
                key={att.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5"
              >
                <div>
                  <span className="font-semibold text-slate-900">Attachment: {att.fileName}</span>{' '}
                  <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[11px] font-semibold text-slate-900">
                    {att.uploadStatus}
                  </span>
                  {att.lastError && <p className="mt-1 text-[11px] text-rose-700">{att.lastError}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(att.uploadStatus === 'RETRY_WAIT' || att.uploadStatus === 'FAILED') && onRetryAttachment && (
                    <button
                      type="button"
                      onClick={() => onRetryAttachment(att.id)}
                      className="rounded bg-sky-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-sky-600"
                    >
                      Retry Upload
                    </button>
                  )}
                  {att.uploadStatus !== 'UPLOADING' && onDiscardAttachment && (
                    <button
                      type="button"
                      onClick={() => onDiscardAttachment(att.id)}
                      className="rounded bg-rose-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-rose-600"
                    >
                      Discard
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="mt-3 text-xs text-slate-600">
          All local operations and attachments on this device are confirmed with the server.
        </p>
      )}
    </section>
  );
}
