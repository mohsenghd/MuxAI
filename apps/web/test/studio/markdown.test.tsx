// @vitest-environment jsdom
// Model output is untrusted: nothing in it may run, load or navigate on its own.
import { render } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import common from '../../messages/en/common.json';
import { Markdown } from '../../src/features/studio/markdown.tsx';

vi.mock('../../src/features/studio/studio.css', () => ({}));

const show = (text: string) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ common }}>
      <Markdown text={text} />
    </NextIntlClientProvider>,
  ).container;

const HOSTILE = [
  '<script>window.__xss = 1</script>',
  '<img src="x" onerror="window.__xss = 1">',
  '<iframe src="https://attacker.example"></iframe>',
  '<a href="javascript:alert(1)">raw link</a>',
  '<div onclick="alert(1)" style="position:fixed">box</div>',
  '[markdown link](javascript:alert(1))',
  '[encoded](JaVaScRiPt:alert(1))',
  '[data](data:text/html;base64,PHNjcmlwdD4=)',
  '![tracker](https://attacker.example/pixel.png)',
  '```html\n<script>inside code</script>\n```',
].join('\n\n');

describe('model Markdown', () => {
  it('renders no raw HTML, script links or remote images', () => {
    const page = show(HOSTILE);
    expect(page.querySelectorAll('script, img, iframe, object, embed, style, form')).toHaveLength(0);
    for (const element of page.querySelectorAll('*')) {
      expect([...element.attributes].map((a) => a.name).filter((name) => name.startsWith('on') || name === 'style')).toEqual([]);
    }
    const hrefs = [...page.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.filter((href) => /^(javascript|data|vbscript):/i.test(href.trim()))).toEqual([]);
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
    // Code stays visible as text.
    expect(page.querySelector('pre')!.textContent).toContain('<script>inside code</script>');
  });

  it('opens an ordinary link in a new tab without giving it access to this one', () => {
    const link = show('[docs](https://example.com/a)').querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://example.com/a');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('target')).toBe('_blank');
  });
});
