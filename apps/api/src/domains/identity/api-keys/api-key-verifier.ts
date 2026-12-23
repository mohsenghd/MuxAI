// API key format and verification: `mux_<keyId>_<secret>`.
import { randomInt } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, type ApiKeyPrincipal, type Clock } from '@muxai/contracts';
import { describeError } from '../../../common/logging/redact.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { constantTimeEqual, hmacSha256Hex, randomToken } from '../../../common/security/crypto.ts';
import { ENV } from '../../../common/tokens.ts';

const KEY_ID_LENGTH = 16;
const KEY_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const FORMAT = /^mux_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$/;
const LAST_USED_INTERVAL_MS = 60_000;
/** Compared against for unknown key IDs, so both paths do the same work. */
const NO_MATCH = '0'.repeat(64);

export interface GeneratedApiKey {
  keyId: string;
  /** Full key; returned to the creator once and never stored or logged. */
  key: string;
  verifier: string;
  displayPrefix: string;
}

@Injectable()
export class ApiKeyVerifier implements OnModuleDestroy {
  private readonly logger = new Logger('ApiKeyVerifier');
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  generate(): GeneratedApiKey {
    const keyId = Array.from({ length: KEY_ID_LENGTH }, () => KEY_ID_ALPHABET[randomInt(KEY_ID_ALPHABET.length)]).join('');
    const secret = randomToken();
    return {
      keyId,
      key: `mux_${keyId}_${secret}`,
      verifier: hmacSha256Hex(secret, this.env.API_KEY_PEPPER),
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
        status: true,
        expiresAt: true,
        lastUsedAt: true,
        ownerUserId: true,
        workspace: { select: { status: true } },
        owner: { select: { status: true, memberships: { select: { workspaceId: true, status: true } } } },
      },
    });
    const secretMatches = constantTimeEqual(hmacSha256Hex(secret, this.env.API_KEY_PEPPER), row?.verifier ?? NO_MATCH);
    if (!row || !secretMatches) return null;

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
    const update: Promise<void> = this.prisma.client.apiKey
      .updateMany({
        where: { id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lte: threshold } }] },
        data: { lastUsedAt: now },
      })
      .then(
        () => undefined,
        (error: unknown) => this.logger.warn(`last-used update failed: ${describeError(error)}`),
      )
      .finally(() => this.pending.delete(update));
    this.pending.add(update);
  }
}
