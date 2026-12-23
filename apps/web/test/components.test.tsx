// @vitest-environment jsdom
import { parseTiers, tiersToText } from '../src/features/admin/tiers.ts';
import { render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { bps, money } from '../src/components/action-dialog';
import { DataTable } from '../src/components/data-table';
import common from '../messages/en/common.json';

describe('form value helpers', () => {
  it('turns a typed percentage into basis points without floating point', () => {
    expect(bps({ v: '9.25' }, 'v')).toBe(925);
    expect(bps({ v: '۳۰' }, 'v')).toBe(3000);
    expect(bps({ v: '' }, 'v')).toBeNull();
    expect(bps({ v: '1.234' }, 'v')).toBeNaN();
  });

  it('sends typed money with exactly nine fraction digits', () => {
    expect(money({ v: '30' }, 'v')).toBe('30.000000000');
    expect(money({ v: '۰٫۵' }, 'v')).toBe('0.500000000');
  });
});

describe('DataTable', () => {
  it('offers the row actions both in the table and in the narrow-screen cards', () => {
    render(
      <NextIntlClientProvider locale="en" messages={{ common }}>
        <DataTable
          testId="things"
          label="Things"
          rows={[{ id: '1', name: 'first' }]}
          rowKey={(r) => r.id}
          empty="none"
          columns={[{ header: 'Name', cell: (r) => r.name }]}
          actions={() => <button type="button">Open</button>}
        />
      </NextIntlClientProvider>,
    );
    expect(within(screen.getByTestId('things')).getAllByRole('button', { name: 'Open' })).toHaveLength(2);
  });
});

describe('volume discount tiers', () => {
  it('reads one tier per line, with Persian digits, and rejects an unreadable line', () => {
    expect(parseTiers('100 5\n۱۰۰۰ ۷٫۵%')).toEqual([
      { minMonthlySpend: '100.000000000', discountBps: 500 },
      { minMonthlySpend: '1000.000000000', discountBps: 750 },
    ]);
    expect(parseTiers('100')[0]!.discountBps).toBeNaN();
    expect(tiersToText(parseTiers('100 5'))).toBe('100 5');
  });
});
