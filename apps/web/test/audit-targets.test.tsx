// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import { AuditTable } from '../src/components/audit-table.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('audit targets', () => {
  it('names a known resource type and says when it has no name for one', async () => {
    const entry = (id: string, targetType: string) => ({
      id,
      occurredAt: '2026-12-23T10:00:00.000Z',
      action: 'x.done',
      actor: { type: 'USER', id: 'u1', name: 'Admin' },
      targetType,
      targetId: `${id}-target`,
      workspaceId: 'w1',
      metadata: {},
      requestId: null,
      ip: null,
    });
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: [entry('e1', 'api_key'), entry('e2', 'brand_new_thing')], nextCursor: null })));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NextIntlClientProvider locale="en" messages={{ common, errors }} timeZone="UTC">
          <AuditTable path="/api/audit" queryKey={['audit']} />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    expect((await screen.findAllByText(common.audit.targets.api_key)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(common.audit.targets.other).length).toBeGreaterThan(0);
    expect(screen.getAllByText('brand_new_thing e2-target').length).toBeGreaterThan(0);
  });
});
