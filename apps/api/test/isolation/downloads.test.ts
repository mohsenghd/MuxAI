// Acceptance Test B, files: signed download links.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { STORAGE_PORT, type SessionPrincipal, type StoragePort, type StoredObject } from '@muxai/contracts';
import { DownloadLinks, type DownloadLinkInput } from '../../src/common/downloads/download-links.service.ts';
import { contentDisposition } from '../../src/common/downloads/send-file.ts';
import { addMember, createUser, createWorkspaceWith, login, startTestApp, type SessionClient, type TestApp } from '../identity/helpers.ts';

describe('Test B: download links', () => {
  let t: TestApp;
  let links: DownloadLinks;
  let ws: string;
  let owner: SessionClient;
  let colleague: SessionClient;
  let outsider: SessionClient;
  let operator: SessionClient;
  let file: StoredObject;

  beforeAll(async () => {
    t = await startTestApp();
    links = t.app.get(DownloadLinks);
    const user = await createUser(t);
    ws = await createWorkspaceWith(t, user);
    owner = await login(t, user);
    colleague = await login(t, await addMember(t, ws, 'ADMIN'));
    const other = await createUser(t);
    await createWorkspaceWith(t, other);
    outsider = await login(t, other);
    operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    file = await t.app
      .get<StoragePort>(STORAGE_PORT)
      .put({ workspaceId: ws, area: 'documents', name: 'x' }, Buffer.from('<script>1</script>'), { contentType: 'text/html' });
  });
  afterAll(async () => {
    await t.app.close();
  });
  afterEach(() => t.clock.reset());

  const principal = (s: SessionClient): SessionPrincipal => ({
    kind: 'session',
    userId: s.me.user.id,
    sessionId: 'unused',
    workspaceId: s.me.activeWorkspaceId ?? '',
    role: 'ADMIN',
    isPlatformOperator: s.me.user.isPlatformOperator,
    workspaceIsReseller: false,
  });
  const link = (s: SessionClient, extra: Partial<DownloadLinkInput> = {}) => {
    const { url } = links.create(principal(s), { ref: file, fileName: 'گزارش "1".html', contentType: 'text/html', ...extra });
    expect(url.startsWith(t.env.API_PUBLIC_URL)).toBe(true);
    const { pathname, search } = new URL(url);
    return pathname + search;
  };

  it('serves the file to its user as an attachment that cannot run', async () => {
    const url = link(owner, { disposition: 'inline' });
    const res = await owner.request('GET', url);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('<script>1</script>');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''%DA%AF/);
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' });
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    const image = await owner.request('GET', link(owner, { disposition: 'inline', contentType: 'image/png' }));
    expect(image.headers['content-disposition']).toMatch(/^inline;/);
    const svg = await owner.request('GET', link(owner, { disposition: 'inline', contentType: 'image/svg+xml' }));
    expect(svg.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('is useless to everybody else, signed in or not', async () => {
    const url = link(owner);
    for (const session of [colleague, outsider, operator]) {
      expect((await session.request('GET', url)).statusCode).toBe(404);
    }
    expect((await t.app.inject({ url })).statusCode).toBe(401);
    const token = new URL(url, t.env.API_PUBLIC_URL).searchParams.get('token') ?? 'missing';
    expect(t.logs()).not.toContain(token);
  });

  it('cannot be created for, or changed to, a foreign object', async () => {
    expect(() => link(outsider)).toThrow('File not found');
    expect(() => link(owner, { scope: 'operator' })).toThrow('File not found');
    expect(() => links.create({ ...principal(operator), workspaceId: '' }, { ref: { ...file, workspaceId: '' }, fileName: 'x', contentType: 'x/y' })).toThrow();

    const [payload = '', signature = ''] = (new URL(link(outsider, { ref: { ...file, workspaceId: outsider.me.activeWorkspaceId ?? '' } }), t.env.API_PUBLIC_URL)
      .searchParams.get('token') ?? '').split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { ref: object };
    const forged = Buffer.from(JSON.stringify({ ...claims, ref: file })).toString('base64url');
    for (const token of [`${forged}.${signature}`, `${forged}.`, forged, `${payload}.${signature}.x`, `${payload}.${signature}`]) {
      const res = await outsider.request('GET', `/api/downloads?token=${encodeURIComponent(token)}`);
      expect(res.statusCode).toBe(404);
    }
    // A signed reference still cannot leave the storage directory.
    const traversal = link(owner, { ref: { ...file, objectId: '../../../package.json' } });
    expect((await owner.request('GET', traversal)).statusCode).toBe(404);
  });

  it('expires, never lasts longer than 15 minutes, and dies with access to the workspace', async () => {
    const url = link(owner, { ttlSeconds: 86_400 });
    t.clock.advance(899_000);
    expect((await owner.request('GET', url)).statusCode).toBe(200);
    t.clock.advance(2_000);
    const expired = await owner.request('GET', url);
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error.code).toBe('LINK_EXPIRED');
    t.clock.reset();

    const fresh = link(colleague);
    expect((await colleague.request('GET', fresh)).statusCode).toBe(200);
    await owner.request('POST', `/api/workspaces/current/members/${colleague.me.user.id}/suspend`);
    expect((await colleague.request('GET', fresh)).statusCode).toBe(404);
  });

  it('lets an operator read any workspace only through operator links, and only while an operator', async () => {
    const url = link(operator, { scope: 'operator' });
    expect((await operator.request('GET', url)).statusCode).toBe(200);
    await t.db.user.update({ where: { id: operator.me.user.id }, data: { isPlatformOperator: false } });
    expect((await operator.request('GET', url)).statusCode).toBe(404);
  });

  it('builds a header that no file name can break out of', () => {
    const header = contentDisposition('attachment', '..\\..\\a\r\nSet-Cookie: x="1"; b\ud800%.csv');
    expect(header).toMatch(/^attachment; filename="[^"\\\r\n]+"; filename\*=UTF-8''[\w.%~-]+$/);
    expect(header).not.toContain('..');
  });
});
