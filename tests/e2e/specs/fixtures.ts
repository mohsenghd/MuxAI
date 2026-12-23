import { test as base, expect } from '@playwright/test';
import type { Options, UiLocale } from '../playwright.config.ts';

export const apiUrl = process.env.E2E_API_URL ?? 'http://localhost:4000';

export const test = base.extend<Options>({
  uiLocale: ['fa' as UiLocale, { option: true }],
});
export { expect };
