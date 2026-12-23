// The command that creates the first operator: the built program end to end, and its prompt.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseArguments, readPassword } from '../../src/domains/identity/provisioning/create-operator-cli.ts';
import { createUser, login, startTestApp, uniqueEmail, type TestApp } from './helpers.ts';

const apiRoot = path.resolve(import.meta.dirname, '..', '..');
const outDir = `dist-create-operator-${process.pid}`;

interface Run {
  code: number | null;
  output: string;
}

/** Leaves standard input open, like a shell that is still attached. */
function run(args: string[], input: string | null, env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(outDir, 'create-operator.js'), ...args], {
      cwd: apiRoot,
      env: { ...process.env, ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
    child.stdin.on('error', () => undefined); // The program may exit before reading.
    if (input === null) child.stdin.end();
    else child.stdin.write(input);
  });
}

describe('create-operator', () => {
  let t: TestApp;
  const password = () => `pw-${randomUUID()}`;
  const find = (email: string) => t.db.user.findUnique({ where: { email }, include: { memberships: true } });

  beforeAll(async () => {
    const require = createRequire(import.meta.url);
    const swc = path.join(path.dirname(require.resolve('@swc/cli/package.json')), 'bin', 'swc.js');
    const built = spawnSync(process.execPath, [swc, 'src', '-d', outDir, '--strip-leading-paths', '--quiet'], {
      cwd: apiRoot,
      encoding: 'utf8',
    });
    if (built.status !== 0) throw new Error(`build failed: ${built.stderr}`);
    t = await startTestApp();
  });
  afterAll(async () => {
    await t?.app.close();
    rmSync(path.join(apiRoot, outDir), { recursive: true, force: true });
  });
  beforeEach(async () => {
    // Other suites leave operators behind in this private test database.
    await t.db.user.updateMany({ where: { isPlatformOperator: true }, data: { isPlatformOperator: false } });
  });

  it('creates an operator who signs in and reaches an operator route', async () => {
    const email = uniqueEmail('operator');
    const secret = password();
    const result = await run(['--email', email.toUpperCase()], `${secret}\r\n`);
    expect(result).toMatchObject({ code: 0, output: expect.stringContaining(email) });
    expect(result.output).not.toContain(secret);
    expect(result.output).not.toContain('argon2');

    const user = await find(email);
    expect(user).toMatchObject({ isPlatformOperator: true, status: 'ACTIVE', memberships: [] });
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    const client = await login(t, { userId: user?.id ?? '', email, password: secret });
    expect((await client.request('GET', '/api/admin/users')).statusCode).toBe(200);

    const entries = await t.db.auditLogEntry.findMany({ where: { targetId: user?.id ?? '', action: 'operator.created' } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actorType: 'SYSTEM',
      actorId: null,
      workspaceId: null,
      metadata: { source: 'cli', additional: false },
    });
  });

  it('works with a live production configuration', async () => {
    const email = uniqueEmail('operator');
    const secret = password();
    const result = await run(['--email', email], `${secret}\n`, {
      MUXAI_MODE: 'live',
      NODE_ENV: 'production',
      WEB_ORIGIN: 'https://app.muxai.invalid',
      API_PUBLIC_URL: 'https://api.muxai.invalid',
      API_KEY_PEPPER: randomBytes(32).toString('hex'),
      CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    });
    expect(result.output).not.toContain(secret);
    expect(result.code, result.output).toBe(0);
    expect(await find(email)).toMatchObject({ isPlatformOperator: true });
  });

  it('refuses an email that exists, also with --additional, and changes nothing', async () => {
    const actor = await createUser(t);
    const before = await find(actor.email);
    for (const extra of [[], ['--additional']]) {
      const secret = password();
      const result = await run(['--email', actor.email, ...extra], `${secret}\n`);
      expect(result).toMatchObject({ code: 1, output: expect.stringContaining('already exists') });
      expect(result.output).not.toContain(secret);
    }
    expect(await find(actor.email)).toEqual(before);
  });

  it('refuses a second operator without --additional', async () => {
    await createUser(t, { isPlatformOperator: true });
    const email = uniqueEmail('operator');
    const secret = password();
    const refused = await run(['--email', email], `${secret}\n`);
    expect(refused).toMatchObject({ code: 1, output: expect.stringContaining('--additional') });
    expect(refused.output).not.toContain(secret);
    expect(await find(email)).toBeNull();

    expect((await run(['--email', email, '--additional'], `${secret}\n`)).code).toBe(0);
    expect(await find(email)).toMatchObject({ isPlatformOperator: true });
  });

  it('creates one first operator when two runs race', async () => {
    const attempts = await Promise.allSettled(
      [1, 2, 3, 4].map(() => t.identity.createOperator({ email: uniqueEmail('race'), password: password(), additional: false })),
    );
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(await t.db.user.count({ where: { isPlatformOperator: true } })).toBe(1);
  });

  it('keeps no account when the audit entry cannot be written', async () => {
    const email = uniqueEmail('operator');
    const { AuditService } = await import('../../src/domains/identity/audit/audit.service.ts');
    const audit = t.app.get(AuditService, { strict: false });
    const original = audit.recordIn.bind(audit);
    audit.recordIn = () => Promise.reject(new Error('audit unavailable'));
    try {
      await expect(t.identity.createOperator({ email, password: password(), additional: false })).rejects.toThrow('audit unavailable');
    } finally {
      audit.recordIn = original;
    }
    expect(await find(email)).toBeNull();
  });

  it('refuses a weak or missing password', async () => {
    const email = uniqueEmail('operator');
    const weak = await run(['--email', email], 'q7Zk-w9Xv\n'); // 9 characters
    expect(weak).toMatchObject({ code: 1, output: expect.stringContaining('policy') });
    expect(weak.output).not.toContain('q7Zk-w9Xv');
    expect((await run(['--email', email], null)).code).toBe(1);
    expect(await find(email)).toBeNull();
  });

  it('refuses a password argument without repeating it', async () => {
    const email = uniqueEmail('operator');
    const secret = password();
    for (const args of [['--email', email, '--password', secret], ['--email', email, `--password=${secret}`], ['--email', secret], [secret]]) {
      const result = await run(args, `${password()}\n`);
      expect(result.code).toBe(1);
      expect(result.output).not.toContain(secret);
    }
    expect(await find(email)).toBeNull();
  });

  it('exits with 2 and shows no secret when the database is unreachable', async () => {
    const secret = password();
    const result = await run(['--email', uniqueEmail('operator')], `${secret}\n`, {
      DATABASE_URL: 'postgresql://muxai:db-secret-value@127.0.0.1:1/muxai_test_none',
    });
    expect(result.code, result.output).toBe(2);
    expect(result.output).not.toContain(secret);
    expect(result.output).not.toContain('db-secret-value');
  });

  it('accepts only the documented arguments', () => {
    expect(parseArguments(['--additional', '--email', ' A@Example.test '])).toEqual({ email: 'a@example.test', additional: true });
    for (const argv of [[], ['--email'], ['--email', 'a@example.test', '--email', 'b@example.test'], ['--additional']]) {
      expect(() => parseArguments(argv)).toThrow(/usage/);
    }
  });
});

