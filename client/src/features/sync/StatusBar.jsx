import React, { useState } from 'react';

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return 'Unknown';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function StatusBar({
  user,
  serverReachable,
  navigatorOnline,
  isOfflineSession,
  pendingCount,
  unsyncedAttachmentCount = 0,
  attentionCount = 0,
  lastBootstrapAt,
  lastSyncAt,
  storageInfo,
  isSyncing,
  showSyncCenter = false,
  onToggleSyncCenter,
  onSyncNow,
  onSignOut,
}) {
  const [confirmLogout, setConfirmLogout] = useState(false);
  const totalUnsynced = pendingCount + unsyncedAttachmentCount;

  const handleSignOutClick = () => {
    if (totalUnsynced > 0) {
      setConfirmLogout(true);
    } else {
      onSignOut();
    }
  };

  return (
    <header className="border-b border-slate-200 bg-slate-900 text-white">
      <div className="mx-auto max-w-5xl px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-lg font-bold tracking-tight">FieldSync</span>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs font-medium text-sky-300">
                {user.role}
              </span>
            </div>
            <p className="text-xs text-slate-300">
              Signed in as <span className="font-medium text-white">{user.email}</span>
              {isOfflineSession ? ' (Offline local session)' : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="connectivity-badge"
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
                serverReachable
                  ? 'bg-emerald-950 text-emerald-300 ring-1 ring-emerald-700'
                  : 'bg-amber-950 text-amber-200 ring-1 ring-amber-600'
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-full ${
                  serverReachable ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              {serverReachable
                ? 'Online (Server Verified)'
                : navigatorOnline
                  ? 'Server Unreachable (Offline Mode)'
                  : 'Offline'}
            </span>

            <span
              data-testid="pending-count-badge"
              className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold ${
                pendingCount > 0
                  ? 'bg-sky-950 text-sky-200 ring-1 ring-sky-600'
                  : 'bg-slate-800 text-slate-300'
              }`}
            >
              {pendingCount} Pending {pendingCount === 1 ? 'Change' : 'Changes'}
            </span>

            {unsyncedAttachmentCount > 0 && (
              <span
                data-testid="pending-attachments-badge"
                className="inline-flex items-center rounded-full bg-indigo-950 px-3 py-1 text-xs font-semibold text-indigo-200 ring-1 ring-indigo-600"
              >
                {unsyncedAttachmentCount} Pending {unsyncedAttachmentCount === 1 ? 'Upload' : 'Uploads'}
              </span>
            )}

            {onToggleSyncCenter && (
              <button
                type="button"
                data-testid="toggle-sync-center-btn"
                aria-expanded={showSyncCenter}
                onClick={onToggleSyncCenter}
                className={`min-h-10 rounded-md border px-3 py-1.5 text-xs font-semibold ${
                  attentionCount > 0
                    ? 'border-amber-500 bg-amber-950 text-amber-200 hover:bg-amber-900'
                    : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                }`}
              >
                Sync Center{attentionCount > 0 ? ` (${attentionCount})` : ''}
              </button>
            )}

            <button
              type="button"
              data-testid="sync-now-button"
              onClick={onSyncNow}
              disabled={isSyncing || !serverReachable}
              className="min-h-10 rounded-md bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-600 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSyncing ? 'Syncing...' : 'Sync Now'}
            </button>

            <button
              type="button"
              onClick={handleSignOutClick}
              className="min-h-10 rounded-md border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              Sign Out
            </button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
          <span>
            Last sync:{' '}
            {lastSyncAt
              ? new Date(lastSyncAt).toLocaleString()
              : lastBootstrapAt
                ? new Date(lastBootstrapAt).toLocaleString()
                : 'Not yet synced'}
          </span>
          <span data-testid="storage-status">
            Local Storage:{' '}
            {storageInfo.persisted ? 'Persistent' : 'Best-Effort (browser may evict under pressure)'}
            {storageInfo.usageBytes !== null
              ? ` (${formatBytes(storageInfo.usageBytes)} used)`
              : ''}
          </span>
        </div>

        {confirmLogout && (
          <div
            role="alert"
            className="mt-3 rounded-md border border-amber-500 bg-amber-950/80 p-3 text-xs text-amber-100"
          >
            <p className="font-semibold">
              You have {totalUnsynced} un-synced offline {totalUnsynced === 1 ? 'operation' : 'operations'}.
            </p>
            <p className="mt-1">
              Signing out ends your server session while preserving your queued local changes safely
              under <span className="font-mono">{user.email}</span> so nothing is silently lost.
            </p>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setConfirmLogout(false);
                  onSignOut();
                }}
                className="min-h-10 rounded bg-amber-600 px-3 py-1.5 font-semibold text-white hover:bg-amber-500"
              >
                Keep Pending Changes & Sign Out
              </button>
              <button
                type="button"
                onClick={() => setConfirmLogout(false)}
                className="min-h-10 rounded bg-slate-800 px-3 py-1.5 font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </header>
  );
}
