// A user with the second factor turned on, as the attacks on it need one.
import { expect } from 'vitest';
import {
  SESSION_COOKIE,
  type MeResponse,
  type RecoveryCodesDto,
  type SecondFactorEnrolmentDto,
} from '@muxai/contracts';
import { totpCode, totpStep } from '../../../src/common/security/totp.ts';
import { PROOF_TTL_MS } from '../../../src/domains/identity/auth/second-factor.service.ts';
import {
  createUser,
  createWorkspaceWith,
  login,
  publicPost,
  SessionClient,
  type Actor,
  type TestApp,
} from '../../identity/helpers.ts';
import { privilegedRoutes, SENSITIVE } from './route-classes.ts';

const STEP_MS = 30_000;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decode(secret: string): Buffer {
  const bits = [...secret].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

export class FactoredOperator {
  private constructor(
    private readonly t: TestApp,
    readonly actor: Actor,
    readonly session: SessionClient,
    private readonly secret: Buffer,
    readonly recoveryCodes: string[],
  ) {}

  /** An operator who is also the admin of a reseller workspace; the first proof is still fresh. */
  static async create(t: TestApp): Promise<FactoredOperator> {
    const actor = await createUser(t, { isPlatformOperator: true });
    const workspaceId = await createWorkspaceWith(t, actor);
    await t.db.workspace.update({ where: { id: workspaceId }, data: { isReseller: true } });
    const session = await login(t, actor);
    const post = async <T>(path: string, body: object): Promise<T> => {
      const res = await session.request('POST', `/api/me/second-factor/${path}`, body);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ data: T }>().data;
    };
    const begun = await post<SecondFactorEnrolmentDto>('enrolment', { password: actor.password });
    const secret = decode(begun.secret);
    const code = totpCode(secret, totpStep(t.clock.now()));
    const { recoveryCodes } = await post<RecoveryCodesDto>('confirm', { code });
    return new FactoredOperator(t, actor, session, secret, recoveryCodes);
  }

  /** The code of now; `steps` from it when given. */
  code(steps = 0): string {
    return totpCode(this.secret, totpStep(this.t.clock.now()) + steps);
  }

  /** A code nobody has used: one step later. */
  nextCode(): string {
    this.t.clock.advance(STEP_MS);
    return this.code();
  }

  signIn(code: string) {
    const { email, password } = this.actor;
    return publicPost(this.t, '/api/auth/login', { email, password, code });
  }

  async open(code: string): Promise<SessionClient> {
    const res = await this.signIn(code);
    expect(res.statusCode, res.body).toBe(200);
    const token = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value ?? '';
    return new SessionClient(this.t, token, res.json<{ data: MeResponse }>().data);
  }

  verify(code: string, session = this.session) {
    return session.request('POST', '/api/me/second-factor/verify', { code });
  }

  outlive(): void {
    this.t.clock.advance(PROOF_TTL_MS + 1000);
  }

  /** Sensitive routes of the surfaces named that answer without asking for the proof. */
  unguarded(surfaces: string[]): Promise<string[]> {
    return unguarded(this.t, this.session, surfaces, 'SECOND_FACTOR_STEP_UP');
  }
}

/** Sensitive routes of the surfaces named that do not refuse this session with `code`. */
export async function unguarded(
  t: TestApp,
  session: SessionClient,
  surfaces: string[],
  code: string,
): Promise<string[]> {
  const open: string[] = [];
  for (const route of privilegedRoutes(t)) {
    if (!surfaces.includes(route.access)) continue;
    if (!(SENSITIVE as readonly unknown[]).includes(route.class)) continue;
    for (const body of route.bodies) {
      const res = await session.request(
        route.method as 'POST',
        route.path.replaceAll(/:\w+/g, 'nothing'),
        body,
      );
      const refused = res.statusCode === 403 && res.body.includes(`"${code}"`);
      const what = `${route.name} ${JSON.stringify(body)} (${route.class})`;
      if (!refused) open.push(`${what}: ${res.statusCode}`);
    }
  }
  return open;
}

/**
 * What has to work at once and asks this session for a second factor instead; `tried` counts what
 * was sent. An answer about the made-up target or the rest of the body is fine.
 */
export async function hindered(
  t: TestApp,
  session: SessionClient,
  surfaces: string[],
): Promise<{ tried: number; asked: string[] }> {
  const asked: string[] = [];
  let tried = 0;
  for (const route of privilegedRoutes(t)) {
    if (!surfaces.includes(route.access)) continue;
    for (const body of route.atOnce) {
      const url = route.path.replaceAll(/:\w+/g, 'nothing');
      const res = await session.request(route.method as 'POST', url, body);
      tried += 1;
      if (res.statusCode === 401 || res.body.includes('SECOND_FACTOR'))
        asked.push(`${route.name} ${JSON.stringify(body)}: ${res.statusCode}`);
    }
  }
  return { tried, asked };
}

/** Content of every table but the session itself and the record of who was active when. */
export async function fingerprint({ db }: TestApp): Promise<Record<string, string>> {
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      AND table_name NOT IN ('sessions', 'activity_slots', '_prisma_migrations') ORDER BY 1`;
  const prints: Record<string, string> = {};
  for (const { name } of tables) {
    const [row] = await db.$queryRawUnsafe<{ print: string }[]>(
      `SELECT count(*) || ':' || coalesce(sum(hashtextextended(r::text, 0)), 0) AS print FROM "${name}" r`,
    );
    prints[name] = row!.print;
  }
  return prints;
}
