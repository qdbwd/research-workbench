import { defineConfig } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import shared from '../playwright.config';

process.env.EXEC54_FIXTURE_FILE ??= '/tmp/exec54-' + randomUUID() + '.json';
export default defineConfig({
  ...shared,
  testDir: '.',
  testMatch: 'coding-bridge.spec.ts',
  timeout: 160000,
  expect: { timeout: 15000 },
  // 配对明文绝不能出现在失败截图或 trace。
  use: { ...shared.use, trace: 'off', screenshot: 'off', video: 'off' },
  webServer: (Array.isArray(shared.webServer) ? shared.webServer : [shared.webServer!]).map(
    (server) => ({
      ...server,
      cwd: '/workspace/frontend',
      ...(server.url?.endsWith('8001/api/health')
        ? {
            command:
              'cd /workspace && exec /workspace/.venv/bin/python frontend/e2e/coding_bridge_server.py',
          }
        : {}),
    }),
  ),
});
