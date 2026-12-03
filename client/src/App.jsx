import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  clearActiveAccountProfile,
  getActiveAccountProfile,
  getUserDatabase,
  requestStoragePersistence,
  setActiveAccountProfile,
} from './db/database.js';
import { LoginPage } from './features/auth/LoginPage.jsx';
import { JobDetail } from './features/jobs/JobDetail.jsx';
import { JobList } from './features/jobs/JobList.jsx';
import { StatusBar } from './features/sync/StatusBar.jsx';
import {
  useJobProjection,
  useJobProjections,
  useLastBootstrapAt,
  usePendingOperations,
  useUserDb,
} from './hooks/useFieldSyncDb.js';
import { apiClient } from './services/apiClient.js';
import {
  bootstrapSnapshotsIntoDb,
  createLocalEditService,
} from './services/localEditService.js';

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
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [bootstrapError, setBootstrapError] = useState(null);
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
  const jobPendingOps = usePendingOperations(db, selectedJob?.id || null);
  const lastBootstrapAt = useLastBootstrapAt(db);

  const localEditService = useMemo(() => (db ? createLocalEditService(db) : null), [db]);

  const probeServer = useCallback(async () => {
    const healthy = await apiClient.checkServerHealth();
    setServerReachable(healthy);
    return healthy;
  }, []);

  const refreshBootstrap = useCallback(
    async (targetUser, targetDb) => {
      if (!targetUser || !targetDb) return;
      setIsRefreshing(true);
      setBootstrapError(null);
      try {
        const fetchedJobs = await apiClient.fetchAuthorizedJobs();
        await bootstrapSnapshotsIntoDb(targetDb, fetchedJobs);
        setServerReachable(true);
        setIsOfflineSession(false);
      } catch (err) {
        if (err?.status === 401) {
          setUser(null);
          setAuthMessage('Your session expired. Sign in online to refresh; local pending edits remain safely preserved.');
        } else {
          setBootstrapError(err?.message || 'Unable to refresh snapshot from server.');
        }
      } finally {
        setIsRefreshing(false);
      }
    },
    []
  );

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
        setUser(me);
        setIsOfflineSession(false);
        await refreshBootstrap(me, getUserDatabase(me.id));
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
  }, [probeServer, refreshBootstrap]);

  // Listen to browser online/offline hints, then verify real server reachability
  useEffect(() => {
    const handleOnline = () => {
      setNavigatorOnline(true);
      probeServer();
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
  }, [probeServer]);

  async function handleLogin(email, password) {
    setAuthMessage(null);
    const loggedInUser = await apiClient.login(email, password);
    await setActiveAccountProfile(loggedInUser);
    setServerReachable(true);
    setIsOfflineSession(false);
    setUser(loggedInUser);
    await refreshBootstrap(loggedInUser, getUserDatabase(loggedInUser.id));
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
  }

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
      <StatusBar
        user={user}
        serverReachable={serverReachable}
        navigatorOnline={navigatorOnline}
        isOfflineSession={isOfflineSession}
        pendingCount={allPendingOps.length}
        lastBootstrapAt={lastBootstrapAt}
        storageInfo={storageInfo}
        isRefreshing={isRefreshing}
        onRefreshSnapshot={() => refreshBootstrap(user, db)}
        onSignOut={handleSignOut}
      />

      <main className="mx-auto max-w-5xl px-4 py-6">
        {bootstrapError && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
          >
            {bootstrapError}
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <h1 className="mb-3 text-sm font-semibold uppercase tracking-wider text-slate-500">
              Cached Jobs ({jobs.length})
            </h1>
            <JobList
              jobs={jobs}
              selectedJobId={selectedJob?.id || null}
              onSelectJob={setSelectedJobId}
            />
          </div>

          <div className="lg:col-span-7">
            <JobDetail
              job={selectedJob}
              pendingOperations={jobPendingOps}
              user={user}
              localEditService={localEditService}
            />
          </div>
        </div>
      </main>
    </div>
  );
}

export default App;
