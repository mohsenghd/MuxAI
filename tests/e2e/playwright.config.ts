// End-to-end configuration. Owner: ATLAS.
// Runs against an already started stack (scripts/start.ps1) using an installed browser channel;
// no browser is ever downloaded.
//   E2E_BASE_URL         web origin   (default http://localhost:3000)
//   E2E_API_URL          API origin   (default http://localhost:4000)
//   E2E_BROWSER_CHANNEL  chrome | msedge (default chrome)
import { defineConfig } from '@playwright/test';

export type UiLocale = 'fa' | 'en';
export interface Options {
  uiLocale: UiLocale;
}

const channel = process.env.E2E_BROWSER_CHANNEL ?? 'chrome';
const viewports = {
  desktop: { viewport: { width: 1440, height: 900 } },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

export default defineConfig<Options>({
  testDir: './specs',
  outputDir: './test-results',
  // Little free RAM on the reference machine: one browser at a time.
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list'], ['html', { outputFolder: './playwright-report', open: 'never' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    channel,
    // Passwords, keys and invitation tokens pass through these pages: no traces and no automatic
    // images. The specs take the screenshots that are safe to keep.
    screenshot: 'off',
    trace: 'off',
  },
  projects: [
    // API-level acceptance checks: once, not per viewport and language.
    { name: 'startup', testMatch: 'startup/**/*.spec.ts' },
    ...(['desktop', 'mobile'] as const).flatMap((size) =>
      (['fa', 'en'] as const).map((uiLocale) => ({
        name: `${size}-${uiLocale}`,
        // The Supply specs need their own stack and widths: playwright.supply.config.ts.
        testIgnore: ['startup/**', 'supply/**'],
        use: { ...viewports[size], uiLocale, locale: uiLocale === 'fa' ? 'fa-IR' : 'en-US' },
      })),
    ),
  ],
});
