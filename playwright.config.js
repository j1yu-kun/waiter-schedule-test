const { defineConfig } = require('@playwright/test');

const port = Number(process.env.PLAYWRIGHT_PORT || 4173);
const baseURL = 'http://127.0.0.1:' + port;

module.exports = defineConfig({
  testDir: './tests',
  testMatch: '**/portal.spec.js',
  reporter: 'dot',
  timeout: 30_000,
  use: {
    baseURL,
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
    serviceWorkers: 'block',
    timezoneId: 'Asia/Bishkek',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  webServer: {
    command: 'node tools/serve.mjs ' + port,
    url: baseURL,
    reuseExistingServer: false,
  },
});
