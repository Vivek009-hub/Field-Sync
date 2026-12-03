import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearActiveAccountProfile,
  getActiveAccountProfile,
  getUserDatabase,
  requestStoragePersistence,
  setActiveAccountProfile,
} from './db/database.js';
import { AdminUsersPanel } from './features/admin/AdminUsersPanel.jsx';
import { LoginPage } from './features/auth/LoginPage.jsx';
import { ConflictPanel } from './features/conflicts/ConflictPanel.jsx';
import { JobDetail } from './features/jobs/JobDetail.jsx';
import { JobList } from './features/jobs/JobList.jsx';
import { SupervisorPanel } from './features/jobs/SupervisorPanel.jsx';
import { StatusBar } from './features/sync/StatusBar.jsx';
import { SyncCenter } from './features/sync/SyncCenter.jsx';
import {
  useAllAttachments,
  useAllOperations,
  useJobAttachments,
  useJobOperations,
  useJobProjection,
  useJobProjections,
  useLastBootstrapAt,
  useLastSyncAt,
  usePendingOperations,
  useUserDb,
} from './hooks/useFieldSyncDb.js';
import { apiClient } from './services/apiClient.js';
import { captureLocalAttachment } from './services/attachmentService.js';
import {
  bootstrapSnapshotsIntoDb,
  createLocalEditService,
} from './services/localEditService.js';
import { createAttachmentQueueRepository } from './sync/attachmentQueueRepo.js';
import { createHttpSyncTransport } from './sync/httpSyncTransport.js';
import { createQueueRepository } from './sync/queueRepo.js';
import { createSyncEngine } from './sync/syncEngine.js';

const ACTIVE_APP_SYNC_INTERVAL_MS = 30000;

