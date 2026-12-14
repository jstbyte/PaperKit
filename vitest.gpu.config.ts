import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

export default defineConfig({
  test: {
    globals: true,
    include: ['tests/gpu/**/*.gpu.test.ts'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: {
          channel: 'chromium',
          args: [
            '--enable-unsafe-webgpu',
            '--enable-unsafe-swiftshader',
            '--enable-webgl',
          ],
        },
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
});
