// Outgoing mail against a local SMTP sink: the real API, the real queue and a real worker.
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '@muxai/config';
import { loadEnv } from '@muxai/config';
import type { CreatedInvitation, InvitationDto } from '@muxai/contracts';
import { describeError } from '../../src/common/logging/redact.ts';
import { productionProblems } from '../../src/common/security/production-config.ts';
import { AccountService } from '../../src/domains/identity/account/account.service.ts';
import { RETRY_DELAYS_MS, SendMailJob } from '../../src/domains/identity/jobs/send-mail.job.ts';
import { SmtpMailer } from '../../src/domains/identity/mail/mail-drivers.ts';
import { MailError } from '../../src/domains/identity/mail/mail.port.ts';
import type { SendMailPayload } from '../../src/domains/identity/mail/mail-queue.ts';
import { mailConfig, parseSender, parseSmtpUrl } from '../../src/domains/identity/mail/smtp-options.ts';
import { invitationMail, passwordResetMail } from '../../src/domains/identity/mail/templates.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  postLogin,
  publicPost,
  startTestApp,
  tokenOf,
  uniqueEmail,
  type Actor,
  type SessionClient,
  type TestApp,
} from './helpers.ts';
import { SmtpSink } from './smtp-sink.ts';

const PORT = 4101;
const LOGIN_SECRET = 'smtp-Pa55-word';
const PASSWORD = 'a-new-password-1';
const INVITATIONS = '/api/workspaces/current/invitations';
const SMTP: Partial<Env> = {
  MUXAI_MODE: 'live',
  // The rule about operators without a second factor has its own tests.
  OPERATOR_SECOND_FACTOR: 'optional',
  MAIL_DRIVER: 'smtp',
  SMTP_URL: `smtp://mailer:${LOGIN_SECRET}@127.0.0.1:${PORT}`,
  MAIL_FROM: 'MuxAI <no-reply@muxai.test>',
};

const linkIn = (text: string): string => /^https?:\S+#token=\S+$/m.exec(text)?.[0] ?? '';

