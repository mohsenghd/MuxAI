// @vitest-environment jsdom
import type { AdminModelDto, AdminRouteDto, ApiKeyDto, SupplyAccountDto, SupplyPoolDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import admin from '../messages/en/admin.json';
import api from '../messages/en/api.json';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import models from '../messages/en/models.json';
import supply from '../messages/en/supply.json';
import { changedFields } from '../src/components/changed-fields.ts';
import { ModelDialog, RouteActions } from '../src/features/admin/models-routes.tsx';
import { Provider } from '../src/features/admin/providers-screen.tsx';
import { AccountDialog } from '../src/features/admin/supply/account-forms.tsx';
import { PoolDialog } from '../src/features/admin/supply/pools-screen.tsx';
import { EditKey } from '../src/features/api-access/api-access-screen.tsx';
import { setCsrfToken } from '../src/lib/api/client.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Answers every read with `read` (or an empty list) and records the PATCH bodies. */
const server = (read?: unknown) => {
  const patched: unknown[] = [];
  setCsrfToken('t');
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') patched.push(JSON.parse(String(init.body)));
    const one = read !== undefined && String(url).endsWith('/api/admin/providers/p1');
    return new Response(JSON.stringify(one ? { data: read } : { data: [], nextCursor: null }));
  });
  return patched;
};

const view = (children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={{ admin, api, common, errors, models, supply }} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

/** Opens the form, optionally retypes one field, and saves. */
async function save(trigger: string | RegExp, submit: string, change?: [label: string, value: string]) {
  fireEvent.click(await screen.findByRole('button', { name: trigger }));
  if (change) fireEvent.change(screen.getByLabelText(change[0]), { target: { value: change[1] } });
  fireEvent.click(screen.getByRole('button', { name: submit }));
}
const closed = () => vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

const key = {
  id: 'k1', name: 'ci', expiresAt: null, spendingLimit: '5.000000000', ownerUserId: null, allowedModels: ['m1'],
} as unknown as ApiKeyDto;
const pool = {
  id: 'pl1', name: 'Pool', description: null, status: 'ACTIVE', modelIds: ['m1'], eligibleSupplierIds: ['s1'],
  authorizedWorkspaceIds: null, dedicatedWorkspaceId: 'w1', sharedOverflowAllowed: false, priority: 100,
  maxConcurrency: null, allowDegraded: false,
} as unknown as SupplyPoolDto;
const account = {
  id: 'a1', agreementId: 'ag1', displayName: 'Plan', planId: null, supplierAccountReference: null, maskedEmail: null,
  dedicatedWorkspaceId: 'w1', quotaGroupId: null, maxConcurrency: 2, supportedModelIds: null, autoRenewal: false,
  renewalDate: null, warningDays: null, notes: null,
} as unknown as SupplyAccountDto;
const model = {
  id: 'm1', kind: 'CHAT', displayName: 'Model', enabled: true, capabilities: { streaming: true },
  contextWindow: 1000, maxOutputTokens: 100, media: null,
} as unknown as AdminModelDto;
const route = {
  id: 'r1', enabled: true, priority: 1, maxConcurrency: null, firstContentTimeoutMs: 1000, idleTimeoutMs: 2000, totalTimeoutMs: 3000,
} as unknown as AdminRouteDto;
const provider = {
  id: 'p1', name: 'Acme', kind: 'openai', baseUrl: 'https://a.test', enabled: true, demo: true, status: 'ready', renewalDate: null,
  credentials: { configured: false, hints: {}, updatedAt: null }, options: {},
  health: { status: 'UNKNOWN', checkedAt: null, latencyMs: null, detail: null },
  balance: { confirmed: null, confirmedAt: null, estimated: null, unmeteredAttempts: 0, lowBalanceThreshold: null, low: false }, supplyType: 'DIRECT_METERED', supplierId: null,
  supplyAgreementId: null, routeCount: 0, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
};

const forms = [
  { name: 'API key', element: <EditKey apiKey={key} workspaceId="w" isAdmin />, trigger: api.editNamed.replace('{name}', 'ci'), submit: api.save,
    change: [api.name, 'ci-2'] as [string, string], sent: { name: 'ci-2' } },
  { name: 'pool', element: <PoolDialog pool={pool} />, trigger: supply.common.edit, submit: supply.common.save,
    change: [supply.pools.status, 'PAUSED'] as [string, string], sent: { status: 'PAUSED' } },
  { name: 'supply account', element: <AccountDialog account={account} />, trigger: supply.common.edit, submit: supply.common.save,
    change: [supply.accounts.displayName, 'Plan B'] as [string, string], sent: { displayName: 'Plan B' } },
  { name: 'model', element: <ModelDialog model={model} />, trigger: admin.models.edit, submit: admin.models.save,
    change: [admin.models.displayName, 'Other'] as [string, string], sent: { displayName: 'Other' } },
  { name: 'route', element: <RouteActions route={route} />, trigger: admin.models.edit, submit: admin.models.save,
    change: [admin.models.priority, '5'] as [string, string], sent: { priority: 5 } },
  { name: 'provider', element: <Provider id="p1" />, trigger: admin.providers.edit, submit: admin.providers.save,
    change: [admin.providers.name, 'Acme 2'] as [string, string], sent: { name: 'Acme 2' } },
];

describe.each(forms)('the $name edit form', ({ element, trigger, submit, change, sent }) => {
  it('sends only the field that was changed', async () => {
    const patched = server(provider);
    view(element);
    await save(trigger, submit, change);
    await vi.waitFor(() => expect(patched).toEqual([sent]));
  });

  it('sends nothing when nothing was changed', async () => {
    const patched = server(provider);
    view(element);
    await save(trigger, submit);
    await closed();
    expect(patched).toEqual([]);
  });
});

describe('changedFields', () => {
  it('ignores the order of selections and keys, and keeps a cleared value', () => {
    expect(changedFields({ ids: ['b', 'a'], m: { y: 1, x: 2 } }, { ids: ['a', 'b'], m: { x: 2, y: 1 } })).toEqual({});
    expect(changedFields({ dedicatedWorkspaceId: null }, { dedicatedWorkspaceId: 'w1' })).toEqual({ dedicatedWorkspaceId: null });
  });
});
