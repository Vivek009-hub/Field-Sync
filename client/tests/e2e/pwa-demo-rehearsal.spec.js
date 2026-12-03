import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'FieldSyncDev!2026';

test.describe('Phase 10 Production PWA Service Worker Update & Two-Device Demo Rehearsal', () => {
  test('verifies Service Worker app-shell caching, SW v1 -> v2 cache cleanup update, offline boot, and full 2-device offline/restart/lost-ACK/conflict/attachment demo rehearsal', async ({
    browser,
    request,
  }) => {
    // 1. Seed isolated demo job via Supervisor API
    const supLogin = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    expect(supLogin.status()).toBe(200);
    const { csrfToken: supCsrf } = await supLogin.json();

    const demoTitle = `Demo Turbine ${Date.now()}`;
    const createRes = await request.post('http://127.0.0.1:4000/api/jobs', {
      headers: { 'X-CSRF-Token': supCsrf },
      data: {
        title: demoTitle,
        description: 'Phase 10 end-to-end demonstration rehearsal',
        equipmentId: 'EQ-DEMO-10',
        location: 'Demo Bay 10',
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

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldsync-p10-demo-'));
    let swUpdateServed = false;

    try {
      const ctxWorker1 = await chromium.launchPersistentContext(userDataDir, { headless: true });
      const pageWorker = await ctxWorker1.newPage();

      // Intercept /service-worker.js?v=2 to test real SW v1 -> v2 cache cleanup & controller update
      await ctxWorker1.route('**/service-worker.js*', async (route) => {
        if (!route.request().url().includes('v=2')) {
          await route.continue();
          return;
        }
        const orig = await route.fetch();
        const text = await orig.text();
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: text.replace('fieldsync-app-shell-v1', 'fieldsync-app-shell-v2'),
        });
      });

      // Sign in Worker 1 online and wait for SW v1 controller
      await pageWorker.goto('http://127.0.0.1:4173');
      await pageWorker.getByLabel('Email address').fill('worker1@fieldsync.local');
      await pageWorker.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageWorker.getByRole('button', { name: 'Sign In' }).click();
      await expect(pageWorker.getByTestId(`job-card-${job.id}`)).toBeVisible();
      await pageWorker.getByTestId(`job-card-${job.id}`).click();

      await pageWorker.evaluate(async () => {
        if ('serviceWorker' in navigator) {
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise((resolve) => {
              navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
            });
          }
        }
      });

      const cachesBeforeUpdate = await pageWorker.evaluate(async () => caches.keys());
      expect(cachesBeforeUpdate).toContain('fieldsync-app-shell-v1');

      // Trigger SW update v1 -> v2 and verify old cache deleted + API excluded
      await pageWorker.evaluate(async () => {
        await navigator.serviceWorker.register('/service-worker.js?v=2');
      });
      await expect
        .poll(async () => pageWorker.evaluate(async () => caches.keys()), { timeout: 6000 })
        .toEqual(['fieldsync-app-shell-v2']);

      const cacheCheckAfterUpdate = await pageWorker.evaluate(async () => {
        const keys = await caches.keys();
        const v2 = await caches.open('fieldsync-app-shell-v2');
        const reqs = await v2.keys();
        return { keys, urls: reqs.map((r) => new URL(r.url).pathname) };
      });
      expect(cacheCheckAfterUpdate.keys).toEqual(['fieldsync-app-shell-v2']);
      expect(cacheCheckAfterUpdate.urls.some((u) => u.startsWith('/api/'))).toBe(false);

      // 2. Two-Device Demo Step A & B: Offline status + note + attachment + persistent restart + lost ACK/finalize
      await ctxWorker1.setOffline(true);
      await pageWorker.getByRole('button', { name: /Start Inspection/i }).click();
      await pageWorker.getByLabel('Add inspection note').fill('Demo inspection reading nominal');
      await pageWorker.getByRole('button', { name: 'Save Note Locally' }).click();

      const pngBuffer = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('PHASE10_DEMO_PHOTO'),
      ]);
      await pageWorker.getByTestId('attachment-file-input').setInputFiles({
        name: 'demo-seal.png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });
      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('demo-seal.png');

      // Reload offline using v2 SW shell, then close persistent browser completely
      await pageWorker.reload({ waitUntil: 'domcontentloaded' });
      await pageWorker.getByTestId(`job-card-${job.id}`).click();
      await expect(pageWorker.getByTestId('detail-business-status')).toContainText('IN_PROGRESS');
      await expect(pageWorker.getByTestId('pending-count-badge')).toContainText('2 Pending Changes');
      await ctxWorker1.close();

      // Reopen persistent Worker 1 browser online, inject lost push ACK & interrupted attachment abort
      const ctxWorkerRestart = await chromium.launchPersistentContext(userDataDir, { headless: true });
      const pageWorkerRestart = await ctxWorkerRestart.newPage();
      let droppedPush = false;
      let droppedUpload = false;

      await ctxWorkerRestart.route('**/api/sync/push', async (route) => {
        if (!droppedPush) {
          droppedPush = true;
          const headers = route.request().headers();
          await fetch('http://127.0.0.1:4173/api/sync/push', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              cookie: headers['cookie'] || '',
              'x-csrf-token': headers['x-csrf-token'] || '',
            },
            body: route.request().postData(),
          });
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      await ctxWorkerRestart.route('**/api/attachments/*/upload', async (route) => {
        if (!droppedUpload) {
          droppedUpload = true;
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      await pageWorkerRestart.goto('http://127.0.0.1:4173');
      await pageWorkerRestart.getByTestId(`job-card-${job.id}`).click();

      // Retry interrupted queue + attachment upload and verify clean convergence to v3 + UPLOADED
      for (let i = 0; i < 4; i += 1) {
        const retryBtns = pageWorkerRestart.getByRole('button', { name: /Retry/i });
        while ((await retryBtns.count()) > 0) {
          await retryBtns.first().click();
          await pageWorkerRestart.waitForTimeout(80);
        }
        await pageWorkerRestart.getByTestId('sync-now-button').click();
        await pageWorkerRestart.waitForTimeout(200);
        const pendingText = await pageWorkerRestart.getByTestId('pending-count-badge').textContent();
        const attText = await pageWorkerRestart.getByTestId('local-attachment-list').textContent();
        if (pendingText?.includes('0 Pending Changes') && attText?.includes('UPLOADED')) break;
      }

      await expect(pageWorkerRestart.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      await expect(pageWorkerRestart.getByTestId('detail-server-version')).toContainText('v3');
      await expect(pageWorkerRestart.getByTestId('local-attachment-list')).toContainText('UPLOADED');

      // 3. Supervisor Device B signs in online, verifies note + attachment, triggers same-field conflict -> resolution -> Worker convergence
      const ctxSup = await browser.newContext();
      const pageSup = await ctxSup.newPage();
      await pageSup.goto('http://127.0.0.1:4173');
      await pageSup.getByLabel('Email address').fill('supervisor@fieldsync.local');
      await pageSup.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageSup.getByRole('button', { name: 'Sign In' }).click();
      await pageSup.getByTestId(`job-card-${job.id}`).click();
      await expect(pageSup.getByTestId('detail-business-status')).toContainText('IN_PROGRESS');
      await expect(pageSup.getByTestId('server-attachment-list')).toContainText('demo-seal.png');

      // Competing same-field status conflict: Worker goes offline at v3, Supervisor completes v3 -> v4, Worker completes offline -> CONFLICT -> Supervisor Accept Server -> Worker converges
      await ctxWorkerRestart.setOffline(true);
      await pageSup.getByRole('button', { name: /Complete Inspection/i }).click();
      await expect(pageSup.getByTestId('detail-server-version')).toContainText('v4');

      await pageWorkerRestart.getByRole('button', { name: /Complete Inspection/i }).click();
      await ctxWorkerRestart.setOffline(false);
      await expect(pageWorkerRestart.getByTestId('detail-sync-status')).toContainText('CONFLICT_DETECTED');

      await pageSup.getByTestId('refresh-conflicts-btn').click();
      const card = pageSup.getByTestId('conflict-review-panel').locator(`[data-entity-id="${job.id}"]`);
      await card.getByRole('button', { name: 'Accept Server' }).click();
      await expect(pageSup.getByTestId('conflict-action-success')).toContainText('ACCEPT_SERVER');

      await pageWorkerRestart.getByTestId('sync-now-button').click();
      await expect(pageWorkerRestart.getByTestId('pending-count-badge')).toContainText('0 Pending Changes');
      await expect(pageWorkerRestart.getByTestId('detail-business-status')).toContainText('COMPLETED');
      await expect(pageWorkerRestart.getByTestId('detail-server-version')).toContainText('v4');

      await ctxSup.close();
      await ctxWorkerRestart.close();
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
