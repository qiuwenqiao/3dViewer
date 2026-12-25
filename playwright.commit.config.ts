//////////////////////////////////////////////////////////////////////////
//Desc:  在专用本地静态服务上运行断言三维模型加载、量测、材质、主题及相机同步的浏览器回归用例。
import {defineConfig, devices} from '@playwright/test';
import path from 'node:path';

const chromeExecutablePath = path.join(
  process.env.ProgramFiles ?? 'C:\\Program Files',
  'Google',
  'Chrome',
  'Application',
  'chrome.exe',
);

const url = 'http://127.0.0.1:5960';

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
    env: {...process.env, PORT: '5960'},
    url: `${url}/3d/website/index.html`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
  outputDir: 'target/commit-tests',
});
