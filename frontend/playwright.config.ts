import { defineConfig } from '@playwright/test';

// 启用运维专题时，另一个端口运行独立的受保护实例，共用串行浏览器 worker。
const operations = process.env.KNOWLEDGEOPS_TEST_OPERATIONS === '1';
if (operations) process.env.BROWSER_TEST_PASSWORD ??= crypto.randomUUID();

// 两个进程都在本项目开发容器内。API 使用 knowledgeops_test 的随机 schema。
export default defineConfig({
  testDir: './tests',
  workers: 1,
  retries: 0,
  timeout: 30000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  reporter: [
    ['list'],
    [
      'json',
      {
        outputFile:
          process.env.KNOWLEDGEOPS_BROWSER_REPORT ??
          '../artifacts/verification/browser-results.json',
      },
    ],
  ],
  webServer: [
    ...(operations
      ? [
          {
            command: 'cd /workspace && exec /workspace/.venv/bin/python tests/browser_server.py',
            env: { BROWSER_TEST_MODE: 'protected' },
            url: 'http://127.0.0.1:8002/api/health',
            timeout: 120000,
            gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 15000 },
          },
          {
            command:
              'API_PROXY_TARGET=http://127.0.0.1:8002 exec node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4174 --strictPort',
            url: 'http://127.0.0.1:4174',
            timeout: 30000,
            gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 5000 },
          },
        ]
      : []),
    {
      env: { BROWSER_TEST_MODE: operations ? 'operations' : 'default' },
      command: 'cd /workspace && exec /workspace/.venv/bin/python tests/browser_server.py',
      url: 'http://127.0.0.1:8001/api/health',
      reuseExistingServer: false,
      // Windows 源码挂载下冷导入并初始化隔离数据库，预留启动时间而非放宽断言。
      timeout: 120000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 },
    },
    {
      command: 'API_PROXY_TARGET=http://127.0.0.1:8001 npm run dev -- --port 4173',
      url: 'http://127.0.0.1:4173',
      reuseExistingServer: false,
      timeout: 30000,
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
    },
  ],
});
