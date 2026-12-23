// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import supply from '../messages/en/supply.json';
import { ActionDialog } from '../src/components/action-dialog.tsx';
import { ImportButton } from '../src/features/admin/supply/import-export.tsx';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = (children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={{ common, errors, supply }} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

/** The texts an element is described by, in order. */
const described = (element: Element) =>
  (element.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent);

describe('ActionDialog checkboxes and lists', () => {
  const open = () => {
    view(
      <ActionDialog
        trigger="Open"
        title="Title"
        fields={[
          { name: 'confirm', label: 'I confirm', type: 'checkbox', hint: 'It is final' },
          { name: 'models', label: 'Models', type: 'multi', hint: 'Pick one', options: [{ value: 'm1', label: 'Model one' }] },
        ]}
        toBody={(v) => v}
        schema={z.object({ confirm: z.literal(true), models: z.array(z.string()).min(1) })}
        submit={async () => null}
        submitLabel="Save"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  };

  it('tie the hint to the control before anything is wrong', () => {
    open();
    const box = screen.getByRole('checkbox', { name: 'I confirm' });
    expect(described(box)).toEqual(['It is final']);
    expect(box.getAttribute('aria-invalid')).toBeNull();
    expect(described(screen.getByRole('group', { name: 'Models' }))).toEqual(['Pick one']);
  });

  it('tie the error to the control and mark it invalid', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const box = screen.getByRole('checkbox', { name: 'I confirm' });
    expect(described(box)).toEqual([common.invalidField, 'It is final']);
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(described(screen.getByRole('group', { name: 'Models' }))).toEqual([common.invalidField, 'Pick one']);
    expect(screen.getByRole('checkbox', { name: 'Model one' }).getAttribute('aria-invalid')).toBe('true');
  });
});

describe('CSV import file input', () => {
  it('is tied to the column rules, and to the failure when there is one', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'x' } }), { status: 500 }));
    view(<ImportButton />);
    fireEvent.click(screen.getByTestId('import-open'));
    const input = screen.getByLabelText(supply.import.file);
    expect(described(input)[0]).toContain(supply.import.noPasswords);
    expect(input.getAttribute('aria-invalid')).toBeNull();

    Object.defineProperty(input, 'files', { value: [{ text: async () => 'a,b' }] });
    fireEvent.change(input);
    const check = screen.getByRole('button', { name: supply.import.dryRun });
    await vi.waitFor(() => expect((check as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(check);

    const alert = await screen.findByRole('alert');
    expect(described(input)[0]).toBe(alert.textContent);
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });
});
