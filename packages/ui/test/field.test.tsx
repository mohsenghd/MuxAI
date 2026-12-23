import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Checkbox, Field, Input, Select, Textarea } from '../src/components/form.tsx';

const field = (children: ReactNode, extra: { hint?: string; error?: string } = {}) =>
  renderToStaticMarkup(
    <Field id="f" label="Name" {...extra}>
      {children}
    </Field>,
  );
/** The opening tag of the control with this id. */
const control = (html: string, id = 'f') => html.match(new RegExp(`<(input|select|textarea)[^>]*\\sid="${id}"[^>]*>`))![0];

describe('Field', () => {
  it.each([
    ['input', <Input key="i" id="f" />],
    ['number input', <Input key="n" id="f" type="number" inputMode="decimal" />],
    ['select', <Select key="s" id="f" />],
    ['textarea', <Textarea key="t" id="f" />],
    ['checkbox', <Checkbox key="c" id="f" />],
  ])('ties the error and the hint to the %s', (_name, element) => {
    const html = field(element, { hint: 'Short', error: 'Required' });
    expect(control(html)).toContain('aria-invalid="true"');
    expect(control(html)).toContain('aria-describedby="f-error f-hint"');
    expect(html).toContain('id="f-error"');
    expect(html).toContain('id="f-hint"');
  });

  it('reaches a control inside a wrapper and leaves other controls alone', () => {
    const html = field(
      <div>
        <Input id="f" />
        <Input id="other" />
      </div>,
      { error: 'Required' },
    );
    expect(control(html)).toContain('aria-describedby="f-error"');
    expect(control(html, 'other')).not.toMatch(/\saria-[a-z]+=/);
  });

  it('adds nothing without an error or hint, and keeps what the caller set', () => {
    expect(control(field(<Input id="f" />))).not.toMatch(/\saria-[a-z]+=/);
    const html = field(<Input id="f" aria-describedby="unit" />, { hint: 'Short' });
    expect(control(html)).toContain('aria-describedby="unit f-hint"');
    expect(control(html)).not.toContain('aria-invalid=');
  });

  it('keeps the border of a control the form did not mark itself', () => {
    expect(control(field(<Input id="f" />, { error: 'Required' }))).toContain('aria-invalid:border-border-strong');
    expect(control(field(<Input id="f" aria-invalid />, { error: 'Required' }))).toContain('aria-invalid:border-danger');
  });
});
