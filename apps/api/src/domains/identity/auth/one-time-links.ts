// Single-use links (invitation, password reset) and the development mailbox.
// Only the SHA-256 of a token is stored with the invitation or reset. The mailbox holds the full
// link, so it is written in demo mode only, and only when no mail service sends the link
// (MAIL_DRIVER=none). Sending is in ../mail.
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@muxai/config';
import { CLOCK, type ApiPage, type Clock, type DevMailDto, type Locale, type PageQuery } from '@muxai/contracts';
import type { Prisma } from '@muxai/database';
import { afterCursor, toPage } from '../../../common/http/keyset.ts';
import { PrismaService } from '../../../common/prisma.service.ts';
import { randomToken, sha256Hex } from '../../../common/security/crypto.ts';
import { ENV } from '../../../common/tokens.ts';

export interface MailInput {
  kind: 'INVITATION' | 'PASSWORD_RESET';
  recipient: string;
  link: string;
  workspaceId: string | null;
  triggeredByUserId: string | null;
}

@Injectable()
export class OneTimeLinks {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  get mailboxEnabled(): boolean {
    return this.env.MUXAI_MODE === 'demo';
  }

  /** For a link that is handed over; mailed links use `MailQueue.newToken`. */
  newToken(): { token: string; tokenHash: string } {
    const token = randomToken();
    return { token, tokenHash: sha256Hex(token) };
  }

  /** The token sits in the fragment, which browsers never send to a server. */
  url(page: 'invite' | 'reset-password', locale: Locale, token: string): string {
    return `${new URL(this.env.WEB_ORIGIN).origin}/${locale}/${page}#token=${token}`;
  }

  async recordMail(tx: Prisma.TransactionClient, mail: MailInput): Promise<void> {
    if (!this.mailboxEnabled) return;
    await tx.devMail.create({ data: { ...mail, createdAt: this.clock.now() } });
  }

  /** `scope` null = every message (operator). */
  async listMail(
    scope: { workspaceId: string; triggeredByUserId: string } | null,
    query: PageQuery,
  ): Promise<ApiPage<DevMailDto>> {
    const rows = await this.prisma.client.devMail.findMany({
      where: { ...scope, ...afterCursor('createdAt', query.cursor) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, (r) => r.createdAt, (row) => ({
      id: row.id,
      kind: row.kind,
      to: row.recipient,
      link: row.link,
      createdAt: row.createdAt.toISOString(),
    }));
  }
}
