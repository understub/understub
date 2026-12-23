import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: 'shop.spec.js',
  use: { baseURL: 'http://localhost:4020' },
  webServer: [
    { command: 'npx understub start', url: 'http://127.0.0.1:4010/__understub/status' },
    { command: 'node site.js', url: 'http://localhost:4020' },
  ],
});
