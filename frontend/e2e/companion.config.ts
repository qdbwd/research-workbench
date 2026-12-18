import { defineConfig } from '@playwright/test';
import shared from '../playwright.config';

// Shared runner, isolated production FastAPI (real capacity profile), ordinary Vite UI.
export default defineConfig({
  ...shared,
  testDir: '.',
  testMatch: 'companion-workbench.spec.ts',
  webServer: (Array.isArray(shared.webServer) ? shared.webServer : [shared.webServer!]).map(
    (server) => ({
      ...server,
      cwd: '/workspace/frontend',
      ...(server.url?.endsWith('8001/api/health')
        ? {
            command:
              'cd /workspace && exec /workspace/.venv/bin/python frontend/e2e/companion_server.py',
          }
        : {}),
    }),
  ),
});
