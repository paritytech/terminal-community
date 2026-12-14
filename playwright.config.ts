import { defineConfig, devices } from '@playwright/test';
import type { HostRuntime } from './e2e/host/protocol';

export default defineConfig<object, { hostRuntime: HostRuntime }>({
  testDir: './e2e',
  // Every test gets its own test host (e2e/host): host state, storage and
  // payments are per page, and no chain is involved, so tests run in parallel.
  fullyParallel: true,
  workers: process.env.CI ? 2 : undefined,
  timeout: 120_000, // generous: the first hit on a route waits for next dev to compile it
  expect: {
    timeout: 30_000,
  },
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],

  use: {
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'on-first-retry',
  },

  // The same specs on every wire the Terminal meets: codec 1 (host-api 0.12,
  // the release phones and Desktop), TrUAPI injected (the Rust core phone
  // hosts) and TrUAPI as a web host (dot.li).
  projects: [
    {
      name: 'codec1',
      use: { ...devices['Desktop Chrome'], hostRuntime: 'codec1' },
    },
    {
      name: 'truapi',
      use: { ...devices['Desktop Chrome'], hostRuntime: 'truapi' },
    },
    // TrUAPI as a web host serves it (dot.li): nothing injected into the
    // frame, which asks with `truapi-ready` and gets a MessagePort back.
    {
      name: 'truapi-web',
      use: { ...devices['Desktop Chrome'], hostRuntime: 'truapi-web' },
    },
  ],

  webServer: {
    // The scanner's wasm is a build artifact (git-ignored); `next dev` alone
    // does not run the `predev` hook that stages it.
    command: 'node scripts/copy-zxing-wasm.mjs && npx next dev --port 5199',
    url: 'http://localhost:5199',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000, // Next.js cold compile can be slow in CI
  },
});