describe('MAIL_DRIVER=smtp', () => {
  const sink = new SmtpSink(PORT);
  let t: TestApp;
  let worker: TestApp;
  let admin: SessionClient;
  let adminActor: Actor;
  let workspaceId: string;

  beforeAll(async () => {
    await sink.start();
    t = await startTestApp({ env: SMTP });
    worker = await startTestApp({ env: SMTP, role: 'worker' });
    adminActor = await createUser(t);
    workspaceId = await createWorkspaceWith(t, adminActor);
    admin = await login(t, adminActor);
  });
  afterAll(async () => {
    await worker?.app.close();
    await t?.app.close();
    await sink.stop();
  });
  afterEach(() => {
    sink.mode = 'accept';
  });

  const waitForMail = (address: string, count = 1) =>
    vi.waitFor(() => {
      const mails = sink.to(address);
      expect(mails).toHaveLength(count);
      return mails.at(-1) ?? expect.unreachable();
    }, { timeout: 12_000, interval: 100 });

  async function invite(email = uniqueEmail('invited'), by = admin) {
    const res = await by.request('POST', INVITATIONS, { email });
    expect(res.statusCode).toBe(201);
    return { email, body: res.body, created: res.json<{ data: CreatedInvitation }>().data };
  }
  const listed = async (id: string) =>
    (await admin.request('GET', INVITATIONS)).json<{ data: InvitationDto[] }>().data.find((i) => i.id === id);
  const waitForStatus = (id: string, status: string) =>
    vi.waitFor(async () => {
      const row = await listed(id);
      expect(row?.mail?.status).toBe(status);
      return row;
    }, { timeout: 12_000, interval: 200 });
  const accept = (token: string) =>
    publicPost(t, '/api/public/invitations/accept', { token, name: 'New Person', password: PASSWORD });
  const requestReset = (email: string) => publicPost(t, '/api/auth/password-reset/request', { email });
  const jobs = () =>
    t.db.$queryRaw<{ payload: SendMailPayload; wait_ms: number }[]>`
      SELECT data->'payload' AS payload, (extract(epoch FROM start_after - created_on) * 1000)::float8 AS wait_ms
      FROM pgboss.job WHERE name = 'identity.send-mail'`;
  const jobOf = async (target: string, attempt: number) => {
    const entry = await t.db.auditLogEntry.findFirstOrThrow({
      where: { targetId: target, action: { in: ['invitation.created', 'invitation.resent', 'auth.password_reset_issued'] } },
      orderBy: { occurredAt: 'desc' },
    });
    const { mailId } = entry.metadata as { mailId: string };
    return (await jobs()).find((j) => j.payload.mailId === mailId && j.payload.attempt === attempt);
  };

  it('mails an invitation whose link works once, and does not return the link', async () => {
    const { email, body, created } = await invite();
    expect(created.inviteUrl).toBeNull();
    expect(created.invitation.mail).toMatchObject({ status: 'QUEUED', reason: null });
    expect(body).not.toContain('token');

    const mail = await waitForMail(email);
    expect(mail.headers.get('from')).toBe('MuxAI <no-reply@muxai.test>');
    expect(mail.headers.has('x-mailer')).toBe(false);
    const link = linkIn(mail.text);
    expect(link).toMatch(new RegExp(`^${t.env.WEB_ORIGIN}/fa/invite#token=`));
    expect(mail.html).toContain(`href="${link.replaceAll('&', '&#38;')}"`);
    await waitForStatus(created.invitation.id, 'SENT');

    const token = tokenOf(link);
    expect((await accept(token)).statusCode).toBe(200);
    expect((await accept(token)).statusCode).toBe(400);
    expect((await postLogin(t, email, PASSWORD)).statusCode).toBe(200);
    // Neither this machine's name nor the login appears in the message.
    expect(sink.commands.find((c) => c.startsWith('EHLO'))).toBe(`EHLO ${new URL(t.env.WEB_ORIGIN).hostname}`);
    expect(JSON.stringify([...mail.headers]).toLowerCase()).not.toContain(hostname().toLowerCase());
  });

  it('writes to a known person in their language, to others in the inviter\'s', async () => {
    const known = await createUser(t);
    await t.db.user.update({ where: { id: known.userId }, data: { locale: 'en' } });
    await invite(known.email);
    const mail = await waitForMail(known.email);
    expect(linkIn(mail.text)).toContain('/en/invite#');
    expect(mail.text).toContain('invited you to the workspace');
    expect(mail.headers.get('subject')).toMatch(/^Invitation to the workspace ws /);

    const { email } = await invite();
    expect((await waitForMail(email)).headers.get('subject')).toContain('دعوت به فضای کاری');
  });

  it('sends a new link on resend; the old one stops working', async () => {
    const { email, created } = await invite();
    const first = tokenOf(linkIn((await waitForMail(email)).text));
    const res = await admin.request('POST', `${INVITATIONS}/${created.invitation.id}/resend`);
    expect(res.json().data).toMatchObject({ inviteUrl: null, invitation: { mail: { status: 'QUEUED' } } });
    const second = tokenOf(linkIn((await waitForMail(email, 2)).text));
    expect((await accept(first)).statusCode).toBe(400);
    expect((await accept(second)).statusCode).toBe(200);
  });

  it('mails a password reset that works once', async () => {
    const user = await createUser(t);
    const res = await requestReset(user.email);
    expect(res.json()).toEqual({ data: { ok: true, delivery: 'mail' } });
    const mail = await waitForMail(user.email);
    const token = tokenOf(linkIn(mail.text));
    const confirm = () => publicPost(t, '/api/auth/password-reset/confirm', { token, password: PASSWORD });
    expect((await confirm()).statusCode).toBe(200);
    expect((await confirm()).statusCode).toBe(400);
    expect((await postLogin(t, user.email, PASSWORD)).statusCode).toBe(200);
  });

  it('answers a reset request before doing any work, and alike for unknown and suspended accounts', async () => {
    const suspended = await createUser(t);
    await t.db.user.update({ where: { id: suspended.userId }, data: { status: 'SUSPENDED' } });
    const unknown = uniqueEmail('nobody');
    const known = await createUser(t);
    // With the queue blocked, a response that waited for the mail would never come.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const account = t.app.get(AccountService, { strict: false });
    const internals = account as unknown as { issueForEmail(email: string): Promise<void> };
    const original = internals.issueForEmail.bind(account);
    internals.issueForEmail = async (email) => {
      await gate;
      await original(email);
    };
    try {
      const responses: Awaited<ReturnType<typeof requestReset>>[] = [];
      for (const email of [known.email, unknown, suspended.email]) responses.push(await requestReset(email));
      const shape = (r: (typeof responses)[number]) => ({ status: r.statusCode, body: r.body, headers: Object.keys(r.headers).sort() });
      expect(responses.map(shape)).toEqual([shape(responses[0]!), shape(responses[0]!), shape(responses[0]!)]);
    } finally {
      release();
      internals.issueForEmail = original;
    }
    await waitForMail(known.email);
    await account.flush();
    expect(sink.to(unknown)).toEqual([]);
    expect(sink.to(suspended.email)).toEqual([]);
    expect(await t.db.passwordResetToken.count({ where: { userId: suspended.userId } })).toBe(0);
  });

  it('mails an operator-issued reset to the account and not to the operator', async () => {
    const operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    const user = await createUser(t);
    const res = await operator.request('POST', `/api/admin/users/${user.userId}/password-reset`);
    expect(res.json().data).toEqual({ resetUrl: null, expiresAt: expect.any(String) });
    expect(linkIn((await waitForMail(user.email)).text)).toContain('/fa/reset-password#token=');
    await vi.waitFor(async () => {
      const users = (await operator.request('GET', `/api/admin/users?search=${user.userId}`)).json().data;
      expect(users).toMatchObject([{ resetMail: { status: 'SENT', reason: null } }]);
    }, { timeout: 8000 });
  });

  it('mails first-admin invitations of an operator and a reseller; the reseller sees the result until somebody joins', async () => {
    const operator = await login(t, await createUser(t, { isPlatformOperator: true }));
    const adminEmail = uniqueEmail('first-admin');
    const made = await operator.request('POST', '/api/admin/workspaces', { name: 'Mail Co', adminEmail });
    expect(made.json().data.adminInvitation.inviteUrl).toBeNull();
    await waitForMail(adminEmail);

    const resellerActor = await createUser(t);
    await t.identity.setReseller(await createWorkspaceWith(t, resellerActor), true);
    const reseller = await login(t, resellerActor);
    const email = uniqueEmail('customer-admin');
    sink.mode = 'reject_recipient';
    const customer = (await reseller.request('POST', '/api/reseller/customers', { name: 'Customer', adminEmail: email })).json().data;
    expect(customer).toMatchObject({ adminInvitation: { inviteUrl: null }, customer: { adminMail: { status: 'QUEUED' } } });
    const seen = async () => (await reseller.request('GET', '/api/reseller/customers')).json().data[0].adminMail;
    await vi.waitFor(async () => expect(await seen()).toMatchObject({ status: 'FAILED', reason: 'RECIPIENT_REJECTED' }), { timeout: 12_000 });

    sink.mode = 'accept';
    const again = await reseller.request('POST', `/api/reseller/customers/${customer.customer.id}/admin-invitation`, { email });
    expect(again.json().data.inviteUrl).toBeNull();
    const token = tokenOf(linkIn((await waitForMail(email)).text));
    await vi.waitFor(async () => expect(await seen()).toMatchObject({ status: 'SENT' }), { timeout: 8000 });
    expect((await accept(token)).statusCode).toBe(200);
    expect(await seen()).toBeNull();
  });

  it('shows a rejected address at once, without a retry', async () => {
    sink.mode = 'reject_recipient';
    const { created } = await invite();
    const row = await waitForStatus(created.invitation.id, 'FAILED');
    expect(row).toMatchObject({ status: 'PENDING', mail: { reason: 'RECIPIENT_REJECTED' } });
    expect(await jobOf(created.invitation.id, 2)).toBeUndefined();
  });

  it('retries while the server is down, then reports the failure; a resend recovers', async () => {
    await sink.stop();
    const { email, created } = await invite();
    const { id } = created.invitation;
    let second: Awaited<ReturnType<typeof jobOf>>;
    try {
      second = await vi.waitFor(async () => (await jobOf(id, 2)) ?? expect.unreachable(), { timeout: 12_000 });
      expect(second.wait_ms).toBeGreaterThan(RETRY_DELAYS_MS[0] - 1000);
      expect((await listed(id))?.mail?.status).toBe('QUEUED');
      // The later attempts are minutes apart; run them now.
      const job = worker.app.get(SendMailJob, { strict: false });
      for (let attempt = 3; attempt <= RETRY_DELAYS_MS.length + 1; attempt += 1) {
        expect((await listed(id))?.mail?.status).toBe('QUEUED');
        await job.run({ workspaceId, payload: { ...second.payload, attempt } });
      }
      expect(await listed(id)).toMatchObject({ status: 'PENDING', mail: { status: 'FAILED', reason: 'SERVER_UNAVAILABLE' } });
      expect(await jobOf(id, RETRY_DELAYS_MS.length + 2)).toBeUndefined();
    } finally {
      await sink.start();
    }
    await admin.request('POST', `${INVITATIONS}/${id}/resend`);
    await waitForMail(email);
    await waitForStatus(id, 'SENT');
    // The waiting retry of the replaced link sends nothing.
    await worker.app.get(SendMailJob, { strict: false }).run({ workspaceId, payload: { ...second.payload, attempt: 2 } });
    expect(sink.to(email)).toHaveLength(1);
  });

  it('retries a temporary refusal and a refused login', async () => {
    for (const mode of ['try_later', 'refuse_login'] as const) {
      sink.mode = mode;
      const { created } = await invite();
      await vi.waitFor(async () => expect(await jobOf(created.invitation.id, 2)).toBeDefined(), { timeout: 12_000 });
      expect((await listed(created.invitation.id))?.mail?.status).toBe('QUEUED');
    }
  });

  it('reports a message that no worker handled', async () => {
    const { created } = await invite();
    await waitForStatus(created.invitation.id, 'SENT');
    const { MailQueue } = await import('../../src/domains/identity/mail/mail-queue.ts');
    const queue = t.app.get(MailQueue, { strict: false });
    const target = `unhandled-${randomUUID()}`;
    await t.db.auditLogEntry.create({
      data: {
        occurredAt: new Date(Date.now() - 2 * 3_600_000),
        actorType: 'SYSTEM',
        action: 'invitation.created',
        targetType: 'invitation',
        targetId: target,
        metadata: { mailId: randomUUID() },
      },
    });
    const seen = await queue.deliveries('INVITATION', [target], new Date(0));
    expect(seen.get(target)).toMatchObject({ status: 'FAILED', reason: 'NOT_PROCESSED' });
  });

  it('sends nothing for a revoked invitation', async () => {
    const { email, created } = await invite();
    await admin.request('POST', `${INVITATIONS}/${created.invitation.id}/revoke`);
    await vi.waitFor(async () => expect(await jobOf(created.invitation.id, 2)).toBeDefined(), { timeout: 12_000 });
    expect(sink.to(email)).toEqual([]);
  });

  it('limits how often one address gets an invitation mail', async () => {
    const { created } = await invite();
    const resend = () => admin.request('POST', `${INVITATIONS}/${created.invitation.id}/resend`);
    const codes = [];
    for (let i = 0; i < 5; i += 1) codes.push((await resend()).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 429]);
  });

  it('keeps tokens, links and the SMTP login out of the queue, the audit log, the mailbox and the logs', async () => {
    const tokens = sink.mails.map((mail) => tokenOf(linkIn(mail.text)));
    expect(tokens.length).toBeGreaterThan(5);
    const [{ dump: queue } = { dump: '' }] = await t.db.$queryRaw<{ dump: string }[]>`
      SELECT coalesce(string_agg(j::text, ' '), '') AS dump FROM pgboss.job j WHERE name = 'identity.send-mail'`;
    const [{ dump: audit } = { dump: '' }] = await t.db.$queryRaw<{ dump: string }[]>`
      SELECT coalesce(string_agg(a::text, ' '), '') AS dump FROM audit_log a WHERE action LIKE '%mail%' OR action LIKE 'invitation.%' OR action LIKE 'auth.%'`;
    const nonces = (await jobs()).map((j) => j.payload.nonce);
    const logs = t.logs() + worker.logs();
    expect(queue).toContain('nonce');
    expect(logs).toContain('mail not delivered');
    for (const token of tokens) {
      for (const place of [queue, audit, logs]) expect(place.includes(token)).toBe(false);
    }
    for (const nonce of nonces) for (const place of [audit, logs]) expect(place.includes(nonce)).toBe(false);
    const encoded = Buffer.from(`\0mailer\0${LOGIN_SECRET}`).toString('base64');
    // The server did receive the login, and even repeated it in its refusal.
    expect(sink.commands.join('\n')).toContain(encoded);
    for (const place of [queue, audit, logs]) {
      expect(place).not.toContain(LOGIN_SECRET);
      expect(place).not.toContain(encoded);
      expect(place).not.toContain('#token=');
    }
    expect(await t.db.devMail.count({ where: { triggeredByUserId: adminActor.userId } })).toBe(0);
  });

  it('never logs in to a remote server that offers no STARTTLS', async () => {
    const plain = new SmtpSink(PORT + 1); // Its own server: the worker keeps using the other one.
    await plain.start();
    const remote = parseSmtpUrl(`smtp://mailer:${LOGIN_SECRET}@mail.example.test:587`);
    expect(remote).toMatchObject({ requireTLS: true, ignoreTLS: false, secure: false });
    const mailer = new SmtpMailer({ ...remote, host: '127.0.0.1', port: plain.port }, { name: '', address: 'a@muxai.test' }, 'muxai.test');
    try {
      for (const reply of ['502 not implemented', '220 go ahead']) {
        plain.startTlsReply = reply;
        const error: unknown = await mailer.send({ to: 'b@muxai.test', subject: 's', text: 't', html: 'h' }).catch((e: unknown) => e);
        expect(error, reply).toBeInstanceOf(MailError);
        expect(error, reply).toMatchObject({ permanent: false });
      }
      expect(plain.commands.filter((c) => c === 'STARTTLS')).toHaveLength(2);
      expect(plain.commands.join('\n')).not.toMatch(/^(AUTH|MAIL)/im);
    } finally {
      await plain.stop();
    }
  });

  it('turns every library error into one without details', async () => {
    sink.mode = 'refuse_login';
    const mailer = new SmtpMailer(parseSmtpUrl(SMTP.SMTP_URL ?? ''), { name: '', address: 'a@muxai.test' }, 'muxai.test');
    const error: unknown = await mailer.send({ to: 'private@muxai.test', subject: 's', text: 't', html: 'h' }).catch((e: unknown) => e);
    const shown = describeError(error) + JSON.stringify(error);
    expect(shown).toContain('EAUTH 535');
    expect(shown).not.toMatch(/Pa55|private@|AUTH PLAIN|127\.0\.0\.1/);
    // Even a foreign error that quotes the URL or a link is scrubbed.
    const quoted = describeError(new Error(`failed ${SMTP.SMTP_URL} for https://x.test/fa/invite#token=abcdef`));
    expect(quoted).not.toMatch(/Pa55|abcdef/);
  });
});

