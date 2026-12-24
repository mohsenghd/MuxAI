// @vitest-environment jsdom
// A model that no source serves in Studio is shown with its reason and cannot be used.
import type { StudioContextDto, StudioModelDto } from '@muxai/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it } from 'vitest';
import common from '../../messages/en/common.json';
import en from '../../messages/en/studio.json';
import fa from '../../messages/fa/studio.json';
import { firstUsable } from '../../src/features/studio/model-select.tsx';
import { Playground } from '../../src/features/studio/playground.tsx';

afterEach(cleanup);

const model = (id: string, unavailable?: StudioModelDto['unavailable']): StudioModelDto => ({
  id,
  displayName: id,
  capabilities: {
    streaming: true,
    tools: false,
    vision: false,
    structuredOutput: false,
    embeddings: false,
    image: false,
    audio: false,
    video: false,
  },
  contextWindow: 1000,
  maxOutputTokens: 100,
  prices: null,
  demo: true,
  ...(unavailable ? { unavailable } : {}),
});

const show = (locale: 'en' | 'fa', models: StudioModelDto[]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider
        locale={locale}
        messages={{ common, studio: locale === 'en' ? en : fa }}
        timeZone="UTC"
      >
        <Playground workspaceId="w" context={{ models } as StudioContextDto} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

describe('models Studio cannot use', () => {
  const models = [
    model('api-only', 'NOT_PERMITTED_HERE'),
    model('busy', 'TEMPORARILY_UNAVAILABLE'),
  ];

  it.each([
    ['en', en],
    ['fa', fa],
  ] as const)('are disabled with their reason and nothing can be run (%s)', (locale, text) => {
    show(locale, models);
    const reasons = text.modelUnavailable;
    for (const [id, reason] of [
      ['api-only', reasons.NOT_PERMITTED_HERE],
      ['busy', reasons.TEMPORARILY_UNAVAILABLE],
    ] as const) {
      const option = screen.getByRole('option', { name: `${id} (${reason.short})` });
      expect((option as HTMLOptionElement).disabled).toBe(true);
    }
    expect(screen.getByText(reasons.NOT_PERMITTED_HERE.notice)).toBeTruthy();
    const run = screen.getByRole('button', { name: text.playground.run });
    expect((run as HTMLButtonElement).disabled).toBe(true);
  });

  it('are not the model a form starts with while another can answer', () => {
    expect(firstUsable([...models, model('fine')])).toBe('fine');
    show('en', [...models, model('fine')]);
    expect(screen.queryByText(en.modelUnavailable.NOT_PERMITTED_HERE.notice)).toBeNull();
    expect((screen.getByRole('option', { name: 'fine' }) as HTMLOptionElement).selected).toBe(true);
  });
});
