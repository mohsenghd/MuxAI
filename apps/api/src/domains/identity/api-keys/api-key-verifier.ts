// API key format and verification: `mux_<keyId>_<secret>`.
import { randomInt } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, type ApiKeyPrincipal, type Clock } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { constantTimeEqual, hmacSha256Hex, randomToken } from '../../../common/security/crypto.ts';
import { pepperId, peppers } from '../../../common/security/key-ring.ts';
import { ENV } from '../../../common/tokens.ts';

const KEY_ID_LENGTH = 16;
const KEY_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const FORMAT = /^mux_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$/;
const LAST_USED_INTERVAL_MS = 60_000;
/** Compared against for unknown key IDs, so both paths do the same work. */
const NO_MATCH = '0'.repeat(64);

interface Pepper {
  id: string;
  value: string;
}

export interface GeneratedApiKey {
  keyId: string;
  /** Full key; returned to the creator once and never stored or logged. */
  key: string;
  verifier: string;
  pepperId: string;
  displayPrefix: string;
}

@Injectable()
export class ApiKeyVerifier implements OnModuleDestroy {
  private readonly logger = new Logger('ApiKeyVerifier');
  private readonly pending = new Set<Promise<void>>();
  /** Current one first. */
  private readonly peppers: readonly [Pepper, ...Pepper[]];

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) env: Env,
  ) {
    const [current, ...previous] = peppers(env);
    const named = (value: string): Pepper => ({ id: pepperId(value), value });
    this.peppers = [named(current), ...previous.map(named)];
  }

  generate(): GeneratedApiKey {
    const keyId = Array.from({ length: KEY_ID_LENGTH }, () => KEY_ID_ALPHABET[randomInt(KEY_ID_ALPHABET.length)]).join('');
    const secret = randomToken();
    return {
      keyId,
      key: `mux_${keyId}_${secret}`,
      verifier: hmacSha256Hex(secret, this.peppers[0].value),
      pepperId: this.peppers[0].id,
      displayPrefix: `mux_${keyId.slice(0, 6)}…`,
    };
  }

  /** Null for malformed, unknown, revoked and expired keys, suspended workspaces and owners. */
  async verify(presented: string): Promise<ApiKeyPrincipal | null> {
    const match = FORMAT.exec(presented);
    if (!match) return null;
    const [, keyId, secret] = match as unknown as [string, string, string];
    const row = await this.prisma.client.apiKey.findUnique({
      where: { keyId },
      select: {
        id: true,
        workspaceId: true,
        verifier: true,
        pepperId: true,
        status: true,
        expiresAt: true,
        lastUsedAt: true,
        ownerUserId: true,
        workspace: { select: { status: true } },
        owner: { select: { status: true, memberships: { select: { workspaceId: true, status: true } } } },
      },
    });
    // Every pepper is tried for every key, so timing does not tell which one a key belongs to.
    const verifiers = this.peppers.map(({ value }) => hmacSha256Hex(secret, value));
    const matches = verifiers.map((verifier) => constantTimeEqual(verifier, row?.verifier ?? NO_MATCH));
    if (!row || !matches.includes(true)) return null;

    const now = this.clock.now();
    if (row.status !== 'ACTIVE' || row.workspace.status !== 'ACTIVE') return null;
    if (row.expiresAt && row.expiresAt <= now) return null;
    if (row.ownerUserId) {
      const isActiveMember = row.owner?.memberships.some(
        (m) => m.workspaceId === row.workspaceId && m.status === 'ACTIVE',
      );
      if (row.owner?.status !== 'ACTIVE' || !isActiveMember) return null;
    }

    if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_INTERVAL_MS) {
      this.touch(row.id, now);
    }
    if (row.pepperId !== this.peppers[0].id) this.upgrade(row.id, row.verifier, verifiers[0] as string);
    return { kind: 'api_key', apiKeyId: row.id, workspaceId: row.workspaceId, ownerUserId: row.ownerUserId };
  }

  /** Wait for last-used updates in flight (shutdown, tests). */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  /** Off the request path. The predicate keeps it to one write a minute across processes. */
  private touch(id: string, now: Date): void {
    const threshold = new Date(now.getTime() - LAST_USED_INTERVAL_MS);
    this.background('last-used update', {
      where: { id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: threshold } }] },
      data: { lastUsedAt: now },
    });
  }

  /**
   * The secret is known only now, while the key is used: store its verifier under the current pepper.
   * The predicate keeps a key that was rotated meanwhile as it is.
   */
  private upgrade(id: string, before: string, verifier: string): void {
    this.background('verifier update', {
      where: { id, verifier: before },
      data: { verifier, pepperId: this.peppers[0].id },
    });
  }

  private background(what: string, change: Prisma.ApiKeyUpdateManyArgs): void {
    const update: Promise<void> = this.prisma.client.apiKey
      .updateMany(change)
      .then(
        () => undefined,
        (error: unknown) => this.logger.warn(`${what} failed: ${describeError(error)}`),
      )
      .finally(() => this.pending.delete(update));
    this.pending.add(update);
  }
}
