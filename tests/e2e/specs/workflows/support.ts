// Shared helpers of the browser suite (acceptance test K). Owner: ATLAS.
// Labels come from the web app's own message files, so one test reads the same in fa and en.
// Every page is watched for console errors and page errors, and checked for horizontal overflow.
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Locator, Page, TestInfo } from '@playwright/test';
import { apiUrl, expect, test as base } from '../fixtures.ts';
import type { UiLocale } from '../../playwright.config.ts';

export { apiUrl, expect };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

interface Credentials {
  users: Record<string, { password: string | null }>;
}

const credentialsFile =
  process.env.E2E_CREDENTIALS_FILE ??
  path.join(
    root,
    '.local',
    process.env.MUXAI_AGENT
      ? `demo-credentials-${process.env.MUXAI_AGENT}.txt`
      : 'demo-credentials.txt',
  );

export const USERS = {
  operator: 'operator@demo.muxai.test',
  fundedAdmin: 'admin@funded.demo.muxai.test',
  fundedMember: 'member@funded.demo.muxai.test',
  resellerAdmin: 'admin@reseller.demo.muxai.test',
} as const;

export type Translate = (key: string, values?: Record<string, string>) => string;

function translator(locale: UiLocale): Translate {
  const files = new Map<string, unknown>();
  return (key, values = {}) => {
    const [namespace, ...rest] = key.split('.') as [string, ...string[]];
    let node: unknown =
      files.get(namespace) ??
      JSON.parse(
        readFileSync(
          path.join(root, 'apps', 'web', 'messages', locale, `${namespace}.json`),
          'utf8',
        ),
      );
    files.set(namespace, node);
    for (const part of rest) node = (node as Record<string, unknown> | undefined)?.[part];
    if (typeof node !== 'string') throw new Error(`no message "${key}" for ${locale}`);
    return node.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
  };
}

export class Session {
  readonly page: Page;
  /** Console errors a test provokes on purpose ("text (url)"); everything else still fails it. */
  readonly provoked: RegExp[] = [];
  private readonly locale: UiLocale;
  private readonly shots: string;
  private readonly width: number;

  constructor(page: Page, locale: UiLocale, shots: string, width: number) {
    this.page = page;
    this.locale = locale;
    this.shots = shots;
    this.width = width;
  }

  async open(route: string): Promise<void> {
    await this.page.goto(`/${this.locale}${route}`);
    await this.settle();
  }

  /** Waits for the network to be quiet, then checks direction and horizontal overflow. */
  async settle(): Promise<void> {
    await this.page.waitForLoadState('networkidle');
    const layout = await this.page.evaluate(() => ({
      direction: document.documentElement.dir,
      content: document.documentElement.scrollWidth,
      window: window.innerWidth,
    }));
    expect(layout.direction, 'document direction').toBe(this.locale === 'fa' ? 'rtl' : 'ltr');
    expect
      .soft(layout.content, `horizontal overflow on ${this.page.url().split('#')[0]}`)
      .toBeLessThanOrEqual(this.width);
    expect
      .soft(layout.window, 'layout viewport grew beyond the device')
      .toBeLessThanOrEqual(this.width);
  }

  /** `mask` hides anything that must not end up in a committed image (links with tokens). */
  /** One record of a list: a table row on wide screens, a card (list item) on narrow ones. */
  entry(text: string): Locator {
    return this.page.getByRole('row').or(this.page.getByRole('listitem')).filter({ hasText: text });
  }

  async shot(name: string, mask: Locator[] = []): Promise<void> {
    // Sticky headers and dialogs are drawn where the viewport is: start at the top, and keep an
    // image with an open dialog to the viewport.
    await this.page.evaluate(() => window.scrollTo(0, 0));
    const dialog = await this.page.getByRole('dialog').count();
    await this.page.screenshot({
      path: path.join(this.shots, `${name}.png`),
      fullPage: dialog === 0,
      mask,
    });
  }

  async signIn(email: string, t: Translate): Promise<void> {
    const password = (JSON.parse(readFileSync(credentialsFile, 'utf8')) as Credentials).users[email]
      ?.password;
    expect(Boolean(password), `no stored password for ${email}`).toBe(true);
    await this.open('/sign-in');
    await this.page.getByLabel(t('auth.email'), { exact: true }).fill(email);
    await this.page.getByLabel(t('auth.password'), { exact: true }).fill(password as string);
    await this.page.getByRole('button', { name: t('auth.submit'), exact: true }).click();
    await this.page.waitForURL((url) => !url.pathname.endsWith('/sign-in'));
    await this.settle();
  }

  /** GET on the API with this browser session's cookie: exact values the UI rounds. */
  async api<T>(url: string): Promise<T> {
    const response = await this.page.request.get(`${apiUrl}${url}`);
    expect(response.status(), url).toBe(200);
    return ((await response.json()) as { data: T }).data;
  }
}

/** "14.970053000" -> nano-USD. Money is compared as integers only. */
export const nano = (value: string): bigint => BigInt(value.replace('.', ''));

interface Fixtures {
  t: Translate;
  /** A new browser context (own cookies) with this project's viewport and language. */
  newSession: () => Promise<Session>;
}

export const test = base.extend<Fixtures>({
  t: async ({ uiLocale }, use) => use(translator(uiLocale)),
  newSession: async ({ browser, uiLocale }, use, testInfo: TestInfo) => {
    const problems: string[] = [];
    const contexts: Awaited<ReturnType<Browser['newContext']>>[] = [];
    const options = testInfo.project.use;
    const width = options.viewport?.width ?? 1440;
    // The committed images are only rewritten by the suite that owns them.
    const shots = path.join(
      process.env.E2E_SCREENSHOT_DIR ?? path.join(root, 'docs', 'screenshots', 'acceptance'),
      `${uiLocale}-${width}`,
    );
    mkdirSync(shots, { recursive: true });

    await use(async () => {
      const context = await browser.newContext({
        baseURL: options.baseURL as string,
        viewport: options.viewport ?? null,
        isMobile: options.isMobile ?? false,
        hasTouch: options.hasTouch ?? false,
        locale: options.locale as string,
      });
      contexts.push(context);
      const page = await context.newPage();
      const session = new Session(page, uiLocale, shots, width);
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() !== 'error') return;
        const url = message.location().url;
        // A signed-out visit asks "who am I" and is answered 401: expected, and Chrome logs it.
        if (url.endsWith('/api/me') && message.text().includes('401')) return;
        const problem = `console: ${message.text()} (${url.split('#')[0]})`;
        if (!session.provoked.some((expected) => expected.test(problem))) problems.push(problem);
      });
      return session;
    });

    for (const context of contexts) await context.close();
    expect.soft(problems, 'console and page errors').toEqual([]);
  },
});
