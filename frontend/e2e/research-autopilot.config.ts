import { defineConfig } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import shared from '../playwright.config';
if (process.env.KNOWLEDGEOPS_TEST_OPERATIONS === '1')
  throw new Error('请单独运行计划与持续推进验收');
process.env.EXEC59_FIXTURE_FILE ??= '/tmp/exec59-' + randomUUID() + '.json';
const flags = Object.fromEntries(
  [
    'MODEL_CALLS_ENABLED',
    'BROWSER_ENABLED',
    'BROWSER_LOCAL_ATTACH_ENABLED',
    'CODING_BRIDGE_ENABLED',
    'EXTERNAL_MCP_ENABLED',
    'EXTERNAL_DOWNLOADS_ENABLED',
    'SANDBOX_PROVISIONER_ENABLED',
  ].map((k) => [k, 'false']),
);
export default defineConfig({
  ...shared,
  testDir: '.',
  testMatch: 'research-autopilot.spec.ts',
  workers: 1,
  timeout: 160000,
  expect: { timeout: 10000 },
  reporter: [
    ['list'],
    ['json', { outputFile: '/workspace/artifacts/verification/current/exec60-playwright.json' }],
  ],
  use: { ...shared.use, trace: 'off', screenshot: 'off', video: 'off' },
  webServer: (Array.isArray(shared.webServer) ? shared.webServer : [shared.webServer!]).map(
    (s) => ({
      ...s,
      cwd: '/workspace/frontend',
      ...(s.url?.endsWith('8001/api/health')
        ? {
            command:
              'cd /workspace && exec /workspace/.venv/bin/python frontend/e2e/research_autopilot_server.py',
            env: { ...s.env, ...flags, RESEARCH_AUTOPILOT_ENABLED: 'true' },
          }
        : {}),
    }),
  ),
});
