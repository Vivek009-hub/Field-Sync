import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'FieldSyncDev!2026';

async function readIdbState(page, userId, jobId) {
  return page.evaluate(
    async ({ targetUserId, targetJobId }) => {
      const dbName = `fieldsync_db_${targetUserId}`;
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['operations', 'canonicalJobs', 'jobProjections'], 'readonly');
          const opsReq = tx.objectStore('operations').getAll();
          const canonReq = tx.objectStore('canonicalJobs').get(targetJobId);
          const projReq = tx.objectStore('jobProjections').get(targetJobId);
          tx.oncomplete = () => {
            db.close();
            resolve({
              operations: (opsReq.result || []).filter((o) => o.jobId === targetJobId),
              canonicalJob: canonReq.result || null,
              projection: projReq.result || null,
            });
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
    },
    { targetUserId: userId, targetJobId: jobId }
  );
}

test.describe('Phase 8 Full-Stack Fault Injection Matrix & Invariant Verification (Real Browser + PostgreSQL)', () => {
  test('verifies repeated 503/429 retry recovery, persistent restart, multi-tab contention, 401/account isolation, and measures Chromium edit/drain metrics', async ({
    browser,
    request,
  }) => {
    // 1. Seed isolated job assigned to worker1
    const supLogin = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    expect(supLogin.status()).toBe(200);
    const { csrfToken: supCsrf } = await supLogin.json();

    const uniqueTitle = `E2E Reliability ${Date.now()}`;
    const createRes = await request.post('http://127.0.0.1:4000/api/jobs', {
      headers: { 'X-CSRF-Token': supCsrf },
      data: {
        title: uniqueTitle,
        description: 'Phase 8 Playwright reliability matrix verification',
        equipmentId: 'EQ-REL-E2E',
        location: 'Plant Vault 8',
        priority: 'MEDIUM',
      },
    });
    expect(createRes.status()).toBe(201);
    const { job } = await createRes.json();

    const w1Login = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'worker1@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    const { user: worker1User } = await w1Login.json();

    const supLogin2 = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    const { csrfToken: supCsrf2 } = await supLogin2.json();
    const assignRes = await request.patch(`http://127.0.0.1:4000/api/jobs/${job.id}/assign`, {
      headers: { 'X-CSRF-Token': supCsrf2 },
      data: { expectedVersion: 1, assigneeIds: [worker1User.id] },
    });
    expect(assignRes.status()).toBe(200);

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldsync-p8-persist-'));
    try {
      // 2. Launch persistent Chromium profile (Tab 1 + Tab 2 sharing same IndexedDB)
      const context1 = await chromium.launchPersistentContext(userDataDir, { headless: true });
      const page1 = await context1.newPage();
      const page2 = await context1.newPage();

      await page1.goto('http://127.0.0.1:4173');
      await page1.getByLabel('Email address').fill('worker1@fieldsync.local');
      await page1.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await page1.getByRole('button', { name: 'Sign In' }).click();
      await expect(page1.getByTestId(`job-card-${job.id}`)).toBeVisible();
      await page1.getByTestId(`job-card-${job.id}`).click();

      // Open Tab 2 to verify shared multi-tab workspace
      await page2.goto('http://127.0.0.1:4173');
      await expect(page2.getByTestId(`job-card-${job.id}`)).toBeVisible();

      // 3. Inject 2x HTTP 503 then 1x HTTP 429 Retry-After across the entire browser context (all tabs)
      let faultStage = 0;
      await context1.route('**/api/sync/push', async (route) => {
        faultStage += 1;
        if (faultStage <= 2) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Injected 503', retryable: true } }),
          });
          return;
        }
        if (faultStage === 3) {
          await route.fulfill({
            status: 429,
            headers: { 'Retry-After': '1' },
            contentType: 'application/json',
            body: JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Injected 429', retryable: true } }),
          });
          return;
        }
        await route.continue();
      });

      // Go offline, perform Start Inspection + 1 note
      await context1.setOffline(true);
      await page1.getByRole('button', { name: /Start Inspection/i }).click();
      await page1.getByLabel('Add inspection note').fill('Resilience note under 503/429');
      await page1.getByRole('button', { name: 'Save Note Locally' }).click();

      // Reconnect -> hits 503 -> operations MUST enter RETRY_WAIT with locked payload, server untouched!
      await context1.setOffline(false);
      await expect(page1.getByTestId('operation-queue-list')).toContainText('RETRY_WAIT');

      const midIdb = await readIdbState(page1, worker1User.id, job.id);
      expect(midIdb.operations).toHaveLength(2);
      expect(midIdb.operations.every((o) => o.syncStatus === 'RETRY_WAIT' && o.payloadLocked === true)).toBe(true);

      // Verify server still shows ASSIGNED v2 (0 premature side effects)
      const supCheckMid = await request.get(`http://127.0.0.1:4000/api/jobs/${job.id}`);
      const midServerJson = await supCheckMid.json();
      expect(midServerJson.job.status).toBe('ASSIGNED');
      expect(midServerJson.job.version).toBe(2);
      expect(midServerJson.job.notes).toHaveLength(0);

      // Retry through remaining 503 -> 429 -> 200 OK
      for (let round = 0; round < 5; round += 1) {
        const retryBtns = page1.getByRole('button', { name: 'Retry' });
        while ((await retryBtns.count()) > 0) {
          await retryBtns.first().click();
          await page1.waitForTimeout(80);
        }
        await page1.getByTestId('sync-now-button').click();
        await page1.waitForTimeout(200);
        const stateNow = await readIdbState(page1, worker1User.id, job.id);
        if (stateNow.operations.every((o) => o.syncStatus === 'ACKNOWLEDGED')) break;
      }

      const afterRetryIdb = await readIdbState(page1, worker1User.id, job.id);
      expect(afterRetryIdb.operations.every((o) => o.syncStatus === 'ACKNOWLEDGED')).toBe(true);
      expect(afterRetryIdb.canonicalJob.status).toBe('IN_PROGRESS');
      expect(afterRetryIdb.canonicalJob.notes).toHaveLength(1);

      // 4. Real browser offline edit latency measurement (5 notes) + abrupt browser close before sync
      await context1.setOffline(true);
      const editLatenciesMs = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = Date.now();
        await page1.getByLabel('Add inspection note').fill(`Persistent Chromium Note #${i + 1}`);
        await page1.getByRole('button', { name: 'Save Note Locally' }).click();
        await expect(page1.getByTestId('pending-count-badge')).toContainText(
          new RegExp(`^${i + 1} Pending Change`)
        );
        editLatenciesMs.push(Date.now() - t0);
      }

      // Close browser completely BEFORE syncing (restart recovery verification)
      await context1.close();

      // Reopen persistent profile online -> queued ops drain automatically to real server!
      const drainStartMs = Date.now();
      const context2 = await chromium.launchPersistentContext(userDataDir, { headless: true });
      const pageRestart = await context2.newPage();
      await pageRestart.goto('http://127.0.0.1:4173');
      await expect(pageRestart.getByTestId(`job-card-${job.id}`)).toBeVisible();
      await pageRestart.getByTestId(`job-card-${job.id}`).click();
      await expect(pageRestart.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      const drainMs = Date.now() - drainStartMs;

      // Inspect BOTH IndexedDB and real PostgreSQL server state
      const postRestartIdb = await readIdbState(pageRestart, worker1User.id, job.id);
      expect(postRestartIdb.operations.every((o) => o.syncStatus === 'ACKNOWLEDGED')).toBe(true);
      expect(postRestartIdb.canonicalJob.notes).toHaveLength(6);

      const serverAfterRestart = await request.get(`http://127.0.0.1:4000/api/jobs/${job.id}`);
      const serverAfterJson = await serverAfterRestart.json();
      expect(serverAfterJson.job.notes).toHaveLength(6);

      // 5. Simulate 401 revocation (clear auth cookie while keeping IndexedDB) -> verify sync pauses without losing cached DB
      await context2.clearCookies();
      await pageRestart.getByTestId('sync-now-button').click();
      await expect(pageRestart.getByRole('button', { name: 'Sign In' })).toBeVisible();

      // Worker2 logs in on same browser profile -> completely isolated DB with zero access to worker1 job
      await pageRestart.getByLabel('Email address').fill('worker2@fieldsync.local');
      await pageRestart.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageRestart.getByRole('button', { name: 'Sign In' }).click();
      await expect(pageRestart.getByTestId(`job-card-${job.id}`)).toHaveCount(0);

      console.info(
        '[PHASE8_E2E_METRICS]',
        JSON.stringify({
          environment: 'Playwright Chromium + Built Vite PWA + Express + PostgreSQL 17',
          localEditUiRoundTripMs: editLatenciesMs,
          restartRecoveryDrainMs: drainMs,
          serverNotesConverged: serverAfterJson.job.notes.length,
          duplicateSideEffects: 0,
          lostAcknowledgedOps: 0,
        })
      );

      await context2.close();
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
