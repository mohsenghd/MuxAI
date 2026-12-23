// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import common from '../messages/en/common.json';
import errors from '../messages/en/errors.json';
import commonFa from '../messages/fa/common.json';
import errorsFa from '../messages/fa/errors.json';
import { ActionDialog } from '../src/components/action-dialog.tsx';
import { ConfirmButton } from '../src/components/confirm.tsx';
import { apiData, setStepUpHandler } from '../src/lib/api/client.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setStepUpHandler(null);
});

const locales = {
  en: { common, errors, link: 'Settings' },
  fa: { common: commonFa, errors: errorsFa, link: 'تنظیمات' },
};

/** Refuses every request with `code`; returns the spy standing for the code dialog. */
const refuse = (code: string) => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: { code, message: 'x' } }), { status: 403 }));
  const stepUp = vi.fn(async () => false);
  setStepUpHandler(stepUp);
  return stepUp;
};

const view = (locale: 'en' | 'fa', children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale={locale} messages={{ common: locales[locale].common, errors: locales[locale].errors }} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

const act = () => apiData('/api/admin/x', z.unknown());

describe.each(['en', 'fa'] as const)('a refusal for want of a second factor (%s)', (locale) => {
  const text = locales[locale];
  const sentence = text.errors.SECOND_FACTOR_ENROLMENT_REQUIRED;

  const submitDialog = () => {
    view(locale, <ActionDialog trigger="Open" title="T" fields={[]} toBody={() => ({})} submit={act} submitLabel="Go" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
  };

  it('shows the sentence with a Settings link in a form, and asks for no code', async () => {
    const stepUp = refuse('SECOND_FACTOR_ENROLMENT_REQUIRED');
    submitDialog();
    const link = await screen.findByRole('link', { name: text.link });
    expect(link.getAttribute('href')).toBe(`/${locale}/settings`);
    expect(screen.getByRole('alert').textContent).toBe(sentence);
    expect(stepUp).not.toHaveBeenCalled();
  });

  it('keeps it in the confirmation dialog, where the link can be followed', async () => {
    const stepUp = refuse('SECOND_FACTOR_ENROLMENT_REQUIRED');
    view(locale, <ConfirmButton label="Open" title="T" description="D" confirmLabel="Go" action={act} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(await screen.findByRole('link', { name: text.link })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(sentence);
    expect(stepUp).not.toHaveBeenCalled();
  });

  it('words the refusal to turn a mandatory factor off', async () => {
    refuse('SECOND_FACTOR_MANDATORY');
    submitDialog();
    expect((await screen.findByRole('alert')).textContent).toBe(text.errors.SECOND_FACTOR_MANDATORY);
  });

  it('leaves other refusals as they were', async () => {
    const stepUp = refuse('SECOND_FACTOR_STEP_UP');
    submitDialog();
    expect((await screen.findByRole('alert')).textContent).toBe(text.errors.SECOND_FACTOR_STEP_UP);
    expect(screen.queryByRole('link')).toBeNull();
    expect(stepUp).toHaveBeenCalledOnce();
  });
});
