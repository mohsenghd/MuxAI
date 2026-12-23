// The Supply section, in both languages at 1440 and 375 px. It needs a stack with supply data and
// the synthetic supplier, so it is started by supply-stack.mjs, not by scripts/start.ps1.
// Owner: ATLAS.
import { defineConfig } from '@playwright/test';
import base, { type Options } from './playwright.config.ts';

const sizes = {
  desktop: { viewport: { width: 1440, height: 900 } },
  mobile: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true },
};

export default defineConfig<Options>({
  ...base,
  testDir: './specs/supply',
  outputDir: './test-results/supply',
  timeout: 120_000,
  use: { ...base.use, actionTimeout: 15_000 },
  reporter: [['list']],
  projects: (['desktop', 'mobile'] as const).flatMap((size) =>
    (['fa', 'en'] as const).map((uiLocale) => ({
      name: `${size}-${uiLocale}`,
      use: { ...sizes[size], uiLocale, locale: uiLocale === 'fa' ? 'fa-IR' : 'en-US' },
    })),
  ),
});
