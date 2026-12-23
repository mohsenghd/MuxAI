// @vitest-environment jsdom
import type { StudioContextDto } from '@muxai/contracts';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../messages/en/studio.json';
import fa from '../../messages/fa/studio.json';
import { PlanFeature } from '../../src/features/studio/feature.tsx';

const show = (locale: 'en' | 'fa', context: Pick<StudioContextDto, 'tools' | 'allowance'>) =>
  render(
    <NextIntlClientProvider locale={locale} messages={{ studio: locale === 'en' ? en : fa }}>
      <PlanFeature tool="video" context={context as StudioContextDto}>
        {(locked) => <p>{locked ? 'own items only' : 'the form'}</p>}
      </PlanFeature>
    </NextIntlClientProvider>,
  );

const seat = {} as NonNullable<StudioContextDto['allowance']>;

describe('plan features', () => {
  it('says the plan lacks a feature, offers no form and keeps what exists reachable, in both languages', () => {
    show('en', { tools: ['audio'], allowance: seat });
    expect(screen.queryByText('the form')).toBeNull();
    expect(screen.getByText('own items only')).toBeTruthy();
    expect(screen.getByText('Your plan does not include video generation')).toBeTruthy();
    show('fa', { tools: [], allowance: seat });
    expect(screen.getByText('طرح شما شامل ساخت ویدیو نیست')).toBeTruthy();
  });

  it('tells a member without a seat apart, and shows the form when the plan has the feature', () => {
    show('en', { tools: [], allowance: null });
    expect(screen.getByText('video generation needs a subscription seat')).toBeTruthy();
    show('en', { tools: ['video'], allowance: seat });
    expect(screen.getByText('the form')).toBeTruthy();
  });
});
