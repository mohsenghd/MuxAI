// A member's billing page shows the held-credit panel only while a hold exists. The hold is real:
// the demo provider is told never to answer, after the operator shortens that route's timeouts.
// Needs a freshly seeded database (the hold stays), so it runs in one project only.
import { apiUrl, expect, test, USERS, type Session } from './support.ts';

const TIMEOUTS = ['firstContentTimeoutMs', 'idleTimeoutMs'] as const;
type Route = { id: string } & Record<(typeof TIMEOUTS)[number], number | null>;

/** PATCH with this browser session: the API wants its origin and CSRF token. */
async function patch(session: Session, url: string, data: Record<string, number | null>): Promise<void> {
  const { csrfToken } = await session.api<{ csrfToken: string }>('/api/me');
  const response = await session.page.request.patch(`${apiUrl}${url}`, {
    data,
    headers: { origin: new URL(session.page.url()).origin, 'x-muxai-csrf': csrfToken },
  });
  expect(response.status(), url).toBe(200);
}

test('a member sees the held-credit panel only when a hold exists', async ({ newSession, t }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-en', 'the hold stays in the database: one project is enough');
  test.setTimeout(90_000);
  const member = await newSession();
  await member.signIn(USERS.fundedMember, t);
  const holds = async () => (await member.api<{ holds: unknown[] }>('/api/billing/holds')).holds;
  expect(await holds(), 'needs a freshly seeded database').toHaveLength(0);
  await member.open('/billing');
  await expect(member.page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(member.page.getByTestId('held-credit')).toHaveCount(0);

  const operator = await newSession();
  await operator.signIn(USERS.operator, t);
  const models = await operator.api<{ id: string; routes: Route[] }[]>('/api/admin/models');
  // The first chat model of the Studio selector.
  const routes = models.filter((model) => model.id.startsWith('muxai-demo-')).flatMap((model) => model.routes);
  const set = async (values: (route: Route) => Record<string, number | null>) => {
    for (const route of routes) await patch(operator, `/api/admin/routes/${route.id}`, values(route));
  };
  try {
    await set(() => ({ firstContentTimeoutMs: 2000, idleTimeoutMs: 2000 }));
    // The unanswered request ends as 504, which the browser logs.
    member.provoked.push(/status of 504 .*\/api\/studio\/conversations\/[^/]+\/messages\)$/);
    await member.open('/studio');
    await member.page.getByLabel(t('studio.composer'), { exact: true }).fill('[[demo:timeout]] hold');
    await member.page.getByRole('button', { name: t('studio.send'), exact: true }).click();
    await expect.poll(async () => (await holds()).length, { timeout: 45_000 }).toBe(1);
  } finally {
    await set((route) => Object.fromEntries(TIMEOUTS.map((key) => [key, route[key]])));
  }

  await member.open('/billing');
  const panel = member.page.getByTestId('held-credit');
  await expect(panel.getByTestId('holds-totals')).toContainText(t('billing.holds.allowanceHeld'));
  await expect(panel.getByTestId('holds-totals')).not.toContainText(t('billing.holds.walletHeld'));
  await member.shot('held-credit');
});
