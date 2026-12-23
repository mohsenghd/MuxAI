// @vitest-environment jsdom
import { supplyMetricsSchema } from '@muxai/contracts';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it } from 'vitest';
import admin from '../messages/en/admin.json';
import { SupplyCard } from '../src/features/admin/health-screen.tsx';

afterEach(cleanup);

describe('system health: supplier capacity', () => {
  it('calls the admitting figure room, and points to the overview for what is in service', () => {
    const supply = supplyMetricsSchema.parse({
      reconciledAt: '2026-12-23T10:00:00.000Z',
      capacity: { accounts: 284, admitting: 216, highestUtilizationBps: null },
      inFlight: 0,
      holds: null,
      sweeperLagSeconds: 0,
      openIncidents: 0,
      reconciliation: { ledger: 0, procurement: 0, capacity: 0, inventory: 0 },
    });
    render(
      <NextIntlClientProvider locale="en" messages={{ admin }} timeZone="UTC">
        <SupplyCard supply={supply} />
      </NextIntlClientProvider>,
    );
    expect(screen.getByText(admin.health.supply.admitting)).toBeTruthy();
    expect(screen.getByTestId('health-supply').textContent).toContain(admin.health.supply.admittingHint);
    expect(screen.getByRole('link', { name: admin.health.supply.toOverview }).getAttribute('href')).toBe('/en/admin/supply');
  });
});
