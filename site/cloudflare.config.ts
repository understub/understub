import { defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'understub-site',
    compatibilityDate: '2026-12-01',
    domains: ['understub.com', 'www.understub.com'],
  },
});
