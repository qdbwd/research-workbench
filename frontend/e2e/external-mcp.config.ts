import { defineConfig } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import shared from '../playwright.config';

// 禁止 Playwright 在失败回执中附带可能含一次性凭证的无障碍树快照。
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
process.env.EXEC56_FIXTURE_FILE ??= '/tmp/exec56-' + randomUUID() + '.json';
if (process.env.KNOWLEDGEOPS_TEST_OPERATIONS === '1') throw new Error('请单独运行外部接入离线验收');
export default defineConfig({
  ...shared,
  testDir: '.',
  testMatch: 'external-mcp.spec.ts',
  timeout: 150000,
  expect: { timeout: 12000 },
  reporter: [
    ['list'],
    ['json', { outputFile: '/workspace/artifacts/verification/current/exec56-browser.json' }],
  ],
  use: {
    ...shared.use,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    permissions: ['clipboard-read', 'clipboard-write'],
  },
  webServer: (Array.isArray(shared.webServer) ? shared.webServer : [shared.webServer!]).map(
    (server) => ({
      ...server,
      cwd: '/workspace/frontend',
      ...(server.url?.endsWith('8001/api/health')
        ? {
            command:
              'cd /workspace && exec /workspace/.venv/bin/python frontend/e2e/external_mcp_server.py',
            env: { ...server.env, EXTERNAL_MCP_ENABLED: 'true', CODING_BRIDGE_ENABLED: 'false' },
          }
        : {}),
    }),
  ),
});
