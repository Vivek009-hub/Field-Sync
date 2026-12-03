import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45000,
  retries: 0,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node ../server/src/server.js',
      url: 'http://127.0.0.1:4000/api/ready',
      reuseExistingServer: !process.env.CI,
      timeout: 20000,
      env: {
        LOGIN_RATE_LIMIT_MAX: '200',
      },
    },
    {
      command: 'npx vite preview --host 127.0.0.1 --port 4173',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 20000,
    },
  ],
});