describe('MAIL_DRIVER=none', () => {
  it.each(['demo', 'live'] as const)('returns the links and queues nothing (%s mode)', async (mode) => {
    const t = await startTestApp({ env: { MUXAI_MODE: mode, MAIL_DRIVER: 'none' } });
    try {
      const count = () => t.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'identity.send-mail'`;
      const before = await count();
      const actor = await createUser(t);
      await createWorkspaceWith(t, actor);
      const admin = await login(t, actor);
      const created = (await admin.request('POST', INVITATIONS, { email: uniqueEmail() })).json().data;
      expect(tokenOf(created.inviteUrl)).toBeTruthy();
      expect(created.invitation.mail).toBeNull();
      expect((await admin.request('GET', INVITATIONS)).json().data[0].mail).toBeNull();
      const reset = await publicPost(t, '/api/auth/password-reset/request', { email: actor.email });
      expect(reset.json().data.delivery).toBe(mode === 'demo' ? 'dev_mailbox' : 'none');
      await t.app.get(AccountService, { strict: false }).flush();
      expect(await t.db.devMail.count({ where: { triggeredByUserId: actor.userId } })).toBe(mode === 'demo' ? 1 : 0);
      const audit = await t.db.auditLogEntry.findFirstOrThrow({ where: { targetId: created.invitation.id } });
      expect(audit.metadata).not.toHaveProperty('mailId');
      expect(await count()).toEqual(before);
    } finally {
      await t.app.close();
    }
  });
});

describe('mail configuration', () => {
  it('reads the server and its TLS rule from SMTP_URL', () => {
    expect(parseSmtpUrl('smtps://u%40x:p%3Aw@mail.example.test')).toEqual({
      host: 'mail.example.test', port: 465, secure: true, requireTLS: false, ignoreTLS: false, auth: { user: 'u@x', pass: 'p:w' },
    });
    expect(parseSmtpUrl('smtp://mail.example.test')).toMatchObject({ port: 587, requireTLS: true });
    expect(parseSmtpUrl('smtp://localhost.evil.test')).toMatchObject({ requireTLS: true });
    expect(parseSmtpUrl('smtp://[::1]:4101')).toMatchObject({ host: '::1', requireTLS: false });
  });

  it('refuses a broken setup without repeating a value', () => {
    for (const url of ['smtp://u:s3cret-value@', 'smtp://u:s3cret%value@h', 'smtp://u:s3cret-value@h:587?tls.rejectUnauthorized=false', 'smtp://u:s3cret-value@h/x', 'smtp://u:s3cret-value@h:99999']) {
      expect(() => parseSmtpUrl(url), url).toThrow(/^SMTP_URL /);
      try {
        parseSmtpUrl(url);
      } catch (error) {
        expect(describeError(error)).not.toContain('s3cret');
      }
    }
    for (const from of ['', 'no-address', 'A <x@y.test>\r\nBcc: z@y.test', 'a@b.test, c@d.test']) {
      expect(() => parseSender(from), from).toThrow(/^MAIL_FROM /);
    }
    expect(parseSender('"Mux AI" <No-Reply@Muxai.test>')).toEqual({ name: 'Mux AI', address: 'no-reply@muxai.test' });
    expect(mailConfig({ ...loadEnv(), MAIL_DRIVER: 'none' })).toBeNull();
  });

  it('the production check accepts port 587 and refuses a placeholder password', () => {
    const smtpProblems = (SMTP_URL: string) =>
      productionProblems({ ...loadEnv(), MAIL_DRIVER: 'smtp', SMTP_URL, MAIL_FROM: 'a@muxai.test' }).filter((p) => p.includes('SMTP'));
    expect(smtpProblems('smtp://u:x7Kd93jfLq@mail.example.test:587')).toEqual([]);
    expect(smtpProblems('smtps://u:x7Kd93jfLq@mail.example.test')).toEqual([]);
    expect(smtpProblems('smtp://u:CHANGE_ME@mail.example.test:587')).toEqual(['SMTP_URL has a placeholder password']);
  });
});

describe('mail templates', () => {
  const link = 'https://app.muxai.test/fa/invite#token=abc';
  const expiresAt = new Date('2026-12-30T10:00:00Z');

  it.each(['fa', 'en'] as const)('%s: link on its own left-to-right line, nothing remote', (locale) => {
    const mails = [
      invitationMail(locale, { workspaceName: 'شرکت Acme', inviterName: 'سارا', link, expiresAt }),
      passwordResetMail(locale, { link, expiresAt }),
    ];
    for (const { subject, text, html } of mails) {
      expect(text.split('\n')).toContain(link);
      expect(html).toContain(`<p dir="ltr"><a href="${link}">${link}</a></p>`);
      expect(html).toContain(`lang="${locale}" dir="${locale === 'fa' ? 'rtl' : 'ltr'}"`);
      expect(html).not.toMatch(/<img|<link|<script|src=|url\(/i);
      expect((text + html).match(/https?:\/\//g)).toHaveLength(3);
      expect(/[\u0600-\u06ff]/.test(subject.replace('شرکت', ''))).toBe(locale === 'fa');
    }
    expect(mails[0]?.text).toContain('\u2068شرکت Acme\u2069');
    expect(mails[0]?.text).toContain(locale === 'fa' ? 'به وقت تهران' : '30 December 2026');
  });

  it('keeps names from adding lines, markup or direction changes', () => {
    const { subject, text, html } = invitationMail('en', {
      workspaceName: 'A\r\nBcc: x@y.test\u202E<b>',
      inviterName: null,
      link,
      expiresAt,
    });
    expect(subject).not.toMatch(/[\r\n\u202E]/);
    expect(text).not.toContain('\u202E');
    expect(html).not.toContain('<b>');
    expect(text).toContain('You are invited');
  });
});
