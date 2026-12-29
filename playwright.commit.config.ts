//////////////////////////////////////////////////////////////////////////
//Desc:  在专用本地静态服务上运行断言三维模型加载、量测、材质、主题及相机同步的浏览器回归用例。
import {defineConfig, devices} from '@playwright/test';
import path from 'node:path';

const chromeExecutablePath = process.env.SWZ_CHROME_EXE || path.join(
  process.env.ProgramFiles ?? 'C:\\Program Files',
  'Google',
  'Chrome',
  'Application',
  'chrome.exe',
);

// 多个测试任务需要各自启动对应版本的查看器服务，避免端口冲突或误用其他构建。
const port = process.env.SWZ_COMMIT_TEST_PORT || '5960';
const url = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['*.spec.mjs'],
  timeout: 90_000,
  workers: 1,
  forbidOnly: true,
  use: {
    ...devices['Desktop Chrome'],
    baseURL: url,
    viewport: {width: 1280, height: 800},
    screen: {width: 1280, height: 800},
    devicePixelRatio: 1,
    screenshot: 'off',
    trace: 'off',
    video: 'off',
    launchOptions: {
      executablePath: chromeExecutablePath,
    },
  },
  webServer: {
    command: 'node tools/dev-server.mjs',
    env: {...process.env, PORT: port},
    url: `${url}/3d/website/index.html`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
  outputDir: 'target/commit-tests',
});
