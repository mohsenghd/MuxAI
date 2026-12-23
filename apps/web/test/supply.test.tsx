// @vitest-environment jsdom
import { quotaWindowSchema, supplyAccountSchema, type QuotaWindowDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import { QuotaCell } from '../src/features/admin/supply/accounts-screen.tsx';
import { QuotaBar } from '../src/features/admin/supply/quota-bar.tsx';
import { bucketOf, tightestByBucket, usedBps } from '../src/features/admin/supply/quota.ts';
import { Gate } from '../src/features/admin/supply/shared.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = (children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={{ common, errors, supply }} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const window = (extra: Partial<QuotaWindowDto> = {}) =>
  quotaWindowSchema.parse({
    definitionId: 'q1',
    scope: 'ACCOUNT',
    scopeId: 'a1',
    unit: 'REQUESTS',
    windowKind: 'FIXED',
    modelIds: null,
    label: null,
    allowance: '1000',
    usableAllowance: '1000',
    consumed: '200',
    reserved: '50',
    available: '750',
    windowStart: '2026-12-23T00:00:00.000Z',
    windowEnd: '2026-12-23T05:00:00.000Z',
    nextResetAt: '2026-12-23T05:00:00.000Z',
    lastSyncAt: null,
    usageSource: 'MEASURED',
    confidence: 'HIGH',
    stale: false,
    exhaustedUntil: null,
    ...extra,
  });

describe('quota windows', () => {
  it('sorts windows into short, weekly and monthly and keeps the fullest of each', () => {
    const weekly = window({ definitionId: 'w', windowEnd: '2026-12-30T00:00:00.000Z' });
    const monthly = window({ definitionId: 'm', windowEnd: '2027-01-23T00:00:00.000Z' });
    const full = window({ definitionId: 'full', consumed: '900' });
    expect(bucketOf(weekly)).toBe('weekly');
    expect(bucketOf(monthly)).toBe('monthly');
    const result = tightestByBucket([window(), full, weekly, monthly]);
    expect(result.short?.definitionId).toBe('full');
    expect(result.weekly?.definitionId).toBe('w');
    expect(result.monthly?.definitionId).toBe('m');
  });

  it('counts reservations, stays exact for large numbers and treats a zero allowance as full', () => {
    expect(usedBps(window())).toBe(2500);
    expect(usedBps(window({ allowance: '900000000000000000', consumed: '450000000000000000', reserved: '0' }))).toBe(5000);
    expect(usedBps(window({ allowance: '0' }))).toBe(10_000);
  });

  it('marks an estimate differently from a measured figure', () => {
    view(
      <>
        <QuotaBar window={window()} />
        <QuotaBar window={window({ usageSource: 'ESTIMATED', confidence: 'LOW' })} />
      </>,
    );
    const [measured, estimated] = screen.getAllByTestId('quota-bar');
    expect(measured!.getAttribute('data-estimate')).toBe('false');
    expect(measured!.textContent).toContain(supply.values.MEASURED);
    expect(estimated!.getAttribute('data-estimate')).toBe('true');
    expect(estimated!.textContent).toContain('≈');
    expect(estimated!.textContent).toContain(supply.values.ESTIMATED);
  });

  it('says "not available yet" when there is no quota endpoint, with no figure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), { status: 404 })),
    );
    const account = { id: 'a1' } as ReturnType<typeof supplyAccountSchema.parse>;
    view(<QuotaCell account={account} bucket="short" />);
    expect(await screen.findByText(supply.quota.notAvailable)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

describe('server-driven actions', () => {
  it('disables a refused action and states the reason with translated parameters', () => {
    view(
      <Gate
        actions={[{ action: 'approve', allowed: false, disabledReason: { code: 'AGREEMENT_STATUS', params: { status: 'DRAFT' } } }]}
        action="approve"
        label="Approve"
      >
        <button>live</button>
      </Gate>,
    );
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Not possible while the agreement is Draft.')).toBeTruthy();
    expect(screen.queryByText('live')).toBeNull();
  });

  it('shows nothing for an action the server does not list', () => {
    const { container } = view(
      <Gate actions={[]} action="approve" label="Approve">
        <button>live</button>
      </Gate>,
    );
    expect(container.textContent).toBe('');
  });
});
