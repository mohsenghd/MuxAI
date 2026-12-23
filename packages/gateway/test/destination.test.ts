import { describe, expect, it } from 'vitest';
import { assertUpstreamAllowed, isPrivateAddress, parseUpstreamUrl } from '../src/index.ts';

describe('upstream destination policy', () => {
  it.each([
    '10.1.2.3',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    '::ffff:8.8.8.8',
    '2002:a00:1::',
    'nonsense',
  ])('blocks %s', (address) => expect(isPrivateAddress(address)).toBe(true));
  it.each(['8.8.8.8', '172.32.0.1', '2606:4700::1111'])('allows %s', (address) =>
    expect(isPrivateAddress(address)).toBe(false),
  );

  it('allows plain HTTP only for loopback in demo mode', () => {
    expect(parseUpstreamUrl('http://127.0.0.1:9000/v1', 'demo').port).toBe('9000');
    for (const [url, mode] of [
      ['http://127.0.0.1:9000/v1', 'live'],
      ['https://localhost/v1', 'live'],
      ['http://example.com/v1', 'demo'],
      ['http://example.com/v1', 'live'],
      ['https://user:pass@example.com/v1', 'live'],
      ['https://example.com/v1?x=1', 'live'],
      ['https://192.168.0.10/v1', 'live'],
      ['https://2130706433/v1', 'live'], // 127.0.0.1 as an integer
      ['https://[::1]/v1', 'live'],
      ['file:///etc/passwd', 'demo'],
      ['not a url', 'demo'],
    ] as const) {
      expect(() => parseUpstreamUrl(url, mode), url).toThrow();
    }
  });

  it('resolves names in live mode and rejects any private answer', async () => {
    const answer =
      (...addresses: string[]) =>
      async () =>
        addresses;
    await expect(
      assertUpstreamAllowed('https://a.example/v1', 'live', answer('8.8.8.8')),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      assertUpstreamAllowed('https://a.example/v1', 'live', answer('8.8.8.8', '10.0.0.1')),
    ).rejects.toThrow(/private/);
    await expect(assertUpstreamAllowed('https://a.example/v1', 'live', answer())).rejects.toThrow();
  });
});
