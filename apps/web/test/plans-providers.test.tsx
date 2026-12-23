// @vitest-environment jsdom
import { providerKindDtoSchema, type ProviderKindDto } from '@muxai/contracts';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it } from 'vitest';
import common from '../messages/en/common.json';
import { connectableKinds } from '../src/features/admin/provider-kinds.ts';
import { PlanFeatures } from '../src/features/billing/subscriptions.tsx';

afterEach(cleanup);

const kind = (kind: string, availability: string) => ({ kind, availability }) as ProviderKindDto;

describe('connectable provider kinds', () => {
  const kinds = [kind('demo', 'demo_only'), kind('openai', 'available'), kind('anthropic', 'planned')];

  it('uses the availability values of the contract', () => {
    expect(providerKindDtoSchema.shape.availability.options).toEqual(['available', 'demo_only', 'planned']);
  });

  it('does not offer the demo kind in live mode, so the first real kind is preselected', () => {
    expect(connectableKinds(kinds, 'live').map((k) => k.kind)).toEqual(['openai']);
    expect(connectableKinds(kinds, undefined).map((k) => k.kind)).toEqual(['openai']);
  });

  it('keeps the demo kind first in demo mode', () => {
    expect(connectableKinds(kinds, 'demo').map((k) => k.kind)).toEqual(['demo', 'openai']);
  });
});

describe('plan features', () => {
  it('lists the features of every plan and the plan tools by label, and no unknown value', () => {
    render(
      <NextIntlClientProvider locale="en" messages={{ common }} timeZone="UTC">
        <PlanFeatures tools={['video', 'web-search', 'knowledge']} />
      </NextIntlClientProvider>,
    );
    const labels = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(labels).toEqual(['Chat', 'Playground', 'Model comparison', 'Knowledge base', 'Video studio']);
  });
});
