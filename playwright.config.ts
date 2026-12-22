import { defineConfig } from '@playwright/test';

const port = process.env.GETSTUDY_TEST_PORT || '3100';
const baseURL = process.env.GETSTUDY_TEST_APP_URL || `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './scripts/e2e',
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    channel: 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
