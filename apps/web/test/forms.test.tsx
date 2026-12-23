// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CopyButton, ErrorState, Money } from '@muxai/ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keyFormSchema } from '../src/features/api-access/create-key-dialog.tsx';
import { topUpSchema } from '../src/features/billing/top-up-dialog.tsx';

afterEach(cleanup);

describe('form rules', () => {
  it('accepts Persian digits for a TOMAN amount and rejects zero and fractions', () => {
    expect(topUpSchema.parse({ amountToman: '۳٬۰۰۰٬۰۰۰' }).amountToman).toBe('3000000');
    expect(topUpSchema.safeParse({ amountToman: '0' }).success).toBe(false);
    expect(topUpSchema.safeParse({ amountToman: '10.5' }).success).toBe(false);
  });

  it('validates API key input', () => {
    const base = { name: 'ci', expiresOn: '', spendingLimit: '', restrictModels: false, allowedModels: [] };
    expect(keyFormSchema.safeParse(base).success).toBe(true);
    expect(keyFormSchema.safeParse({ ...base, name: ' ' }).success).toBe(false);
    expect(keyFormSchema.safeParse({ ...base, expiresOn: '2000-01-01' }).success).toBe(false);
    expect(keyFormSchema.safeParse({ ...base, spendingLimit: '-1' }).success).toBe(false);
    expect(keyFormSchema.safeParse({ ...base, spendingLimit: '0.0000000001' }).success).toBe(false);
    expect(keyFormSchema.safeParse({ ...base, restrictModels: true }).success).toBe(false);
  });
});

describe('components', () => {
  it('Money shows the exact amount in a tooltip and the TOMAN equivalent', () => {
    render(<Money value="10.000000000" locale="en" tomanPerUsd="300000" />);
    expect(screen.getByTitle('10.000000000 USD').textContent).toBe('$10.00≈ 3,000,000 TOMAN');
  });

  it('CopyButton writes the value to the clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<CopyButton value="mux_x" label="Copy" copiedLabel="Copied" />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('mux_x');
    expect(await screen.findByText('Copied')).toBeTruthy();
  });

  it('ErrorState offers a retry', () => {
    const retry = vi.fn();
    render(<ErrorState title="Failed" retryLabel="Retry" onRetry={retry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalledOnce();
  });
});
