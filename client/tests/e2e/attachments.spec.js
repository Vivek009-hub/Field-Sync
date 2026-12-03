import { expect, test } from '@playwright/test';

const DEV_SEED_PASSWORD = process.env.DEV_SEED_PASSWORD || 'FieldSyncDev!2026';

test.describe('Phase 7 Full-Stack Offline Attachment Capture & Reliable Upload E2E', () => {
  test('captures attachment offline, survives reload, recovers from lost finalize response, and makes verified file downloadable by Supervisor', async ({
    browser,
    request,
  }) => {
    // 1. Seed isolated assigned job via Supervisor API
    const supLogin = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    expect(supLogin.status()).toBe(200);
    const { csrfToken: supCsrf } = await supLogin.json();

    const uniqueTitle = `E2E Attachment Job ${Date.now()}`;
    const createRes = await request.post('http://127.0.0.1:4000/api/jobs', {
      headers: { 'X-CSRF-Token': supCsrf },
      data: {
        title: uniqueTitle,
        description: 'Phase 7 offline attachment verification job',
        equipmentId: 'EQ-ATT-7',
        location: 'Plant Bay 7',
        priority: 'HIGH',
      },
    });
    expect(createRes.status()).toBe(201);
    const { job: createdJob } = await createRes.json();

    const w1Login = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'worker1@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    const { user: worker1User } = await w1Login.json();

    const supLogin2 = await request.post('http://127.0.0.1:4000/api/auth/login', {
      data: { email: 'supervisor@fieldsync.local', password: DEV_SEED_PASSWORD },
    });
    const { csrfToken: supCsrf2 } = await supLogin2.json();
    const assignRes = await request.patch(`http://127.0.0.1:4000/api/jobs/${createdJob.id}/assign`, {
      headers: { 'X-CSRF-Token': supCsrf2 },
      data: { expectedVersion: 1, assigneeIds: [worker1User.id] },
    });
    expect(assignRes.status()).toBe(200);

    const contextWorker = await browser.newContext();
    const contextSup = await browser.newContext();
    const pageWorker = await contextWorker.newPage();
    const pageSup = await contextSup.newPage();

    try {
      // 2. Worker1 logs in online and selects the job
      await pageWorker.goto('http://127.0.0.1:4173');
      await pageWorker.getByLabel('Email address').fill('worker1@fieldsync.local');
      await pageWorker.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageWorker.getByRole('button', { name: 'Sign In' }).click();
      await expect(pageWorker.getByTestId(`job-card-${createdJob.id}`)).toBeVisible();
      await pageWorker.getByTestId(`job-card-${createdJob.id}`).click();
      await expect(pageWorker.getByTestId('detail-job-title')).toContainText(uniqueTitle);

      // 3. Go offline and capture a real PNG attachment
      await contextWorker.setOffline(true);
      await expect(pageWorker.getByTestId('connectivity-badge')).toContainText('Offline');

      const pngBuffer = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('PLAYWRIGHT_E2E_VALVE_PHOTO_7'),
      ]);

      await pageWorker.getByTestId('attachment-file-input').setInputFiles({
        name: 'valve-check.png',
        mimeType: 'image/png',
        buffer: pngBuffer,
      });

      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('valve-check.png');
      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('PENDING');

      // Reload offline to verify Blob + metadata survive page refresh
      await pageWorker.reload();
      await pageWorker.getByTestId(`job-card-${createdJob.id}`).click();
      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('valve-check.png');
      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('PENDING');

      // 4. Intercept first finalize response (lost response simulation) after forwarding to Express
      let droppedOnce = false;
      await pageWorker.route('**/api/attachments/*/finalize', async (route) => {
        if (!droppedOnce) {
          droppedOnce = true;
          const headers = route.request().headers();
          await fetch(route.request().url(), {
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

      // Reconnect -> upload succeeds, finalize commits on server but response aborts -> RETRY_WAIT
      await contextWorker.setOffline(false);
      await expect(pageWorker.getByTestId('connectivity-badge')).toContainText('Online (Server Verified)');
      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('RETRY_WAIT');

      // Manual Retry Upload recovers via GET /status -> discovers VERIFIED -> UPLOADED
      await pageWorker.getByRole('button', { name: 'Retry Upload' }).click();
      await expect(pageWorker.getByTestId('local-attachment-list')).toContainText('UPLOADED');
      await expect(pageWorker.getByTestId('server-attachment-list')).toContainText('valve-check.png');

      // 5. Supervisor signs in, selects job, sees Verified Server Attachment & downloads exact bytes
      await pageSup.goto('http://127.0.0.1:4173');
      await pageSup.getByLabel('Email address').fill('supervisor@fieldsync.local');
      await pageSup.getByLabel('Password').fill(DEV_SEED_PASSWORD);
      await pageSup.getByRole('button', { name: 'Sign In' }).click();
      await expect(pageSup.getByTestId(`job-card-${createdJob.id}`)).toBeVisible();
      await pageSup.getByTestId(`job-card-${createdJob.id}`).click();

      const downloadLink = pageSup
        .getByTestId('server-attachment-list')
        .getByRole('link', { name: /Download Verified File/i });
      await expect(downloadLink).toBeVisible();
      const href = await downloadLink.getAttribute('href');
      const dlRes = await pageSup.request.get(`http://127.0.0.1:4173${href}`);
      expect(dlRes.status()).toBe(200);
      expect(Buffer.compare(await dlRes.body(), pngBuffer)).toBe(0);
    } finally {
      await contextWorker.close();
      await contextSup.close();
    }
  });
});
