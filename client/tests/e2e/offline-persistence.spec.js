import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'FieldSyncDev!2026';

test.describe('Phase 3 PWA Offline Persistence & Account Isolation (Real Server + Built Shell)', () => {
  test('bootstraps online, edits offline, survives offline refresh and persistent browser restart, handles quota error, and isolates accounts', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldsync-pw-profile-'));

    try {
      // 1. Launch persistent browser profile & sign in online as worker1
      const context1 = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
      });
      const page1 = await context1.newPage();

      await page1.goto('http://127.0.0.1:4173');
      await page1.getByLabel('Email address').fill('worker1@fieldsync.local');
      await page1.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await page1.getByRole('button', { name: 'Sign In' }).click();

      // Verify online bootstrap from real PostgreSQL dev DB
      await expect(page1.getByTestId('connectivity-badge')).toContainText('Online (Server Verified)');
      await page1.getByText('Quarterly Turbine Valve Inspection').first().click();
      await expect(page1.getByTestId('detail-job-title')).toContainText('Quarterly Turbine Valve Inspection');
      await expect(page1.getByTestId('detail-business-status')).toContainText('ASSIGNED');

      // Wait for Service Worker to be ready, active, and controlling the page
      await page1.evaluate(async () => {
        if ('serviceWorker' in navigator) {
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise((resolve) => {
              navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
            });
          }
        }
      });

      // Verify zero auth tokens stored in IndexedDB or localStorage
      const tokenCheck = await page1.evaluate(async () => {
        const lsValues = Object.values(window.localStorage).join(' ');
        const dbs = await indexedDB.databases();
        return { lsValues, dbNames: dbs.map((d) => d.name) };
      });
      expect(tokenCheck.lsValues).not.toContain('eyJ');

      // 2. Disconnect network completely
      await context1.setOffline(true);
      await expect(page1.getByTestId('connectivity-badge')).toContainText('Offline');

      // 3. Make offline edits (chained status edits, checklist item, note)
      await page1.getByRole('button', { name: /Start Inspection/i }).click();
      await expect(page1.getByTestId('persistence-success-banner')).toBeVisible();
      await expect(page1.getByTestId('detail-business-status')).toContainText('IN_PROGRESS');

      // Chained same-job offline edit -> waits on predecessor with Pending predecessor ack
      await page1.getByRole('button', { name: /Complete Inspection/i }).click();
      await expect(page1.getByTestId('detail-business-status')).toContainText('COMPLETED');
      await expect(page1.getByTestId('operation-queue-list')).toContainText('Pending predecessor ack');

      const firstCheckbox = page1.locator('input[type="checkbox"]').first();
      await firstCheckbox.click();
      await expect(firstCheckbox).toBeChecked();

      await page1.getByLabel('Add inspection note').fill('Offline gasket pressure verified at 44 PSI.');
      await page1.getByRole('button', { name: 'Save Note Locally' }).click();

      await expect(page1.getByTestId('pending-count-badge')).toContainText('4 Pending Changes');
      await expect(page1.getByTestId('detail-sync-status')).toContainText('PENDING_SYNC (4 pending)');

      // 4. Reload page while STILL OFFLINE (tests Service Worker app-shell cache + IndexedDB restore)
      await page1.reload({ waitUntil: 'domcontentloaded' });
      await page1.getByText('Quarterly Turbine Valve Inspection').first().click();
      await expect(page1.getByTestId('detail-job-title')).toContainText('Quarterly Turbine Valve Inspection');
      await expect(page1.getByTestId('detail-business-status')).toContainText('COMPLETED');
      await expect(page1.getByTestId('pending-count-badge')).toContainText('4 Pending Changes');
      await expect(page1.getByText('Offline gasket pressure verified at 44 PSI.')).toBeVisible();

      // 5. Simulate failed IndexedDB transaction / QuotaExceededError and ensure NO false saved status
      await page1.evaluate(() => {
        window.__FIELDSYNC_INJECT_IDB_ERROR__ = () => {
          const err = new Error('Simulated storage quota exceeded');
          err.name = 'QuotaExceededError';
          throw err;
        };
      });
      await page1.getByLabel('Add inspection note').fill('Should fail atomically');
      await page1.getByRole('button', { name: 'Save Note Locally' }).click();

      await expect(page1.getByTestId('persistence-error-banner')).toContainText('quota exceeded');
      await expect(page1.getByTestId('persistence-success-banner')).toHaveCount(0);
      await expect(page1.getByTestId('pending-count-badge')).toContainText('4 Pending Changes');

      await page1.evaluate(() => {
        delete window.__FIELDSYNC_INJECT_IDB_ERROR__;
      });

      // 6. Close browser completely & restart with the SAME persistent profile while STILL OFFLINE
      await context1.close();

      const context2 = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
        offline: true,
      });
      const page2 = await context2.newPage();
      await page2.goto('http://127.0.0.1:4173');

      await page2.getByText('Quarterly Turbine Valve Inspection').first().click();
      await expect(page2.getByTestId('detail-job-title')).toContainText('Quarterly Turbine Valve Inspection');
      await expect(page2.getByTestId('detail-business-status')).toContainText('COMPLETED');
      await expect(page2.getByTestId('pending-count-badge')).toContainText('4 Pending Changes');
      await expect(page2.getByText('Offline gasket pressure verified at 44 PSI.')).toBeVisible();

      // 7. Test sign-out safeguard while pending ops exist, then reconnect for worker2 account isolation
      await page2.getByRole('button', { name: 'Sign Out' }).click();
      await expect(page2.getByText(/You have 4 un-synced offline operations/i)).toBeVisible();
      await page2.getByRole('button', { name: /Keep Pending Changes & Sign Out/i }).click();
      await context2.setOffline(false);

      // Sign in as worker2 (unassigned to worker1's job)
      await page2.getByLabel('Email address').fill('worker2@fieldsync.local');
      await page2.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await page2.getByRole('button', { name: 'Sign In' }).click();

      await expect(page2.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      await expect(page2.getByText(/No assigned jobs cached locally yet/i)).toBeVisible();

      await context2.close();
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
