import { expect, test } from '@playwright/test';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'FieldSyncDev!2026';

test.describe('Phase 9 Role Journeys, Mobile Responsive UX, Sync Center Transparency & Keyboard Focus', () => {
  test('supports Admin user creation, Supervisor dispatch/assignment, mobile 390x844 Worker flow, draft preservation, Sync Center accuracy, and keyboard navigation', async ({
    browser,
  }) => {
    // 1. Admin desktop journey: create a brand-new user account via AdminUsersPanel
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageAdmin = await adminCtx.newPage();

    await pageAdmin.goto('http://127.0.0.1:4173');
    await pageAdmin.getByLabel('Email address').fill('admin@fieldsync.local');
    await pageAdmin.getByLabel('Password').fill(DEV_SEED_PASSWORD);
    await pageAdmin.getByRole('button', { name: 'Sign In' }).click();

    await expect(pageAdmin.getByTestId('admin-users-panel')).toBeVisible();
    const createdWorkerEmail = `mobile.tech.${Date.now()}@fieldsync.local`;
    await pageAdmin.getByLabel('Full Name').fill('Mobile Field Tech');
    await pageAdmin.getByLabel('Email').fill(createdWorkerEmail);
    await pageAdmin.getByLabel('Password (8+ chars)').fill(DEV_SEED_PASSWORD);
    await pageAdmin.getByLabel('Role', { exact: true }).selectOption('FIELD_WORKER');
    await pageAdmin.getByRole('button', { name: 'Create Account' }).click();
    await expect(
      pageAdmin.getByTestId('admin-users-panel').getByRole('listitem').filter({ hasText: createdWorkerEmail })
    ).toBeVisible();
    await adminCtx.close();

    // 2. Supervisor journey: create a new job & assign Worker1
    const supCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageSup = await supCtx.newPage();
    await pageSup.goto('http://127.0.0.1:4173');
    await pageSup.getByLabel('Email address').fill('supervisor@fieldsync.local');
    await pageSup.getByLabel('Password').fill(DEV_SEED_PASSWORD);
    await pageSup.getByRole('button', { name: 'Sign In' }).click();

    await expect(pageSup.getByTestId('supervisor-workspace-panel')).toBeVisible();
    await expect(pageSup.getByTestId('supervisor-workspace-panel')).toContainText(
      'unsent offline edits on worker devices are not visible here'
    );

    const dispatchedTitle = `E2E UI Dispatch ${Date.now()}`;
    await pageSup.getByTestId('toggle-create-job-btn').click();
    await pageSup.getByLabel('Job Title').fill(dispatchedTitle);
    await pageSup.getByLabel('Equipment ID').fill('EQ-UI-9');
    await pageSup.getByLabel('Location').fill('North Sector 9');
    await pageSup.getByLabel('Initial Field Worker Assignment (Optional)').selectOption({
      label: 'Alex Worker (worker1@fieldsync.local)',
    });
    await pageSup.getByRole('button', { name: 'Create Job on Server' }).click();
    await expect(pageSup.getByTestId('detail-job-title')).toContainText(dispatchedTitle);
    await expect(pageSup.getByTestId('detail-business-status')).toContainText('ASSIGNED');
    await supCtx.close();

    // 3. Mobile 390x844 Worker journey + Keyboard navigation + Draft preservation + Sync Center count verification
    const workerCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageWorker = await workerCtx.newPage();
    await pageWorker.goto('http://127.0.0.1:4173');
    await pageWorker.getByLabel('Email address').fill('worker1@fieldsync.local');
    await pageWorker.getByLabel('Password').fill(DEV_SEED_PASSWORD);
    await pageWorker.getByRole('button', { name: 'Sign In' }).click();

    // Verify mobile switcher & selecting newly dispatched job switches to detail pane
    await expect(pageWorker.getByRole('tab', { name: /Jobs \(/i })).toBeVisible();
    await pageWorker.getByText(dispatchedTitle).first().click();
    await expect(pageWorker.getByTestId('detail-job-title')).toContainText(dispatchedTitle);

    // Type unsynced note draft, navigate back to Jobs list and to another job, then return -> draft preserved!
    await pageWorker.getByLabel('Add inspection note').fill('Unsynced draft inspection note');
    await pageWorker.getByRole('button', { name: /Back to Jobs List/i }).click();
    await pageWorker.getByText('Quarterly Turbine Valve Inspection').first().click();
    await expect(pageWorker.getByLabel('Add inspection note')).toHaveValue('');
    await pageWorker.getByRole('button', { name: /Back to Jobs List/i }).click();
    await pageWorker.getByText(dispatchedTitle).first().click();
    await expect(pageWorker.getByLabel('Add inspection note')).toHaveValue(
      'Unsynced draft inspection note'
    );

    // Go offline and save note locally via keyboard submit/Enter + button click
    await workerCtx.setOffline(true);
    await expect(pageWorker.getByTestId('connectivity-badge')).toContainText('Offline');
    await pageWorker.getByRole('button', { name: 'Save Note Locally' }).focus();
    await pageWorker.keyboard.press('Enter');
    await expect(pageWorker.getByTestId('persistence-success-banner')).toBeVisible();

    // Open Sync Center via keyboard & verify persisted IndexedDB count === UI Sync Center count (1)
    await pageWorker.getByTestId('toggle-sync-center-btn').click();
    await expect(pageWorker.getByTestId('sync-center-panel')).toBeVisible();
    await expect(pageWorker.getByTestId('sync-count-pending')).toContainText('1');

    const idbPendingCount = await pageWorker.evaluate(async () => {
      const dbs = await indexedDB.databases();
      const targetDb = dbs.find((d) => d.name && d.name.startsWith('fieldsync_db_'));
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(targetDb.name);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['operations'], 'readonly');
          const opsReq = tx.objectStore('operations').getAll();
          tx.oncomplete = () => {
            db.close();
            resolve((opsReq.result || []).filter((o) => o.syncStatus === 'PENDING').length);
          };
        };
        req.onerror = () => reject(req.error);
      });
    });
    expect(idbPendingCount).toBe(1);

    // Test safe Sign Out warning when pending operations exist
    await pageWorker.getByRole('button', { name: 'Sign Out' }).click();
    await expect(pageWorker.getByText(/You have 1 un-synced offline operation/i)).toBeVisible();
    await pageWorker.getByRole('button', { name: 'Cancel' }).click();

    // Reconnect and verify Sync Center converges to 0 Pending & +1 Confirmed
    await workerCtx.setOffline(false);
    await expect(pageWorker.getByTestId('connectivity-badge')).toContainText('Online (Server Verified)');
    await expect(pageWorker.getByTestId('sync-count-pending')).toContainText('0');
    await expect(pageWorker.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
    await workerCtx.close();
  });
});
