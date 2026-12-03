import { chromium, expect, test } from '@playwright/test';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'FieldSyncDev!2026';

test.describe('Phase 5 Full-Stack Bidirectional Sync E2E (Real Server + PostgreSQL)', () => {
  test('converges two clients via push/pull, handles lost-ACK idempotent replay, and surfaces conflicts without silent overwrite', async ({
    browser,
    request,
  }) => {
    // 1. Supervisor creates an isolated test job & assigns worker1 via API
    const supLogin = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    expect(supLogin.status()).toBe(200);
    const { csrfToken: supCsrf } = await supLogin.json();

    const uniqueTitle = `E2E Sync Job ${Date.now()}`;
    const createJobRes = await request.post('http://127.0.0.1:4000/api/jobs', {
      headers: { 'X-CSRF-Token': supCsrf },
      data: {
        title: uniqueTitle,
        description: 'Phase 5 E2E sync verification job',
        equipmentId: 'EQ-E2E-5',
        location: 'Test Bay 5',
        priority: 'MEDIUM',
      },
    });
    expect(createJobRes.status()).toBe(201);
    const { job: createdJob } = await createJobRes.json();

    // Look up worker1 ID via login on a separate API context or seed email
    const w1Login = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'worker1@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    const { user: worker1User } = await w1Login.json();

    // Re-login supervisor to assign worker1
    const supLogin2 = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    const { csrfToken: supCsrf2 } = await supLogin2.json();
    const assignRes = await request.patch(`http://127.0.0.1:4000/api/jobs/${createdJob.id}/assign`, {
      headers: { 'X-CSRF-Token': supCsrf2 },
      data: { expectedVersion: 1, assigneeIds: [worker1User.id] },
    });
    expect(assignRes.status()).toBe(200);

    // 2. Open two isolated browser contexts: Worker1 (Device A) and Supervisor (Device B)
    const contextWorker = await browser.newContext();
    const contextSup = await browser.newContext();
    const pageWorker = await contextWorker.newPage();
    const pageSup = await contextSup.newPage();

    try {
      // Sign in Worker1
      await pageWorker.goto('http://127.0.0.1:4173');
      await pageWorker.getByLabel('Email address').fill('worker1@fieldsync.local');
      await pageWorker.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageWorker.getByRole('button', { name: 'Sign In' }).click();
      await expect(pageWorker.getByTestId(`job-card-${createdJob.id}`)).toBeVisible();
      await pageWorker.getByTestId(`job-card-${createdJob.id}`).click();
      await expect(pageWorker.getByTestId('detail-job-title')).toContainText(uniqueTitle);

      // Sign in Supervisor
      await pageSup.goto('http://127.0.0.1:4173');
      await pageSup.getByLabel('Email address').fill('supervisor@fieldsync.local');
      await pageSup.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageSup.getByRole('button', { name: 'Sign In' }).click();
      await expect(pageSup.getByTestId(`job-card-${createdJob.id}`)).toBeVisible();
      await pageSup.getByTestId(`job-card-${createdJob.id}`).click();
      await expect(pageSup.getByTestId('detail-job-title')).toContainText(uniqueTitle);

      // 3. Worker1 goes offline, transitions status & adds a note, while Supervisor stays online
      await contextWorker.setOffline(true);
      await pageWorker.getByRole('button', { name: /Start Inspection/i }).click();
      await pageWorker.getByLabel('Add inspection note').fill('E2E offline seal check OK');
      await pageWorker.getByRole('button', { name: 'Save Note Locally' }).click();
      await expect(pageWorker.getByTestId('pending-count-badge')).toContainText('2 Pending Changes');

      // 4. Inject a lost-ACK failure on Worker1's first /api/sync/push attempt after reconnecting:
      // forward the request to real Express/Postgres so it commits, then abort the HTTP response!
      let interceptedOnce = false;
      await pageWorker.route('**/api/sync/push', async (route) => {
        if (!interceptedOnce) {
          interceptedOnce = true;
          const postData = route.request().postData();
          const headers = route.request().headers();
          await fetch('http://127.0.0.1:4173/api/sync/push', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: headers['cookie'] || '',
              'x-csrf-token': headers['x-csrf-token'] || '',
            },
            body: postData,
          });
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      // Reconnect Worker1 -> triggers sync -> hits aborted ACK -> queues RETRY_WAIT
      await contextWorker.setOffline(false);
      await expect(pageWorker.getByTestId('connectivity-badge')).toContainText('Online (Server Verified)');

      // Trigger manual retry of any RETRY_WAIT operations and click Sync Now to replay with same operationId
      await pageWorker.waitForTimeout(300);
      const retryButtons = pageWorker.getByRole('button', { name: 'Retry' });
      while ((await retryButtons.count()) > 0) {
        await retryButtons.first().click();
        await pageWorker.waitForTimeout(100);
      }
      await pageWorker.getByTestId('sync-now-button').click();

      // Verify Worker1 converges cleanly to 0 Pending Changes, Server v3, and only 1 copy of the note!
      await expect(pageWorker.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      await expect(pageWorker.getByTestId('detail-server-version')).toContainText('v3');
      await expect(pageWorker.getByText('E2E offline seal check OK')).toHaveCount(1);

      // 5. Supervisor pulls changes -> sees IN_PROGRESS, v3, and Worker1's note
      await pageSup.getByTestId('sync-now-button').click();
      await expect(pageSup.getByTestId('detail-business-status')).toContainText('IN_PROGRESS');
      await expect(pageSup.getByTestId('detail-server-version')).toContainText('v3');
      await expect(pageSup.getByText('E2E offline seal check OK')).toBeVisible();

      // 6. Disjoint field-history auto-merge: Worker1 goes offline at v3 (IN_PROGRESS, MEDIUM),
      // Supervisor changes priority online to CRITICAL (v3 -> v4), while Worker1 completes job offline
      // (stale baseVersion 3, disjoint field 'status'). On reconnect, server auto-merges to v5!
      await contextWorker.setOffline(true);
      await pageSup.getByLabel('Priority:').selectOption('CRITICAL');
      await expect(pageSup.getByTestId('detail-server-version')).toContainText('v4');

      await pageWorker.getByRole('button', { name: /Complete Inspection/i }).click();
      await contextWorker.setOffline(false);
      await expect(pageWorker.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      await expect(pageWorker.getByTestId('detail-server-version')).toContainText('v5');
      await expect(pageWorker.getByTestId('detail-business-status')).toContainText('COMPLETED');

      await pageSup.getByTestId('sync-now-button').click();
      await expect(pageSup.getByTestId('detail-business-status')).toContainText('COMPLETED');
      await expect(pageSup.getByTestId('detail-server-version')).toContainText('v5');

      // 7. Competing same-field conflict -> Supervisor ConflictPanel resolution -> Worker convergence:
      // Create a second isolated job so both Supervisor and Worker1 edit status concurrently.
      const conflictJobTitle = `E2E Conflict Resolution ${Date.now()}`;
      const supLogin3 = await request.post('http://127.0.0.1:4000/api/auth/login', {
        data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
      });
      const { csrfToken: supCsrf3 } = await supLogin3.json();
      const job2Res = await request.post('http://127.0.0.1:4000/api/jobs', {
        headers: { 'X-CSRF-Token': supCsrf3 },
        data: {
          title: conflictJobTitle,
          description: 'Phase 6 same-field conflict E2E job',
          equipmentId: 'EQ-E2E-6',
          location: 'Test Bay 6',
          priority: 'MEDIUM',
        },
      });
      expect(job2Res.status()).toBe(201);
      const { job: job2 } = await job2Res.json();

      const assignJob2Res = await request.patch(`http://127.0.0.1:4000/api/jobs/${job2.id}/assign`, {
        headers: { 'X-CSRF-Token': supCsrf3 },
        data: { expectedVersion: 1, assigneeIds: [worker1User.id] },
      });
      expect(assignJob2Res.status()).toBe(200);

      // Both clients sync to pull job2 at v2 (ASSIGNED)
      await pageWorker.getByTestId('sync-now-button').click();
      await expect(pageWorker.getByTestId(`job-card-${job2.id}`)).toBeVisible();
      await pageWorker.getByTestId(`job-card-${job2.id}`).click();

      await pageSup.getByTestId('sync-now-button').click();
      await expect(pageSup.getByTestId(`job-card-${job2.id}`)).toBeVisible();
      await pageSup.getByTestId(`job-card-${job2.id}`).click();

      // Worker1 goes offline; Supervisor moves job2 to IN_PROGRESS (v2 -> v3); Worker1 moves job2 to IN_PROGRESS offline (stale v2)
      await contextWorker.setOffline(true);
      await pageSup.getByRole('button', { name: /Start Inspection/i }).click();
      await expect(pageSup.getByTestId('detail-server-version')).toContainText('v3');

      await pageWorker.getByRole('button', { name: /Start Inspection/i }).click();
      await contextWorker.setOffline(false);
      await expect(pageWorker.getByTestId('detail-sync-status')).toContainText('CONFLICT_DETECTED');
      await expect(pageWorker.getByTestId('operation-queue-list')).toContainText('CONFLICT');

      // Supervisor refreshes ConflictPanel, inspects three-way comparison for job2, and resolves via Manual Override -> COMPLETED + CRITICAL
      await pageSup.getByTestId('refresh-conflicts-btn').click();
      const conflictPanel = pageSup.getByTestId('conflict-review-panel');
      const job2ConflictCard = conflictPanel.locator(`[data-entity-id="${job2.id}"]`);
      await expect(job2ConflictCard).toContainText('STATE_TRANSITION_CONFLICT');
      await job2ConflictCard.getByLabel('Override Status').selectOption('COMPLETED');
      await job2ConflictCard.getByLabel('Override Priority').selectOption('CRITICAL');
      await job2ConflictCard.getByRole('button', { name: 'Manual Override' }).click();

      await expect(pageSup.getByTestId('conflict-action-success')).toContainText('MANUAL_OVERRIDE');
      await expect(pageSup.getByTestId('detail-business-status')).toContainText('COMPLETED');
      await expect(pageSup.getByTestId('detail-server-version')).toContainText('v4');

      // Worker1 syncs -> pulls resolution & canonical snapshot -> CONFLICT closes to ACKNOWLEDGED (0 Pending Changes, v4 COMPLETED)
      await pageWorker.getByTestId('sync-now-button').click();
      await expect(pageWorker.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      await expect(pageWorker.getByTestId('detail-server-version')).toContainText('v4');
      await expect(pageWorker.getByTestId('detail-business-status')).toContainText('COMPLETED');
    } finally {
      await contextWorker.close();
      await contextSup.close();
    }
  });
});
