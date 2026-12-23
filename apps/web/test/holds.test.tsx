// @vitest-environment jsdom
import { creditHoldsDtoSchema, usageRecordDtoSchema } from '@muxai/contracts';
import { cleanup, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it } from 'vitest';
import billing from '../messages/en/billing.json';
import common from '../messages/en/common.json';
import { HoldsList, nothingHeld } from '../src/features/billing/holds.tsx';
import { UsageTable } from '../src/features/billing/usage-table.tsx';

afterEach(cleanup);

const since = '2026-12-23T10:00:00.000Z';
const view = (children: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ common, billing }} timeZone="UTC">
      {children}
    </NextIntlClientProvider>,
  );
const hold = (id: string, reason: string, funding: string) => ({
  id,
  amount: '0.003000000',
  funding,
  reason,
  since,
  requestId: `req-${id}`,
  modelId: 'muxai-demo-large',
  usageRecordId: reason === 'interrupted' ? null : `use-${id}`,
});

describe('held credit', () => {
  it('is hidden only when there is no hold and both totals are zero', () => {
    const empty = creditHoldsDtoSchema.parse({ walletHeld: '0.000000000', allowanceHeld: '0.000000000', holds: [], truncated: false });
    expect(nothingHeld(empty)).toBe(true);
    expect(nothingHeld({ ...empty, allowanceHeld: '0.000000001' })).toBe(false);
  });

  it('gives each of the three reasons and omits a total that is zero', () => {
    const data = creditHoldsDtoSchema.parse({
      walletHeld: '0.009000000',
      allowanceHeld: '0.000000000',
      holds: [hold('1', 'outcome_unknown', 'wallet'), hold('2', 'usage_unknown', 'wallet'), hold('3', 'interrupted', 'wallet')],
      truncated: true,
    });
    view(<HoldsList data={data} />);
    const table = screen.getByTestId('holds-table');
    for (const reason of Object.values(billing.holds.reasons)) expect(within(table).getAllByText(reason).length).toBeGreaterThan(0);
    const totals = screen.getByTestId('holds-totals').textContent;
    expect(totals).toContain(billing.holds.walletHeld);
    expect(totals).not.toContain(billing.holds.allowanceHeld);
    expect(screen.getByText(billing.holds.truncated)).toBeTruthy();
  });

  it('marks a held and a reviewed usage row, and neither on an ordinary one', () => {
    const row = (id: string, extra: object) =>
      usageRecordDtoSchema.parse({
        id,
        createdAt: since,
        requestId: `req-${id}`,
        modelId: 'muxai-demo-large',
        funding: 'wallet',
        surface: 'api',
        userId: null,
        apiKeyId: null,
        outcome: 'failed',
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        charged: '0.000000000',
        priceVersionId: 'p1',
        discountBps: 0,
        usageSource: 'provider',
        ...extra,
      });
    const rendered = view(<UsageTable rows={[row('1', {})]} />);
    expect(screen.queryByText(billing.holds.held)).toBeNull();
    expect(screen.queryByText(billing.holds.reviewed)).toBeNull();
    rendered.unmount();
    view(<UsageTable rows={[row('2', { hold: { amount: '0.003000000', reason: 'usage_unknown', since } }), row('3', { reviewed: true })]} />);
    expect(screen.getAllByText(billing.holds.held).length).toBeGreaterThan(0);
    expect(screen.getAllByText(billing.holds.reviewed).length).toBeGreaterThan(0);
  });
});
