// @vitest-environment jsdom
import { confirmSellerStopSchema, createQuotaDefinitionSchema, supplyOverageSchema, type SupplyAccountDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import cx from '../messages/en/supply-connections.json';
import errorsFa from '../messages/fa/errors.json';
import cxFa from '../messages/fa/supply-connections.json';
import { setCsrfToken } from '../src/lib/api/client.ts';
import { confirmationState, ConfirmStop, OverageBody, Thresholds } from '../src/features/admin/supply/overage.tsx';
import { quotaWindowRule } from '../src/features/admin/supply/quota-admin.tsx';

vi.mock('next/navigation', async (original) => ({ ...(await original<object>()), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/en', useSearchParams: () => new URLSearchParams() }));

const view = (node: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ common, errors, supply, 'supply-connections': cx }}>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </NextIntlClientProvider>,
  );
afterEach(cleanup);

const account = { id: 'acc', quotaGroupId: null } as SupplyAccountDto;
const now = Date.now();
const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
const confirmation = (validUntil: string) => ({
  id: 'c1', accountId: 'acc', kind: 'HARD_STOP_ENABLED', status: 'IN_FORCE', balances: null, exposure: null, noAutoRecharge: false, noCreditLine: false,
  asOf: at(-20), validUntil, reason: 'seen in the console', byUserId: 'u1', createdBy: { userId: 'u1', name: 'Sara Ahmadi' }, createdAt: at(-20),
});
const overage = supplyOverageSchema.parse({
  accountId: 'acc', underGate: true, gaps: ['NO_SUPPLIER_HARD_STOP'], confirmations: [confirmation(at(2))], balanceThresholds: [], agreementCap: '50.000000000',
  caps: [{
    id: 'g', scope: 'AGREEMENT', scopeId: 'ag', cap: '50.000000000', held: '0.000000000', spent: '10.000000000', open: '0.000000000', room: '40.000000000',
    validFrom: at(-48), validTo: null, reason: null, createdByUserId: null, createdBy: null, createdAt: at(-48), updatedAt: at(-48), archivedAt: null, allowedActions: [],
  }],
  allowedActions: [{ action: 'confirm_hard_stop', allowed: true }, { action: 'confirm_balance', allowed: true }, { action: 'withdraw_hard_stop', allowed: true }, { action: 'set_cap', allowed: false, disabledReason: { code: 'OVERFLOW_NOT_AUTHORIZED' } }],
});

describe('overage control', () => {
  it('shows gaps with their fix, the expiry with a warning, and the ceiling of the agreement', () => {
    view(<OverageBody data={overage} account={account} now={now} />);
    expect(screen.getByTestId('overage-gaps').textContent).toContain(cx.gap.NO_SUPPLIER_HARD_STOP_fix);
    expect(screen.getByText(cx.overage.expiring)).toBeTruthy();
    expect(screen.getByTestId('ceiling').textContent).toContain('Ceiling of the agreement');
    expect(screen.getByRole('button', { name: cx.overage.setCap }).hasAttribute('disabled')).toBe(true);
  });

  it('names who recorded a confirmation, and shows the ID when the user is unknown', () => {
    view(<OverageBody data={overage} account={account} now={now} />);
    const line = () => screen.getByTestId('confirmation').textContent;
    expect(line()).toContain('By Sara Ahmadi, read');
    expect(line()).not.toContain('u1');
    cleanup();
    const unnamed = { ...overage, confirmations: [{ ...overage.confirmations[0]!, createdBy: { userId: 'u1', name: null } }] };
    view(<OverageBody data={unnamed} account={account} now={now} />);
    expect(line()).toContain('By u1, read');
  });

  it('knows when a confirmation is about to expire, has expired, or no longer counts', () => {
    expect(confirmationState({ status: 'IN_FORCE', validUntil: at(20) }, now)).toBe('ok');
    expect(confirmationState({ status: 'IN_FORCE', validUntil: at(1) }, now)).toBe('expiring');
    expect(confirmationState({ status: 'IN_FORCE', validUntil: at(-1) }, now)).toBe('expired');
    expect(confirmationState({ status: 'WITHDRAWN', validUntil: at(-1) }, now)).toBe('ended');
  });

  it('ticks none of the three statements for the operator', () => {
    view(<ConfirmStop accountId="acc" kind="SELLER_BALANCE" />);
    fireEvent.click(screen.getByRole('button', { name: cx.overage.confirmBalance }));
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(3);
    expect(boxes.every((box) => !box.checked)).toBe(true);
    expect(screen.getByText(cx.overage.noOtherUse)).toBeTruthy();
    // The contract refuses the body unless the operator stated it.
    const body = { kind: 'SELLER_BALANCE', asOf: at(0), reason: 'seen', balances: [{ currency: 'CNY', total: '0' }], exposure: '0.000000000', noAutoRecharge: true, noCreditLine: true };
    expect(confirmSellerStopSchema.safeParse({ ...body, noOtherUse: false }).success).toBe(false);
    expect(confirmSellerStopSchema.safeParse({ ...body, noOtherUse: true }).success).toBe(true);
  });

  it('sends every stored threshold when one of seven is edited', async () => {
    const stored = ['CNY', 'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AED'].map((currency, i) => ({ currency, threshold: String(i + 1), alertedAt: null, updatedAt: at(0) }));
    const sent: { thresholds: { currency: string; threshold: string }[] }[] = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ data: stored }));
    });
    // The session's token is known, so the PUT is the only call.
    setCsrfToken('t');
    view(<Thresholds accountId="acc" thresholds={stored} />);
    fireEvent.click(screen.getByRole('button', { name: cx.overage.editThresholds }));
    fireEvent.change(screen.getByLabelText('Threshold 3'), { target: { value: '30' } });
    // One empty row follows the stored ones, and no more until it is filled.
    expect(screen.getByLabelText('Threshold 8')).toBeTruthy();
    expect(screen.queryByLabelText('Threshold 9')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: cx.overage.record }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.thresholds).toEqual(stored.map((line) => ({ currency: line.currency, threshold: line.currency === 'EUR' ? '30' : line.threshold })));
    vi.unstubAllGlobals();
  });

  it('builds a bundle quota that does not renew', () => {
    const window = quotaWindowRule({ kind: 'BUNDLE', anchorAt: '2026-12-24T00:00', seconds: '2592000' });
    expect(window).toMatchObject({ kind: 'FIXED', renews: false, seconds: 2592000 });
    expect(createQuotaDefinitionSchema.safeParse({ scope: 'ACCOUNT', scopeId: 'a', unit: 'REQUESTS', allowance: '10', window }).success).toBe(true);
  });

  it('words every refusal code and state in both languages', () => {
    for (const code of ['BUNDLE_EXISTS', 'CONFIRMATION_EXPIRED', 'BALANCE_NOT_ZERO', 'HARD_STOP_NOT_DOCUMENTED', 'NOTHING_TO_WITHDRAW', 'OVERFLOW_NOT_AUTHORIZED', 'OVERFLOW_CAP_ABOVE_AGREEMENT', 'OVERFLOW_CAP_EXISTS', 'OVERFLOW_CAP_ARCHIVED', 'OVERFLOW_CAP_NOT_LOWER'] as const) {
      expect(errors[code]).toBeTruthy();
      expect(errorsFa[code]).toBeTruthy();
    }
    expect(Object.keys(cxFa.overage)).toEqual(Object.keys(cx.overage));
  });
});

describe('the ceiling beside the cap input', () => {
  it('shows what the agreement authorizes where a cap is typed', () => {
    const capActions = [{ action: 'set_cap', allowed: true }];
    view(<OverageBody data={{ ...overage, allowedActions: capActions }} account={account} now={now} />);
    fireEvent.click(screen.getByRole('button', { name: cx.overage.setCap }));
    expect(screen.getByRole('dialog').textContent).toContain('Ceiling of the agreement: $50');
  });
});
