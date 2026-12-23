// @vitest-environment jsdom
import { timeline } from '../src/features/admin/health-history.tsx';
import { formatCalendarDate, formatPercent, Tabs, TabsList, TabsTrigger } from '@muxai/ui';
import { parseTiers, tiersToText } from '../src/features/admin/tiers.ts';
import { render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import { bps, money } from '../src/components/action-dialog';
import { DataTable } from '../src/components/data-table';
import { MailStatus } from '../src/components/mail-status';
import { LinkResult } from '../src/components/secret-box';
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

describe('percent and calendar formatting', () => {
  it('uses the digits and sign of the locale without floating point', () => {
    expect(formatPercent(4486, 'en')).toBe('44.86%');
    expect(formatPercent(925, 'fa')).toContain('۹٫۲۵');
    expect(formatPercent(925, 'fa')).not.toMatch(/[0-9%]/);
  });
  it('shows a selected UTC day in the active calendar', () => {
    expect(formatCalendarDate('2026-12-23', 'fa')).toContain('۱۴۰۵');
    expect(formatCalendarDate('2026-12-23', 'en')).toContain('2026');
  });
});

describe('provider health timeline', () => {
  it('shows a period without checks as unknown, never as healthy', () => {
    const history = {
      providerId: 'p',
      from: '2026-12-23T00:00:00.000Z',
      to: '2026-12-23T03:00:00.000Z',
      checks: 3,
      failures: 1,
      availability: 66.6,
      bucketMinutes: 60,
      buckets: [
        { start: '2026-12-23T00:00:00.000Z', checks: 2, failures: 0, averageLatencyMs: 5 },
        { start: '2026-12-23T02:00:00.000Z', checks: 1, failures: 1, averageLatencyMs: 9 },
      ],
      recentFailures: [],
    };
    expect(timeline(history).map((p) => p.state)).toEqual(['ok', 'unknown', 'failed']);
    expect(timeline({ ...history, buckets: [] }).map((p) => p.state)).toEqual(['unknown', 'unknown', 'unknown']);
  });
});

describe('invitation and reset links', () => {
  const view = (value: string | null) =>
    render(
      <NextIntlClientProvider locale="en" messages={{ common }}>
        <LinkResult testId="invite-link" value={value} email="person@example.test" warning="Shown once" />
      </NextIntlClientProvider>,
    );

  it('shows the link when the server returns it, and says where it went when it is mailed', () => {
    const shown = view('http://localhost/en/invite#token=abc');
    expect(screen.getByTestId('invite-link').textContent).toContain('token=abc');
    shown.unmount();
    view(null);
    expect(screen.queryByTestId('invite-link')).toBeNull();
    expect(screen.getByTestId('invite-link-mailed').textContent).toContain('person@example.test');
  });
});

describe('mail delivery state', () => {
  const view = (mail: Parameters<typeof MailStatus>[0]['mail']) =>
    render(
      <NextIntlClientProvider locale="en" messages={{ common }} timeZone="UTC">
        <MailStatus mail={mail} />
      </NextIntlClientProvider>,
    ).container.textContent;
  const at = '2026-12-23T10:00:00.000Z';

  it('never calls an accepted message delivered, and gives the reason of a failure', () => {
    expect(view(null)).toBe('');
    expect(view({ status: 'QUEUED', reason: null, at })).toBe('Being sent');
    expect(view({ status: 'SENT', reason: null, at })).toBe('Accepted by the mail server');
    expect(view({ status: 'FAILED', reason: 'RECIPIENT_REJECTED', at })).toBe('Mail not deliveredCheck the address.');
  });
});

describe('tab strip', () => {
  // jsdom does no layout, so this guards the cause: a trigger reaching outside the scrolling list
  // gives the list a vertical scrollbar.
  it('scrolls sideways without any trigger overlapping its edge', () => {
    render(
      <Tabs value="a">
        <TabsList>
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    expect(screen.getByRole('tablist').className).toContain('overflow-x-auto');
    expect(screen.getByRole('tab').className).not.toMatch(/(^| )-m[by]?-/);
  });
});