describe('password prompt', () => {
  function terminal() {
    const rawModes: boolean[] = [];
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => void rawModes.push(on) });
    const shown: string[] = [];
    const result = readPassword({ stdin, say: (text) => void shown.push(text) });
    return { stdin, result, rawModes, shown: () => shown.join('') };
  }
  const type = async (stdin: PassThrough, text: string) => {
    stdin.write(text);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it('asks twice, supports backspace and never echoes', async () => {
    const p = terminal();
    await type(p.stdin, 'long-secret-رمزX\x7f');
    await type(p.stdin, '\r');
    await type(p.stdin, 'long-secret-رمز\r');
    expect(await p.result).toBe('long-secret-رمز');
    // Raw mode is what stops the terminal itself from echoing; it ends with the prompt.
    expect(p.rawModes).toEqual([true, false]);
    expect(p.shown()).toMatch(/^Password .*: \nRepeat the password: \n$/);
  });

  it('refuses two different passwords, and Ctrl+C', async () => {
    const p = terminal();
    p.result.catch(() => undefined);
    await type(p.stdin, 'long-secret-1\r');
    await type(p.stdin, 'long-secret-2\r');
    await expect(p.result).rejects.toThrow('differ');
    expect(p.shown()).not.toContain('long-secret');

    const c = terminal();
    c.result.catch(() => undefined);
    await type(c.stdin, 'long-secret-1\x03');
    await expect(c.result).rejects.toThrow('cancelled');
  });

  it('reads one line from a pipe: drops a byte order mark, refuses invalid UTF-8', async () => {
    const pipe = (bytes: Buffer) => readPassword({ stdin: new PassThrough().end(bytes), say: () => undefined });
    expect(await pipe(Buffer.from('\uFEFFlong secret 1 \r\nignored\n'))).toBe('long secret 1 ');
    await expect(pipe(Buffer.from([0x70, 0xff, 0x0a]))).rejects.toThrow('UTF-8');
  });
});
