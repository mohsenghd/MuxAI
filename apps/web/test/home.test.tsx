// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeSample, Estimate, RoutePreview } from '../src/features/public/landing-tools';
import { monthlyEstimate, formatEstimate } from '../src/features/public/estimate';
import en from '../messages/en/home.json';
import fa from '../messages/fa/home.json';

afterEach(cleanup);

describe('public budget estimator', () => {
  const base = {
    requests: '10000',
    input: '1200',
    output: '400',
    inputPrice: '1.50',
    outputPrice: '4.00',
  };
  it('uses decimal rates per million and rounds after summing both directions', () => {
    expect(monthlyEstimate(base)).toBe(3400n);
    expect(
      monthlyEstimate({
        ...base,
        requests: '1000',
        input: '1',
        output: '1',
        inputPrice: '2.5',
        outputPrice: '2.5',
      }),
    ).toBe(1n);
    expect(monthlyEstimate({ ...base, requests: '۰' })).toBe(0n);
    expect(monthlyEstimate({ ...base, requests: '١٠٠٠٠', inputPrice: '۱٫۵' })).toBe(3400n);
    expect(formatEstimate(123456789012345678901n, 'en')).toBe('$1,234,567,890,123,456,789.01');
  });
  it('rejects invalid values without displaying stale totals', () => {
    for (const value of ['-1', '', '1.4455667', 'NaN', '1e5', '1,2', '2 3']) {
      expect(monthlyEstimate({ ...base, inputPrice: value })).toBeNull();
    }
    expect(monthlyEstimate({ ...base, requests: '1.45' })).toBeNull();
  });
  it.each([
    ['fa', fa],
    ['en', en],
  ] as const)('labels and recalculates the %s preview without submitting', (locale, home) => {
    render(
      <NextIntlClientProvider locale={locale} messages={{ home }} timeZone="UTC">
        <Estimate />
        <RoutePreview />
        <CodeSample />
      </NextIntlClientProvider>,
    );
    const result = screen.getByText(home.monthly).closest('output')!;
    expect(result.textContent).toContain(formatEstimate(3400n, locale));
    const input = screen.getByLabelText(home.fields.requests);
    fireEvent.change(input, { target: { value: '۱۰۰۰' } });
    expect(result.textContent).toContain(formatEstimate(340n, locale));
    fireEvent.change(input, { target: { value: '-2' } });
    expect(result.textContent).toContain(home.invalid);
    fireEvent.click(screen.getByRole('button', { name: home.policies.dedicated }));
    expect(screen.getByText(home.details.dedicated)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'cURL' }));
    expect(screen.getByText(/curl.*chat\/completions/)).toBeTruthy();
  });
});
