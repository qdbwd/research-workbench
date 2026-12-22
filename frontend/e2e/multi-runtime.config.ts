import { defineConfig } from '@playwright/test';
import shared from '../playwright.config';
import { randomUUID } from 'node:crypto';

process.env.EXEC52_FIXTURE_FILE ??= '/tmp/exec52-' + randomUUID() + '.json';

export default defineConfig({
  ...shared,
  testDir: '.',
  testMatch: 'multi-runtime-experiments.spec.ts',
  webServer: (Array.isArray(shared.webServer) ? shared.webServer : [shared.webServer!]).map(
    (server) => ({
      ...server,
      cwd: '/workspace/frontend',
      ...(server.url?.endsWith('8001/api/health')
        ? {
            command:
              'cd /workspace && exec /workspace/.venv/bin/python frontend/e2e/multi_runtime_server.py',
          }
        : {}),
    }),
  ),
});