export function App() {
  const [user, setUser] = useState(null);
  const [isOfflineSession, setIsOfflineSession] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMessage, setAuthMessage] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [navigatorOnline, setNavigatorOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [serverReachable, setServerReachable] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);
  const [conflicts, setConflicts] = useState([]);
  const [conflictsLoading, setConflictsLoading] = useState(false);
  const [conflictsError, setConflictsError] = useState(null);
  const [showSyncCenter, setShowSyncCenter] = useState(false);
  const [mobilePane, setMobilePane] = useState('list');
  const [workers, setWorkers] = useState([]);
  const [adminUsers, setAdminUsers] = useState([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState(null);
  const [storageInfo, setStorageInfo] = useState({
    persisted: false,
    persistSupported: false,
    usageBytes: null,
    quotaBytes: null,
  });

  const db = useUserDb(user?.id);
  const jobs = useJobProjections(db);
  const selectedJob = useJobProjection(db, selectedJobId || jobs[0]?.id || null);
  const allPendingOps = usePendingOperations(db);
  const allOperations = useAllOperations(db);
  const allAttachments = useAllAttachments(db);
  const jobOperations = useJobOperations(db, selectedJob?.id || null);
  const jobAttachments = useJobAttachments(db, selectedJob?.id || null);
  const lastBootstrapAt = useLastBootstrapAt(db);
  const lastSyncAt = useLastSyncAt(db);

  const unsyncedAttachmentCount = useMemo(
    () => allAttachments.filter((a) => a.uploadStatus !== 'UPLOADED').length,
    [allAttachments]
  );
  const attentionCount = useMemo(
    () =>
      allOperations.filter(
        (o) =>
          o.syncStatus === 'RETRY_WAIT' ||
          o.syncStatus === 'FAILED' ||
          o.syncStatus === 'BLOCKED' ||
          o.syncStatus === 'CONFLICT'
      ).length +
      allAttachments.filter((a) => a.uploadStatus === 'RETRY_WAIT' || a.uploadStatus === 'FAILED').length,
    [allOperations, allAttachments]
  );

  const rawLocalEditService = useMemo(() => (db ? createLocalEditService(db) : null), [db]);
  const queueRepo = useMemo(() => (db ? createQueueRepository(db) : null), [db]);
  const attachmentQueueRepo = useMemo(() => (db ? createAttachmentQueueRepository(db) : null), [db]);
  const transport = useMemo(() => createHttpSyncTransport(), []);

  const handleAuthRequired = useCallback(() => {
    setUser(null);
    setAuthMessage(
      'Your session expired or was revoked. Sign in online to resume synchronization; pending local edits remain safely preserved.'
    );
  }, []);

  const syncEngine = useMemo(() => {
    if (!db || !user?.id) return null;
    return createSyncEngine({
      db,
      userId: user.id,
      transport,
      onAuthRequired: handleAuthRequired,
    });
  }, [db, user?.id, transport, handleAuthRequired]);

  const syncEngineRef = useRef(syncEngine);
  syncEngineRef.current = syncEngine;

  const isSupervisor = user?.role === 'SUPERVISOR' || user?.role === 'ADMIN';
  const isAdmin = user?.role === 'ADMIN';

  const loadDirectoryUsers = useCallback(async () => {
    if (!isSupervisor || !navigator.onLine) return;
    setUsersLoading(true);
    setUsersError(null);
    try {
      if (isAdmin) {
        const list = await apiClient.fetchUsers();
        setAdminUsers(list);
        setWorkers(list.filter((u) => u.role === 'FIELD_WORKER' && u.isActive));
      } else {
        const workerList = await apiClient.fetchUsers('FIELD_WORKER');
        setWorkers(workerList);
      }
    } catch (err) {
      if (!err?.isNetworkError) {
        setUsersError(err?.message || 'Failed to load user directory.');
      }
    } finally {
      setUsersLoading(false);
    }
  }, [isSupervisor, isAdmin]);

  const loadConflicts = useCallback(async () => {
    if (!isSupervisor || !navigator.onLine) return;
    setConflictsLoading(true);
    setConflictsError(null);
    try {
      const list = await apiClient.fetchConflicts('OPEN');
      setConflicts(list);
    } catch (err) {
      if (!err?.isNetworkError) {
        setConflictsError(err?.message || 'Failed to load open conflicts.');
      }
    } finally {
      setConflictsLoading(false);
    }
  }, [isSupervisor]);

  const triggerSync = useCallback(async (reason = 'manual') => {
    const engine = syncEngineRef.current;
    if (!engine) return null;
    setIsSyncing(true);
    setSyncError(null);
    try {
      const result = await engine.syncNow(reason);
      if (result?.status === 'RETRYABLE_ERROR') {
        setServerReachable(false);
        setSyncError(result.error || 'Server unreachable; operations remain queued for retry.');
      } else if (result?.status === 'SYNC_COMPLETE') {
        setServerReachable(true);
        setIsOfflineSession(false);
        if (isSupervisor) {
          await loadConflicts();
          await loadDirectoryUsers();
        }
      }
      return result;
    } catch (err) {
      setSyncError(err?.message || 'Synchronization failed.');
      return null;
    } finally {
      setIsSyncing(false);
    }
  }, [isSupervisor, loadConflicts, loadDirectoryUsers]);

  // Wrap localEditService so post-edit triggers sync automatically when online
  const localEditService = useMemo(() => {
    if (!rawLocalEditService) return null;
    const wrap =
      (fn) =>
      async (...args) => {
        const res = await fn(...args);
        if (navigator.onLine && serverReachable && !syncEngineRef.current?.isAuthPaused()) {
          triggerSync('post_edit');
        }
        return res;
      };
    return {
      updateJobStatus: wrap(rawLocalEditService.updateJobStatus.bind(rawLocalEditService)),
      updateJobPriority: wrap(rawLocalEditService.updateJobPriority.bind(rawLocalEditService)),
      assignWorkers: wrap(rawLocalEditService.assignWorkers.bind(rawLocalEditService)),
      toggleChecklistItem: wrap(rawLocalEditService.toggleChecklistItem.bind(rawLocalEditService)),
      addNote: wrap(rawLocalEditService.addNote.bind(rawLocalEditService)),
    };
  }, [rawLocalEditService, serverReachable, triggerSync]);

  // Wrap queueRepo.retryOperation & discardOperation so manual actions update/sync when online
  const interactiveQueueRepo = useMemo(() => {
    if (!queueRepo) return null;
    return {
      ...queueRepo,
      async retryOperation(operationId) {
        const op = await queueRepo.retryOperation(operationId);
        if (navigator.onLine && serverReachable && !syncEngineRef.current?.isAuthPaused()) {
          triggerSync('manual');
        }
        return op;
      },
      async discardOperation(operationId) {
        return queueRepo.discardOperation(operationId);
      },
    };
  }, [queueRepo, serverReachable, triggerSync]);

  const handleCaptureAttachment = useCallback(
    async (jobId, file) => {
      if (!db || !user) return null;
      const saved = await captureLocalAttachment(db, user, jobId, file);
      if (navigator.onLine && serverReachable && !syncEngineRef.current?.isAuthPaused()) {
        triggerSync('post_attachment');
      }
      return saved;
    },
    [db, user, serverReachable, triggerSync]
  );

  const handleRetryAttachment = useCallback(
    async (attachmentId) => {
      if (!attachmentQueueRepo) return null;
      const res = await attachmentQueueRepo.retryAttachment(attachmentId);
      if (navigator.onLine && serverReachable && !syncEngineRef.current?.isAuthPaused()) {
        triggerSync('manual');
      }
      return res;
    },
    [attachmentQueueRepo, serverReachable, triggerSync]
  );

  const handleDiscardAttachment = useCallback(
    async (attachmentId) => {
      if (!attachmentQueueRepo) return false;
      return attachmentQueueRepo.discardAttachment(attachmentId);
    },
    [attachmentQueueRepo]
  );

  const handleResolveConflict = useCallback(
    async (conflictId, resolutionPayload) => {
      const res = await apiClient.resolveConflict(conflictId, resolutionPayload);
      await loadConflicts();
      if (navigator.onLine && syncEngineRef.current && !syncEngineRef.current.isAuthPaused()) {
        await triggerSync('post_resolve');
      }
      return res;
    },
    [loadConflicts, triggerSync]
  );

  const probeServer = useCallback(async () => {
    const healthy = await apiClient.checkServerHealth();
    setServerReachable(healthy);
    return healthy;
  }, []);

  const runBootstrap = useCallback(async (targetDb) => {
    const boot = await apiClient.fetchBootstrapSnapshot();
    await bootstrapSnapshotsIntoDb(targetDb, boot.jobs || [], boot.syncCursor ?? 0);
  }, []);

  // Recover any interrupted IN_FLIGHT operations on startup/account open
  useEffect(() => {
    if (!queueRepo) return;
    queueRepo.recoverInterruptedInFlight().catch(() => {});
  }, [queueRepo]);

  // Initial session & storage persistence setup
  useEffect(() => {
    let active = true;

    async function init() {
      const storage = await requestStoragePersistence();
      if (active) setStorageInfo(storage);

      const healthy = await probeServer();
      if (!active) return;

      try {
        const me = await apiClient.getMe();
        if (!active) return;
        await setActiveAccountProfile(me);
        const userDb = getUserDatabase(me.id);
        const cursorRow = await userDb.metadata.get('syncCursor');
        if (!cursorRow) {
          await runBootstrap(userDb);
        }
        setUser(me);
        setIsOfflineSession(false);
      } catch (err) {
        if (!active) return;
        if (err?.isNetworkError || !healthy) {
          const cachedProfile = await getActiveAccountProfile();
          if (cachedProfile && active) {
            setUser(cachedProfile);
            setIsOfflineSession(true);
          }
        }
      } finally {
        if (active) setAuthLoading(false);
      }
    }

    init();
    return () => {
      active = false;
    };
  }, [probeServer, runBootstrap]);

  // Sync on startup once authenticated & server reachable
  useEffect(() => {
    if (user && syncEngine && serverReachable && !isOfflineSession) {
      triggerSync('startup');
    }
  }, [user, syncEngine, serverReachable, isOfflineSession, triggerSync]);

  // Listen to browser online/offline hints, verify reachability, and trigger sync
  useEffect(() => {
    const handleOnline = async () => {
      setNavigatorOnline(true);
      const healthy = await probeServer();
      if (healthy && syncEngineRef.current && !syncEngineRef.current.isAuthPaused()) {
        triggerSync('online');
      }
    };
    const handleOffline = () => {
      setNavigatorOnline(false);
      setServerReachable(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [probeServer, triggerSync]);

  // Warn user before closing tab/window if unsynced offline operations or uploads exist
  useEffect(() => {
    const totalUnsynced = allPendingOps.length + unsyncedAttachmentCount;
    if (totalUnsynced === 0) return undefined;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [allPendingOps.length, unsyncedAttachmentCount]);

  // Active-app periodic sync timer (no background guarantee when app is closed)
  useEffect(() => {
    if (!user || !syncEngine) return undefined;
    const timer = setInterval(() => {
      if (navigator.onLine && serverReachable && !syncEngine.isAuthPaused()) {
        triggerSync('timer');
      }
    }, ACTIVE_APP_SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [user, syncEngine, serverReachable, triggerSync]);

  async function handleLogin(email, password) {
    setAuthMessage(null);
    setSyncError(null);
    const loggedInUser = await apiClient.login(email, password);
    await setActiveAccountProfile(loggedInUser);
    const userDb = getUserDatabase(loggedInUser.id);
    const cursorRow = await userDb.metadata.get('syncCursor');
    if (!cursorRow) {
      await runBootstrap(userDb);
    }
    setServerReachable(true);
    setIsOfflineSession(false);
    setUser(loggedInUser);
  }

  async function handleSignOut() {
    try {
      await apiClient.logout();
    } catch {
      // Clear local active pointer even if server is unreachable
    }
    await clearActiveAccountProfile();
    setUser(null);
    setSelectedJobId(null);
    setIsOfflineSession(false);
    setSyncError(null);
    setConflicts([]);
    setConflictsError(null);
    setWorkers([]);
    setAdminUsers([]);
    setShowSyncCenter(false);
    setMobilePane('list');
  }

  const handleCreateJob = useCallback(
    async ({ title, description, equipmentId, location, priority, initialAssigneeIds }) => {
      const created = await apiClient.createJob({ title, description, equipmentId, location, priority });
      if (initialAssigneeIds?.length) {
        await apiClient.assignJobWorkers(created.id, {
          expectedVersion: created.version,
          assigneeIds: initialAssigneeIds,
        });
      }
      await triggerSync('post_create_job');
      setSelectedJobId(created.id);
      return created;
    },
    [triggerSync]
  );

  const handleAssignWorkers = useCallback(
    async (jobId, expectedVersion, assigneeIds) => {
      const updated = await apiClient.assignJobWorkers(jobId, { expectedVersion, assigneeIds });
      await triggerSync('post_assign');
      return updated;
    },
    [triggerSync]
  );

  const handleCreateUser = useCallback(
    async (payload) => {
      const created = await apiClient.registerUser(payload);
      await loadDirectoryUsers();
      return created;
    },
    [loadDirectoryUsers]
  );

  const handleUpdateUser = useCallback(
    async (userId, patch) => {
      const updated = await apiClient.updateUser(userId, patch);
      await loadDirectoryUsers();
      return updated;
    },
    [loadDirectoryUsers]
  );

  if (authLoading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        Loading FieldSync workspace...
      </main>
    );
  }

  if (!user) {
    return (
      <LoginPage
        onLogin={handleLogin}
        serverReachable={serverReachable}
        authMessage={authMessage}
      />
    );
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-slate-900 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to main content
      </a>

      <StatusBar
        user={user}
        serverReachable={serverReachable}
        navigatorOnline={navigatorOnline}
        isOfflineSession={isOfflineSession}
        pendingCount={allPendingOps.length}
        unsyncedAttachmentCount={unsyncedAttachmentCount}
        attentionCount={attentionCount}
        lastBootstrapAt={lastBootstrapAt}
        lastSyncAt={lastSyncAt}
        storageInfo={storageInfo}
        isSyncing={isSyncing}
        showSyncCenter={showSyncCenter}
        onToggleSyncCenter={() => setShowSyncCenter((prev) => !prev)}
        onSyncNow={() => triggerSync('manual')}
        onSignOut={handleSignOut}
      />

      <main id="main-content" className="mx-auto max-w-5xl px-4 py-6">
        {syncError && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
          >
            {syncError}
          </div>
        )}

        {showSyncCenter && (
          <SyncCenter
            operations={allOperations}
            attachments={allAttachments}
            navigatorOnline={navigatorOnline}
            serverReachable={serverReachable}
            isOfflineSession={isOfflineSession}
            lastSyncAt={lastSyncAt}
            lastBootstrapAt={lastBootstrapAt}
            storageInfo={storageInfo}
            isSyncing={isSyncing}
            syncError={syncError}
            onSyncNow={() => triggerSync('manual')}
            onRetryOperation={(opId) => interactiveQueueRepo?.retryOperation(opId)}
            onDiscardOperation={(opId) => interactiveQueueRepo?.discardOperation(opId)}
            onRetryAttachment={handleRetryAttachment}
            onDiscardAttachment={handleDiscardAttachment}
            onSelectJob={(id) => {
              setSelectedJobId(id);
              setMobilePane('detail');
            }}
            onClose={() => setShowSyncCenter(false)}
          />
        )}

        {isAdmin && (
          <AdminUsersPanel
            user={user}
            users={adminUsers}
            loading={usersLoading}
            error={usersError}
            serverReachable={serverReachable}
            onRefresh={loadDirectoryUsers}
            onCreateUser={handleCreateUser}
            onUpdateUser={handleUpdateUser}
          />
        )}

        {isSupervisor && (
          <SupervisorPanel
            user={user}
            jobs={jobs}
            selectedJob={selectedJob}
            workers={workers}
            serverReachable={serverReachable}
            onCreateJob={handleCreateJob}
            onAssignWorkers={handleAssignWorkers}
          />
        )}

        {isSupervisor && (
          <ConflictPanel
            user={user}
            conflicts={conflicts}
            loading={conflictsLoading}
            error={conflictsError}
            onRefresh={loadConflicts}
            onResolveConflict={handleResolveConflict}
          />
        )}

        <div className="mb-3 flex gap-2 lg:hidden" role="tablist" aria-label="Workspace view switcher">
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'list'}
            onClick={() => setMobilePane('list')}
            className={`min-h-11 flex-1 rounded-lg border px-3 py-2 text-xs font-semibold ${
              mobilePane === 'list'
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-300 bg-white text-slate-800'
            }`}
          >
            Jobs ({jobs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'detail'}
            onClick={() => setMobilePane('detail')}
            className={`min-h-11 flex-1 rounded-lg border px-3 py-2 text-xs font-semibold ${
              mobilePane === 'detail'
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-300 bg-white text-slate-800'
            }`}
          >
            Job Detail
          </button>
        </div>

        <div className="grid gap-6 lg:grid-cols-12">
          <div className={`${mobilePane === 'list' ? 'block' : 'hidden'} lg:col-span-5 lg:block`}>
            <h1 className="mb-3 text-sm font-semibold uppercase tracking-wider text-slate-500">
              Cached Jobs ({jobs.length})
            </h1>
            <JobList
              jobs={jobs}
              selectedJobId={selectedJob?.id || null}
              onSelectJob={(id) => {
                setSelectedJobId(id);
                setMobilePane('detail');
              }}
            />
          </div>

          <div className={`${mobilePane === 'detail' ? 'block' : 'hidden'} lg:col-span-7 lg:block`}>
            <JobDetail
              job={selectedJob}
              operations={jobOperations}
              localAttachments={jobAttachments}
              user={user}
              localEditService={localEditService}
              queueRepo={interactiveQueueRepo}
              onCaptureAttachment={handleCaptureAttachment}
              onRetryAttachment={handleRetryAttachment}
              onDiscardAttachment={handleDiscardAttachment}
              onBackToList={() => setMobilePane('list')}
            />
          </div>
        </div>
      </main>
    </div>
  );
}

export default App;
